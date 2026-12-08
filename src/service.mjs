// KilnService：本地服务的领域编排层。
// 负责：装载交班包、连接五类台架设备、驱动合成烟气时间线、办理换口/改档、
// 接收旁路与外部来件、把可信片段装配给两类班报请求并登记生产记录端签收。
// HTTP 层（src/http.mjs）与演示脚本都只调用这里的方法，便于直接测试。

import { ShiftStore } from './domain/store.mjs'
import { loadDataBundle, extractPort } from './domain/handoff.mjs'
import { timeToClock } from './domain/time.mjs'
import { SimPlant, LIVE_CADENCE } from './sim/plant.mjs'

export class KilnService {
  /**
   * @param {object} opts
   * @param {object} opts.site 场地表
   * @param {object|null} opts.fleet startFleet/connectFleet 的结果；无设备时动作接口返回 device-offline
   * @param {string} [opts.dataDir]
   * @param {number} [opts.startAt=100]
   */
  constructor({ site, fleet = null, dataDir = null, startAt = 100 } = {}) {
    if (!site) throw new Error('KilnService 需要 site 场地表')
    this.site = site
    this.fleet = fleet
    this.dataDir = dataDir
    this.startAt = startAt
    this.store = new ShiftStore(site)
    this.plant = null
    this.ready = false
  }

  device(name) {
    const client = this.fleet?.clients?.get(name)
    if (!client) {
      const err = new Error(`设备 ${name} 未连接（服务未以 --with-bench 启动或未提供端口表）`)
      err.code = 'device-offline'
      throw err
    }
    return client
  }

  /** 启动时装载交班资料（不触碰设备）。 */
  async loadHandoff(dataDir = this.dataDir) {
    if (!dataDir) return null
    const bundle = await loadDataBundle(dataDir)
    this.site = bundle.site
    this.store.site = bundle.site
    const meta = this.store.loadBundle(bundle)
    this.ready = true
    return meta
  }

  /** 开始一个新的现场跟踪班次段：复位设备、写入初始寄存器、建立植物时间线。 */
  async startSession({ startAt = this.startAt, cadence = LIVE_CADENCE, resetDevices = true } = {}) {
    if (resetDevices && this.fleet) {
      await Promise.all([...this.fleet.clients.values()].map((c) => c.reset().catch(() => null)))
    }
    this.plant = new SimPlant(this.site, { startAt, cadence })
    this.store.session = { startedAt: startAt, now: startAt, cadence }
    // 初始状态写入三台在线设备并读回入栈（clock 按各设备 offset 编码）
    await this.#pushTick(startAt, { initial: true })
    this.store.logCommand({ type: 'session-start', at: startAt })
    return this.state()
  }

  /** 推进合成时间线到 to（按 cadence 逐拍产生光谱并写入台架设备）。 */
  async advance({ to, step = null } = {}) {
    this.#requireSession()
    const cadence = step ?? this.plant.cadence
    // 节拍网格以“最后一个已生成采样拍”为起点；操作员动作只移动逻辑时钟，
    // 不能让后续 advance 跳过某个采样拍（换口时刻仍应有该拍观测）。
    const gridFrom = this.store.session.lastTickAt ?? this.store.session.startedAt ?? this.store.session.now
    if (to < gridFrom) throw new Error(`advance 目标时间 ${to} 早于最后采样拍 ${gridFrom}`)
    const pushed = []
    let t = Math.round((gridFrom + cadence) * 1000) / 1000
    while (t <= to + 1e-9) {
      const got = await this.#pushTick(t)
      pushed.push(...got)
      this.store.session.now = Math.max(this.store.session.now, t)
      t = Math.round((t + cadence) * 1000) / 1000
    }
    this.store.logCommand({ type: 'advance', to, ticks: pushed.length ? new Set(pushed.map((p) => p.device)).size : 0 })
    return { now: this.store.session.now, lastTickAt: this.store.session.lastTickAt, pushed: pushed.length, observations: pushed }
  }

  /** 操作员办理换口：写阀寄存器（目标口+下发号），植物状态机开始过渡。 */
  async switchPort({ at, target = 2, dispatch = 16 }) {
    this.#requireSession()
    const t = at ?? this.store.session.now
    this.#touch(t)
    this.plant.commandSwitch({ at: t, target, dispatch })
    const values = this.plant.valvePayload(t)
    const resp = await this.device('valve').config(values, { clock: timeToClock(t, this.#offset('valve')) })
    const obs = this.#obsFromResponse('valve', resp, t, { action: `switch-command#${dispatch}` })
    this.store.ingest(obs)
    this.store.logCommand({ type: 'switch-port', at: t, target, dispatch, actual: values[1] })
    return { command: { at: t, target, dispatch, values }, valveObs: obs.uid, episodes: this.store.episodes }
  }

  /** 操作员实际改档：写旧盒量程码（low->high 或反向）。 */
  async setRange({ at, device: name = 'old', mode }) {
    this.#requireSession()
    if (!['low', 'high'].includes(mode)) throw new Error('mode 只能是 low|high')
    const t = at ?? this.store.session.now
    if (name !== 'old') throw new Error('当前改档办理对象为旧盒（本机量程档）')
    this.#touch(t)
    this.plant.setOldGear(mode, t)
    const values = this.plant.oldPayload(t)
    const resp = await this.device(name).config(values, { clock: timeToClock(t, this.#offset(name)) })
    const obs = this.#obsFromResponse(name, resp, t, { action: `range-${mode}` })
    this.store.ingest(obs)
    this.store.logCommand({ type: 'set-range', at: t, device: name, mode, rangeCode: values[0], values })
    return { at: t, mode, rangeCode: values[0], values, obsUid: obs.uid }
  }

  /** 派发独立旁路盒任务（耗时，只覆盖声明的源时间子区间）。 */
  dispatchBypass({ id = 'B-1', at, coverSource }) {
    this.#requireSession()
    const t = at ?? this.store.session.now
    this.#touch(t)
    const task = this.store.addBypassTask({ id, dispatchedAt: t, coverSource, status: 'dispatched' })
    this.store.logCommand({ type: 'bypass-dispatch', at: t, id, coverSource })
    return task
  }

  /** 旁路回件到达：通过参照盒台架的 sample 通道写入独立旁路观测并读回入栈。 */
  async observeBypass({ at, lo, hi, tag = 21, errorNo = 2, id = 'B-1' }) {
    this.#requireSession()
    const t = at ?? this.store.session.now
    this.#touch(t)
    const values = this.plant.bypassPayload({ lo, hi, tag, errorNo })
    const block = Array.from({ length: 12 }, (_, i) => Math.round((lo + hi) / 2 + ((i % 5) - 2) * 2))
    const resp = await this.device('reference').sample(values, { clock: timeToClock(t, this.#offset('reference')), samples: block })
    const obs = this.#obsFromResponse('reference', resp, t, { action: `bypass-${id}`, supportHalf: 0 })
    obs.sourceWindowOverride = undefined
    this.store.ingest(obs)
    const task = this.store.bypassTasks.find((b) => b.id === id)
    if (task) { task.status = 'observed'; task.observedAt = t; task.obsUid = obs.uid; task.interval = [lo, hi] }
    this.store.logCommand({ type: 'bypass-observe', at: t, id, interval: [lo, hi], uid: obs.uid })
    return { obsUid: obs.uid, values, task }
  }

  /** 通用业务来件入库（含找不到确切采样口的来件：只保留可证区间）。 */
  ingestIncoming(record) {
    const t = record.t ?? this.store.session?.now ?? 0
    const obs = {
      uid: record.uid ?? `incoming:${record.source ?? 'note'}:${t}:${this.store.ingestSeq + 1}`,
      origin: 'incoming',
      device: record.device ?? 'incoming',
      t,
      recv: record.recv ?? null,
      rawValues: record.values ?? [],
      port: record.port ?? null,
      incoming: true,
      claim: record.claim ?? (record.concentration ? {
        lo: record.concentration.lo ?? null,
        hi: record.concentration.hi ?? null,
        resolution: record.concentration.resolution ?? null,
      } : null),
      samplesBlock: record.samplesBlock ? { blockId: record.blockId ?? 'in', values: record.samplesBlock } : null,
      note: record.note ?? null,
      supportHalf: record.supportHalf ?? 0,
    }
    this.store.ingest(obs)
    this.store.logCommand({ type: 'incoming', at: t, uid: obs.uid, note: obs.note })
    return obs
  }

  createRequest(req) {
    return this.store.addRequest({ ...req, at: req.at ?? this.store.session?.now ?? 0 })
  }

  view(id, asOf = null) {
    return this.store.viewRequest(id, asOf)
  }

  poll(id, asOf = null) {
    return this.store.pollRequest(id, asOf)
  }

  /**
   * 交付请求视图给使用方并写生产记录端台账（ledger 台架 config）。
   * 交付即冻结版本；台账状态 1=签收。
   */
  async deliver(id, { number, range, purpose, signed = true, asOf = null, writeLedger = true } = {}) {
    const req = this.store.getRequest(id)
    const deliveryNumber = number ?? req.number
    if (deliveryNumber == null) throw new Error('交付需要台账交付号')
    const t = asOf ?? this.store.session?.now ?? req.at ?? 0
    const status = signed ? 1 : 0
    let ledgerResponse = null
    if (writeLedger && this.fleet?.clients?.has('ledger')) {
      const values = [deliveryNumber, range ?? 1, purpose ?? 1, status]
      ledgerResponse = await this.device('ledger').config(values, { clock: timeToClock(t, this.#offset('ledger')) })
      const ledgerObs = this.#obsFromResponse('ledger', ledgerResponse, t, { action: `deliver-${deliveryNumber}` })
      this.store.ingest(ledgerObs)
    }
    const frozen = this.store.freezeDelivery(id, { number: deliveryNumber, range, purpose, ledgerStatus: status, asOf: t, ledgerResponse })
    this.store.logCommand({ type: 'deliver', requestId: id, number: deliveryNumber, range, purpose, status, version: frozen.version })
    return frozen
  }

  state() {
    return {
      service: 'kiln-spectral-headroom',
      ready: this.ready,
      connectedDevices: this.fleet ? [...this.fleet.clients.keys()] : [],
      ports: this.fleet?.ports ?? null,
      ...this.store.state(),
    }
  }

  async shutdown() {
    await this.fleet?.stop?.()
  }

  // ---- 内部 ----

  #requireSession() {
    if (!this.plant || !this.store.session) throw new Error('现场跟踪段尚未 startSession')
  }

  #touch(t) {
    if (this.store.session && Number.isFinite(t)) {
      this.store.session.now = Math.max(this.store.session.now, t)
    }
  }

  #offset(name) {
    return this.site.devices.find((d) => d.name === name)?.offset ?? 0
  }

  /** 在逻辑时刻 t 生成三设备报文，写入台架并用响应入栈。 */
  async #pushTick(t, { initial = false } = {}) {
    const pushed = []
    const half = this.store.session?.cadence ? this.store.session.cadence / 2 : 1
    const jobs = [
      {
        name: 'old',
        values: this.plant.oldPayload(t),
        samples: this.plant.oldBlock(t),
      },
      {
        name: 'new',
        values: this.plant.newPayload(t),
        samples: undefined,
      },
      {
        name: 'valve',
        values: this.plant.valvePayload(t),
        samples: undefined,
      },
    ]
    for (const job of jobs) {
      const resp = await this.device(job.name).sample(job.values, {
        clock: timeToClock(t, this.#offset(job.name)),
        ...(job.samples ? { samples: job.samples } : {}),
      })
      const obs = this.#obsFromResponse(job.name, resp, t, { supportHalf: half })
      if (job.name === 'old' && job.samples) obs.samplesBlock = { blockId: `tick-${t}`, values: job.samples }
      this.store.ingest(obs)
      pushed.push({ device: job.name, uid: obs.uid, t, seq: resp.sequence })
    }
    this.store.session.lastTickAt = t
    if (initial) this.store.session.now = t
    return pushed
  }

  #obsFromResponse(device, resp, t, extra = {}) {
    return {
      uid: `live:${device}/${resp.boot}/${resp.sequence}@${t}`,
      origin: 'live',
      device,
      boot: resp.boot,
      seq: resp.sequence,
      t,
      recv: null,
      clock: resp.clock,
      rawValues: structuredClone(resp.values),
      samplesBlock: resp.samples ? { blockId: `retained-${resp.sequence}`, values: resp.samples } : null,
      port: extractPort(device, resp.values),
      incoming: false,
      ...extra,
    }
  }
}
