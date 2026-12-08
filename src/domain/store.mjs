// 班次数据中枢（纯内存、append-only）：
//  - 装载交班资料（上一班记录）；
//  - 接收现场设备读回的观测与外部来件；
//  - 重建换口 episode、维护接收请求与交付冻结版本；
//  - 按请求类型装配当前视图（同一请求可在“下一时间”重复查看）。

import { normalizeHandoffEvent, attachSampleBlocks, dedupObservations } from './handoff.mjs'
import { buildSwitchEpisodes } from './episodes.mjs'
import { buildTrendView, buildPeakView, buildContinuationView } from './reports.mjs'

export class ShiftStore {
  constructor(site) {
    this.site = site
    this.obs = new Map()
    this.rawBlocks = []
    this.episodes = []
    this.requests = new Map()
    this.deliveries = []
    this.bypassTasks = []
    this.commands = []
    this.session = null
    this.handoffMeta = null
    this.ingestSeq = 0
  }

  /** 装载 data/*.json 交班包；返回装载摘要。幂等：重复装载先清空交班段。 */
  loadBundle(bundle) {
    const { site, events, orders, samples } = bundle
    this.site = site
    const handoffObs = events.map((ev, i) => normalizeHandoffEvent(ev, site, i))
    const { list, relayCopies } = dedupObservations(handoffObs)
    const blockInfo = attachSampleBlocks(list, samples)
    this.rawBlocks = blockInfo.allBlocks
    for (const obs of list) this.obs.set(obs.uid, obs)

    // 交班 orders -> 接收请求（保留原始参数与 at）
    for (const order of orders ?? []) {
      const kind = order.id === 'trend' ? 'trend' : order.id === 'peak' ? 'peak' : 'continuation'
      this.requests.set(order.id, {
        id: order.id,
        kind,
        origin: 'handoff',
        at: order.at,
        number: order.number ?? null,
        window: null,
        params: {
          needsLowQuantum: order.needsLowQuantum,
          through: order.through,
          coarseAllowanceSeconds: order.coarseAllowanceSeconds,
          expectedRange: order.expectedRange,
          until: order.until,
          acceptsLowerBound: order.acceptsLowerBound,
          minimumCoverage: order.minimumCoverage,
          modes: order.modes,
        },
        status: 'handoff-sealed',
        polls: [],
        deliveredVersions: [],
        createdAt: order.at,
      })
    }

    this.episodes = buildSwitchEpisodes(this.obsList().filter((o) => o.origin === 'handoff'))
    this.handoffMeta = {
      eventsTotal: events.length,
      observations: list.length,
      relayCopies,
      rawBlocks: blockInfo.allBlocks.length,
      rawBlocksAttached: blockInfo.attached,
      standaloneBlocks: blockInfo.standaloneBlocks.length,
      orders: (orders ?? []).map((o) => o.id),
    }
    return this.handoffMeta
  }

  /** 现场观测（来自设备读回或外部来件）。uid 由调用方保证唯一。 */
  ingest(obs) {
    if (!obs.uid) obs.uid = `live#${++this.ingestSeq}:${obs.device ?? 'x'}/${obs.t ?? 'na'}/${obs.seq ?? this.ingestSeq}`
    this.obs.set(obs.uid, obs)
    this.episodes = buildSwitchEpisodes(this.obsList())
    return obs
  }

  obsList() {
    return [...this.obs.values()].sort((a, b) => (a.t ?? 0) - (b.t ?? 0) || (a.seq ?? 0) - (b.seq ?? 0))
  }

  addRequest(req) {
    if (this.requests.has(req.id)) throw new Error(`请求已存在: ${req.id}`)
    this.requests.set(req.id, {
      origin: 'live',
      status: 'open',
      polls: [],
      deliveredVersions: [],
      createdAt: this.session?.now ?? req.at ?? 0,
      params: {},
      window: null,
      ...req,
    })
    return this.requests.get(req.id)
  }

  getRequest(id) {
    const req = this.requests.get(id)
    if (!req) throw new Error(`未知接收请求: ${id}`)
    return req
  }

  addBypassTask(task) {
    this.bypassTasks.push({ status: 'dispatched', createdAt: this.session?.now ?? null, ...task })
    return this.bypassTasks[this.bypassTasks.length - 1]
  }

  recordDelivery(delivery) {
    this.deliveries.push(delivery)
    return delivery
  }

  logCommand(entry) {
    this.commands.push({ at: this.session?.now ?? null, wall: new Date().toISOString(), ...entry })
  }

  /** 装配某请求在 asOf 时刻的当前视图（asOf 缺省为会话当前逻辑时间）。 */
  viewRequest(id, asOf = null) {
    const req = this.getRequest(id)
    const cutoff = asOf ?? this.session?.now ?? null
    let body
    if (req.kind === 'trend') body = buildTrendView(this, req, cutoff)
    else if (req.kind === 'peak') body = buildPeakView(this, req, cutoff)
    else body = buildContinuationView(this, req, cutoff)
    return {
      id: req.id,
      kind: req.kind,
      origin: req.origin,
      number: req.number,
      at: req.at,
      window: body.window ?? req.window ?? null,
      params: req.params,
      status: req.status,
      asOf: cutoff,
      sessionNow: this.session?.now ?? null,
      pollCount: req.polls.length,
      deliveredVersions: req.deliveredVersions.map((v) => ({ version: v.version, at: v.at, number: v.number, ledgerStatus: v.ledgerStatus, fragmentCount: v.fragmentUids.length })),
      ...body,
    }
  }

  /** 同一接收请求在“下一时间”再次请求：记录轮询并返回最新视图。 */
  pollRequest(id, asOf = null) {
    const view = this.viewRequest(id, asOf)
    const req = this.getRequest(id)
    req.polls.push({
      at: view.asOf,
      metrics: compactMetrics(view),
      missingCount: view.missing?.length ?? 0,
    })
    return view
  }

  /**
   * 交付并冻结一个版本：深拷贝当前视图与片段 uid，写生产记录端由 service 完成后
   * 调用本方法登记。之后改档/新峰值只产生新版本，不能覆盖已确认的低段用量。
   */
  freezeDelivery(id, { number, range, purpose, ledgerStatus = 1, asOf = null, ledgerResponse = null }) {
    const req = this.getRequest(id)
    const view = this.viewRequest(id, asOf)
    const fragmentUids = collectFragmentUids(view)
    const version = (req.deliveredVersions.at(-1)?.version ?? 0) + 1
    const snapshot = structuredClone(view)
    req.deliveredVersions.push({
      version,
      at: view.asOf,
      number,
      range,
      purpose,
      ledgerStatus,
      ledgerResponse,
      fragmentUids,
      view: snapshot,
    })
    req.status = ledgerStatus === 1 ? 'signed' : 'delivered'
    const delivery = { number, range, purpose, status: ledgerStatus, t: view.asOf, requestId: id, version, ledgerResponse }
    this.recordDelivery(delivery)
    return { version, delivery, view }
  }

  state() {
    const latestByDevice = {}
    for (const obs of this.obsList()) {
      latestByDevice[obs.device] = { t: obs.t, boot: obs.boot, seq: obs.seq, values: obs.rawValues, uid: obs.uid }
    }
    return {
      session: this.session,
      handoff: this.handoffMeta,
      counts: {
        observations: this.obs.size,
        rawBlocks: this.rawBlocks.length,
        episodes: this.episodes.length,
        requests: this.requests.size,
        deliveries: this.deliveries.length,
        bypassTasks: this.bypassTasks.length,
      },
      episodes: this.episodes.map((ep) => ({
        id: ep.id, dispatch: ep.dispatch, target: ep.target, fromPort: ep.fromPort,
        commandAt: ep.commandAt, arrivedAt: ep.arrivedAt, pumpAlwaysOpen: ep.pumpAlwaysOpen,
      })),
      latestByDevice,
      requests: [...this.requests.values()].map((r) => ({ id: r.id, kind: r.kind, status: r.status, origin: r.origin, polls: r.polls.length, versions: r.deliveredVersions.length })),
      deliveries: this.deliveries,
      bypassTasks: this.bypassTasks,
      commands: this.commands,
    }
  }
}

function compactMetrics(view) {
  if (view.kind === 'trend') return view.compliance
  if (view.kind === 'peak') return { coreEnvelope: view.coreEnvelope, counts: view.certificationCounts, pending: view.pendingWindows.length, missing: view.missing.length }
  return { met: view.met, evidenceSpan: view.evidenceSpan, coverageSeconds: view.coverageSeconds }
}

function collectFragmentUids(view) {
  const uids = new Set()
  if (view.segments) for (const s of view.segments) uids.add(s.uid)
  if (view.rawFragments) for (const f of view.rawFragments) uids.add(f.uid)
  return [...uids]
}
