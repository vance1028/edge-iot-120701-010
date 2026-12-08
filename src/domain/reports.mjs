// 班报视图装配：同一批带来源观测，按两类接收请求给出不同切面。
//   trend  日常工艺：强调低段连续趋势与“当前确有的分辨力”，粗档只允许约定的短段；
//   peak   事故复查：按整个峰值区间保留带实际来源的原始观测，上界待核/旁路分段显式列出；
//   continuation 班报接续：核对最低覆盖时长与交班去重状态。
// 视图全部由 append-only 观测派生；交付时冻结的版本不受后来峰值/改档影响。

import {
  deriveConcentration,
  sourceTimeWindow,
} from './calibration.mjs'
import { attributePort } from './episodes.mjs'
import { mergeIntervals, unionLength, round1 } from './time.mjs'

const CONC_DEVICES = new Set(['old', 'new', 'reference'])

export function enrichObs(store, obs) {
  const conc = deriveConcentration(obs, store.site)
  let attr = null
  if (CONC_DEVICES.has(obs.device) || obs.incoming) {
    attr = attributePort(obs, store.episodes)
  }
  const portForSource = attr?.provenPort ?? attr?.assertedPort ?? obs.port ?? null
  const sourceWindow = portForSource != null && CONC_DEVICES.has(obs.device)
    ? sourceTimeWindow(store.site, obs.device, portForSource, obs.t)
    : (obs.sourceWindow ?? null)
  const half = obs.supportHalf ?? (store.session?.cadence ? store.session.cadence / 2 : 0)
  // 泵实际开位：取该时刻之前最近的阀见证；泵停则气路不成立，浓度主张不可证。
  const pumpInfo = CONC_DEVICES.has(obs.device) ? pumpAt(store, obs.t) : { open: null }
  const reasons = [...(attr?.reasons ?? []), ...(conc?.reasons ?? [])]
  let interval = conc?.interval ?? null
  if (pumpInfo.open === false) {
    interval = null
    reasons.push('pump-closed-unproven')
  }
  return {
    uid: obs.uid,
    origin: obs.origin,
    device: obs.device,
    boot: obs.boot ?? null,
    seq: obs.seq ?? null,
    t: obs.t,
    recv: obs.recv ?? null,
    port: attr?.provenPort ?? null,
    assertedPort: attr?.assertedPort ?? obs.port ?? null,
    mixing: attr?.mixing ?? false,
    episode: attr?.episode ?? null,
    pumpOpen: pumpInfo.open,
    pump: obs.device === 'valve' ? obs.rawValues?.[2] : pumpInfo.open === null ? null : pumpInfo.open ? 1 : 0,
    gear: conc?.gear ?? null,
    quantum: conc?.resolution ?? null,
    interval,
    oneSided: conc?.oneSided ?? null,
    clipped: conc?.clipped ?? false,
    lampOk: conc?.lampOk ?? null,
    crossConflict: conc?.crossConflict ?? false,
    certification: interval ? certificationTier(obs, conc) : 'none',
    reasons,
    sourceWindow,
    support: half > 0 ? { lo: round1(obs.t - half), hi: round1(obs.t + half) } : { lo: obs.t, hi: obs.t },
    rawValues: obs.rawValues,
    samplesBlock: obs.samplesBlock ? {
      blockId: obs.samplesBlock.blockId,
      min: Math.min(...obs.samplesBlock.values),
      max: Math.max(...obs.samplesBlock.values),
      mean: round1(obs.samplesBlock.values.reduce((a, b) => a + b, 0) / obs.samplesBlock.values.length),
      values: obs.samplesBlock.values,
    } : null,
    relay: obs.relay ?? null,
    relayCopies: obs.relayCopies ?? null,
    action: obs.action ?? null,
  }
}

/** 时刻 t 之前最近一条阀见证的泵状态（1=开）。 */
function pumpAt(store, t) {
  let latest = null
  for (const o of store.obsList()) {
    if (o.device !== 'valve' || !Array.isArray(o.rawValues)) continue
    if (o.t <= t && (!latest || o.t >= latest.t)) latest = o
  }
  if (!latest) return { open: null, uid: null }
  return { open: latest.rawValues[2] === 1, uid: latest.uid, t: latest.t }
}

function certificationTier(obs, conc) {
  if (!conc?.interval) return 'none'
  if (obs.device === 'reference') return conc.independent ? 'bypass-independent' : 'reference'
  if (conc.oneSided === 'lower' || conc.clipped) return 'lower-only'
  if (obs.device === 'new') return 'cross-two-sided'
  if (obs.incoming) return obs.port ? 'incoming-two-sided' : 'unlocated-interval'
  return 'direct-two-sided'
}

function visibleObs(store, asOf) {
  return store.obsList().filter((o) => asOf == null || o.t <= asOf + 1e-9)
}

function windowOf(req, kind, asOf) {
  const p = req.params ?? {}
  if (Array.isArray(req.window)) return [req.window[0], req.window[1]]
  if (kind === 'trend') return [req.at ?? 0, p.through ?? asOf ?? req.at ?? 0]
  if (kind === 'peak') return [req.at ?? 0, p.until ?? asOf ?? req.at ?? 0]
  return [req.at - (p.minimumCoverage ?? 0), req.at]
}

function clipIntervalToWindow(iv, w0, w1) {
  const lo = Math.max(iv.lo, w0)
  const hi = Math.min(iv.hi, w1)
  return hi >= lo ? { lo, hi } : null
}

/** 日常工艺趋势视图（仅旧盒低段连续通道 + 其档位事实）。 */
export function buildTrendView(store, req, asOf) {
  const [w0, w1] = windowOf(req, 'trend', asOf)
  const needQ = req.params?.needsLowQuantum ?? 4
  const allowance = req.params?.coarseAllowanceSeconds ?? 0
  const enriched = visibleObs(store, asOf)
    .map((o) => enrichObs(store, o))
    .filter((e) => e.device === 'old' && e.t >= w0 && e.t <= w1 && e.interval)
    .sort((a, b) => a.t - b.t || String(a.uid).localeCompare(String(b.uid)))

  const segments = enriched.map((e) => {
    let grade = 'unknown'
    if (e.mixing) grade = 'switch-mix'
    else if (e.clipped || e.oneSided === 'lower') grade = 'clipped-lower'
    else if (e.quantum != null && e.quantum <= needQ) grade = 'fine'
    else if (e.quantum != null) grade = 'coarse'
    return { ...e, grade }
  })

  const supportInWindow = (seg) => clipIntervalToWindow(seg.support, w0, w1)
  const fineSegs = segments.filter((s) => s.grade === 'fine')
  const coarseSegs = segments.filter((s) => s.grade === 'coarse')
  const mixSegs = segments.filter((s) => s.grade === 'switch-mix')
  const clipSegs = segments.filter((s) => s.grade === 'clipped-lower')

  const coverageSeconds = unionLength(segments.map(supportInWindow).filter(Boolean))
  const fineSeconds = unionLength(fineSegs.map(supportInWindow).filter(Boolean))
  const coarseSeconds = unionLength(coarseSegs.map(supportInWindow).filter(Boolean))
  const mixSeconds = unionLength(mixSegs.map(supportInWindow).filter(Boolean))

  // 同口连续段（切换混入不计入任何一口的连续序列）
  const portRuns = []
  for (const port of [1, 2]) {
    const runSegs = segments.filter((s) => !s.mixing && s.port === port)
    if (!runSegs.length) continue
    const gaps = []
    for (let i = 1; i < runSegs.length; i++) {
      const prev = runSegs[i - 1]
      const cur = runSegs[i]
      const gap = cur.t - prev.t
      if (gap > (store.session?.cadence ? store.session.cadence * 1.5 : 12)) gaps.push({ after: prev.t, gap })
    }
    portRuns.push({
      port,
      firstT: runSegs[0].t,
      lastT: runSegs.at(-1).t,
      points: runSegs.length,
      gaps,
      quantum: [...new Set(runSegs.map((s) => s.quantum).filter(Boolean))],
    })
  }

  // 低段分辨力：约定的低段通道是旧盒低档，其档位量子由场地表给定（low.quantum=2）。
  // 窗口内实际见到的 fine 片段量子另报 quantumAssuredWindow（换口隔离可能使某段被 quarantine）。
  const lowChannelQuantum = store.site.sensorModes?.low?.quantum ?? null
  const quantumAssuredWindow = fineSegs.length ? Math.min(...fineSegs.map((s) => s.quantum)) : null
  const quantumMet = lowChannelQuantum != null && lowChannelQuantum <= needQ
  const coarseMet = coarseSeconds <= allowance + 1e-9
  const windowSeconds = round1(w1 - w0)
  const sampled = Boolean(store.session?.cadence)
  const coveredIntervals = mergeIntervals(segments.map(supportInWindow).filter(Boolean))
  const uncoveredWindows = subtractIntervals([{ lo: w0, hi: w1 }], coveredIntervals)
  // 换口 episode 与窗口相交的时长（交班数据里该段恰好 13s，与 coarseAllowanceSeconds 对应）
  const switchEpisodeSeconds = round1(unionLength(
    store.episodes
      .map((ep) => ({ lo: ep.commandAt, hi: ep.arrivedAt ?? ep.commandAt }))
      .map((iv) => clipIntervalToWindow(iv, w0, w1))
      .filter(Boolean),
  ))

  const missing = []
  if (sampled) {
    for (const iv of uncoveredWindows) missing.push({ type: 'no-observation', interval: iv, reason: '窗口内没有可证采样支撑' })
  }
  if (!coarseMet) {
    missing.push({ type: 'coarse-over-allowance', seconds: round1(coarseSeconds), allowance, reason: '粗档段超出工艺岗同意的短段时长' })
  }
  for (const s of clipSegs) {
    missing.push({ type: 'low-ceiling-lower-only', uid: s.uid, t: s.t, interval: s.interval, reason: '低档触顶截顶，只有下界；移交峰值复查切面' })
  }

  const continuous = sampled ? uncoveredWindows.length === 0 : null

  return {
    kind: 'trend',
    window: [w0, w1],
    coverageModel: sampled ? 'sampled-support' : 'sparse-records',
    requirement: { needsLowQuantum: needQ, coarseAllowanceSeconds: allowance },
    resolutionProfile: segments.map((s) => ({
      t: s.t, grade: s.grade, port: s.port, mixing: s.mixing, gear: s.gear,
      quantum: s.quantum, interval: s.interval, uid: s.uid,
    })),
    segments,
    portRuns,
    metrics: {
      windowSeconds,
      coverageSeconds: round1(coverageSeconds),
      fineSeconds: round1(fineSeconds),
      coarseSeconds: round1(coarseSeconds),
      switchMixSeconds: round1(mixSeconds),
      switchEpisodeSeconds,
      clippedPoints: clipSegs.length,
      lowChannelQuantum,
      quantumAssuredWindow,
      quantumMet,
      coarseMet,
      coverageRatio: windowSeconds > 0 ? round1(coverageSeconds / windowSeconds) : 0,
    },
    compliance: {
      ok: quantumMet && coarseMet && (continuous === null || continuous),
      quantumMet,
      coarseMet,
      continuous,
      notes: [
        quantumMet
          ? `低段通道量子 ${lowChannelQuantum} ≤ 要求 ${needQ}，低浓度细趋势可证`
          : `低段量子 ${lowChannelQuantum} 不满足要求 ${needQ}`,
        coarseMet
          ? `粗档量化段 ${round1(coarseSeconds)}s ≤ 同意额度 ${allowance}s`
          : `粗档量化段 ${round1(coarseSeconds)}s > 额度 ${allowance}s`,
        switchEpisodeSeconds > 0
          ? `换口过渡段 ${switchEpisodeSeconds}s 已按阀见证隔离，未写成同口连续`
          : '窗口内无换口过渡段',
        sampled ? '现场按固定节拍采样，支撑区间铺满窗口' : '交班为稀疏事件记录，连续性按带来源片段与换口隔离接续',
      ],
    },
    missing,
  }
}

/** 事故复查峰值视图：全量原始来源观测 + 可证包络 + 上界待核/旁路覆盖。 */
export function buildPeakView(store, req, asOf) {
  const [w0, w1] = windowOf(req, 'peak', asOf)
  const expected = req.params?.expectedRange ?? null
  const acceptsLower = req.params?.acceptsLowerBound ?? false
  const enriched = visibleObs(store, asOf)
    .map((o) => enrichObs(store, o))
    .filter((e) => (CONC_DEVICES.has(e.device) || e.origin === 'incoming') && e.t >= w0 && e.t <= w1 && e.interval)
    .sort((a, b) => a.t - b.t || a.device.localeCompare(b.device) || String(a.uid).localeCompare(String(b.uid)))

  const rawBlocks = []
  for (const blk of store.rawBlocks) {
    if (blk.t >= w0 && blk.t <= w1 && (asOf == null || blk.t <= asOf)) {
      rawBlocks.push({ ...blk, min: Math.min(...blk.values), max: Math.max(...blk.values), mean: round1(blk.values.reduce((a, b) => a + b, 0) / blk.values.length) })
    }
  }

  // 整个窗口的浓度包络
  const windowEnvelope = envelopeOf(enriched)

  // 峰值核心：触及业务预期峰值带或被截顶的片段
  const eLo = expected?.[0] ?? null
  const core = enriched.filter((e) => {
    if (e.clipped || e.oneSided === 'lower') return true
    if (eLo != null && e.interval.lo != null && e.interval.hi != null && e.interval.hi >= eLo) return true
    if (eLo != null && e.interval.hi == null && e.interval.lo >= eLo) return true
    return false
  })
  const coreEnvelope = envelopeOf(core)
  // 去掉单侧（截顶下界）片段后的双侧可证包络；以及仅由旧盒直测/独立旁路
  // （不含新盒交叉宽区间）构成的直接确认包络。
  const boundedCoreEnvelope = envelopeOf(core.filter((e) => e.interval?.hi != null)).interval
  const directCore = core.filter((e) => ['direct-two-sided', 'bypass-independent', 'reference'].includes(e.certification))
  const directConfirmedEnvelope = envelopeOf(directCore.filter((e) => e.interval?.hi != null)).interval
  const expectedOverlaps = expected
    ? core.some((e) => e.interval && e.interval.lo <= expected[1] && (e.interval.hi ?? Infinity) >= expected[0])
    : false

  // 阀与泵见证（整个峰值区间的换口证据）
  const valveWitnesses = visibleObs(store, asOf)
    .filter((o) => o.device === 'valve' && o.t >= w0 - 30 && o.t <= w1)
    .map((o) => ({ uid: o.uid, t: o.t, values: o.rawValues, action: o.action ?? null }))
    .sort((a, b) => a.t - b.t)
  const episodes = store.episodes.filter((ep) => ep.commandAt <= w1 && (ep.arrivedAt ?? ep.commandAt) >= w0 - 30)

  // 确认分级统计
  const tiers = {}
  for (const e of core) tiers[e.certification] = (tiers[e.certification] ?? 0) + 1

  // 上界待核窗口（观测时间轴）：核心区里仅 lower-only 的支撑，且没有 direct/bypass 双侧支撑覆盖
  const directSupports = core
    .filter((e) => e.certification === 'direct-two-sided' || e.certification === 'bypass-independent' || e.certification === 'reference')
    .map((e) => e.support)
  const lowerOnly = core.filter((e) => e.certification === 'lower-only')
  const pendingObsWindows = []
  for (const seg of lowerOnly) {
    const sup = clipIntervalToWindow(seg.support, w0, w1)
    if (!sup) continue
    const coveredByDirect = mergeIntervals(directSupports.map((s) => clipIntervalToWindow(s, w0, w1)).filter(Boolean))
    const uncovered = subtractIntervals([sup], coveredByDirect)
    for (const iv of uncovered) pendingObsWindows.push({ ...iv, uid: seg.uid, t: seg.t, reason: '低档截顶：仅有下界，等待高档直测或独立旁路' })
  }

  // 源时间轴上的独立旁路确认（旁路只覆盖一段）
  const bypassConfirmations = enriched
    .filter((e) => e.certification === 'bypass-independent' && e.sourceWindow)
    .map((e) => ({ uid: e.uid, reportT: e.t, sourceWindow: e.sourceWindow, interval: e.interval, tag: e.rawValues?.[3], errorNo: e.rawValues?.[4] }))
  const directSourceConfirms = core
    .filter((e) => (e.certification === 'direct-two-sided' || e.certification === 'bypass-independent') && e.sourceWindow && e.interval.hi != null)
    .map((e) => ({ uid: e.uid, sourceWindow: e.sourceWindow, interval: e.interval, device: e.device }))

  // 旁路任务登记的计划覆盖 vs 实际确认
  const bypassTasks = (store.bypassTasks ?? []).map((t) => ({ ...t }))

  const missing = []
  // 待核窗口按合并区间去重，但保留来源片段与原因
  const pendingMerged = mergeLike(pendingObsWindows)
  for (const pw of pendingMerged) {
    const contributors = pendingObsWindows.filter((w) => w.lo <= pw.interval.hi && w.hi >= pw.interval.lo)
    missing.push({
      type: 'upper-bound-pending-obs-axis',
      interval: pw.interval,
      uids: [...new Set(contributors.map((c) => c.uid))],
      t: contributors[0]?.t ?? null,
      reason: '低档截顶仅有下界；该观测时间轴区段尚无高档直测/独立旁路的双侧覆盖',
    })
  }
  for (const task of bypassTasks) {
    const confirmed = mergeIntervals(bypassConfirmations.map((b) => ({ lo: b.sourceWindow.lo, hi: b.sourceWindow.hi })))
    const planned = task.coverSource ? [{ lo: task.coverSource[0], hi: task.coverSource[1] }] : []
    for (const gap of subtractIntervals(planned, confirmed)) {
      missing.push({ type: 'bypass-coverage-gap', interval: gap, taskId: task.id, reason: '旁路耗时且只覆盖部分取样区间，不能整班替代' })
    }
  }
  const unlocated = enriched.filter((e) => e.reasons.includes('sampling-port-unlocated'))
  for (const e of unlocated) {
    missing.push({ type: 'unlocated-port', uid: e.uid, t: e.t, interval: e.interval, reason: '未找到确切采样口：仅交可证浓度区间，不归属气路时间' })
  }
  // 低分辨力损失（高档量化导致的低段粗化）作为“当前还不能取得”的能力项
  const coarsePeak = core.filter((e) => e.quantum != null && e.quantum > 4 && e.interval?.hi != null)
  if (coarsePeak.length) {
    const q = Math.max(...coarsePeak.map((e) => e.quantum))
    missing.push({ type: 'low-resolution-lost', quantum: q, points: coarsePeak.length, reason: '高档扩大峰值确证，但低段只剩粗量化；已确认的低段细趋势不被覆盖' })
  }

  const expectedCheck = expected
    ? {
        expectedRange: expected,
        coreEnvelope: coreEnvelope.interval,
        boundedCoreEnvelope,
        directConfirmedEnvelope,
        overlaps: expectedOverlaps,
        acceptsLowerBound: acceptsLower,
      }
    : null

  return {
    kind: 'peak',
    window: [w0, w1],
    asOf,
    expectedCheck,
    rawFragments: enriched,
    rawBlocks,
    valveTimeline: valveWitnesses,
    episodes,
    windowEnvelope: windowEnvelope.interval,
    coreEnvelope: coreEnvelope.interval,
    boundedCoreEnvelope,
    directConfirmedEnvelope,
    certificationCounts: tiers,
    confirmations: { directSourceConfirms, bypassConfirmations },
    pendingWindows: pendingMerged,
    bypassTasks,
    missing,
    deliveryEligibility: acceptsLower
      ? 'accepts-lower-bound-pieces-while-upper-pending'
      : 'requires-two-sided',
  }
}

/** 班报接续视图：覆盖时长核对 + 交班去重/快照状态。 */
export function buildContinuationView(store, req, asOf) {
  const [w0, w1] = windowOf(req, 'continuation', asOf)
  const minCoverage = req.params?.minimumCoverage ?? 0
  const obs = visibleObs(store, asOf).filter((o) => o.t >= w0 - 60 && o.t <= w1 + 60)
  const ts = obs.map((o) => o.t).filter(Number.isFinite).sort((a, b) => a - b)
  const earliest = ts[0] ?? null
  const latest = ts.at(-1) ?? null
  const span = earliest != null ? round1(latest - earliest) : 0
  const supportIv = obs.map((o) => {
    const h = o.supportHalf ?? (store.session?.cadence ? store.session.cadence / 2 : 0)
    return h > 0 ? { lo: o.t - h, hi: o.t + h } : null
  }).filter(Boolean)
  const coverageSeconds = round1(unionLength(supportIv))
  const byDevice = {}
  for (const o of obs) byDevice[o.device] = (byDevice[o.device] ?? 0) + 1
  return {
    kind: 'continuation',
    window: [w0, w1],
    minimumCoverage: minCoverage,
    evidenceSpan: span,
    coverageSeconds,
    met: span >= minCoverage || coverageSeconds >= minCoverage,
    earliest,
    latest,
    byDevice,
    relayCopies: store.handoffMeta?.relayCopies?.length ?? 0,
    requests: [...store.requests.values()].map((r) => ({ id: r.id, kind: r.kind, number: r.number, status: r.status })),
    deliveries: store.deliveries.map((d) => ({ number: d.number, purpose: d.purpose, range: d.range, status: d.status, t: d.t })),
  }
}

function envelopeOf(enriched) {
  const ivs = enriched.map((e) => e.interval).filter(Boolean)
  if (!ivs.length) return { interval: null }
  const lo = Math.min(...ivs.map((i) => i.lo).filter((v) => v != null))
  const hiVals = ivs.map((i) => i.hi).filter((v) => v != null)
  const hasOpen = ivs.some((i) => i.hi == null)
  return { interval: { lo: round1(lo), hi: hasOpen ? null : round1(Math.max(...hiVals)) } }
}

/** 从 base 区间集合中减去 cuts，返回剩余区间。 */
export function subtractIntervals(base, cuts) {
  const out = []
  for (const b of mergeIntervals(base)) {
    let pieces = [b]
    for (const c of mergeIntervals(cuts)) {
      const next = []
      for (const p of pieces) {
        if (c.hi <= p.lo || c.lo >= p.hi) { next.push(p); continue }
        if (c.lo > p.lo) next.push({ lo: p.lo, hi: Math.min(p.hi, c.lo) })
        if (c.hi < p.hi) next.push({ lo: Math.max(p.lo, c.hi), hi: p.hi })
      }
      pieces = next.filter((p) => p.hi >= p.lo)
    }
    out.push(...pieces)
  }
  return out
}

function mergeLike(windows) {
  return mergeIntervals(windows.map((w) => ({ lo: w.lo ?? w.interval?.lo, hi: w.hi ?? w.interval?.hi })).filter((w) => Number.isFinite(w.lo) && Number.isFinite(w.hi)))
    .map((iv) => ({ interval: iv }))
}
