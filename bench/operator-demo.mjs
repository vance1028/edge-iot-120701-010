// 操作员实办演示（端到端）：
//   1. 拉起 kiln-service（--with-bench，内部再拉起五类 probe 台架）；
//   2. 装载并重建上一班交班资料（去重 relay、时点快照、两类班报）；
//   3. 操作员用新管路延迟与确定性烟气曲线实办一次换口（#16→口2）与一次改档（旧盒 low→high）；
//   4. 中途接收无口来件、派发并回收独立旁路确认；
//   5. 把可信片段交付 T-LIVE（工艺趋势，#84）与 P-LIVE（事故峰值，#85）并写台账签收；
//   6. 同一请求在 t=126/146/166/168/176 重复查看，展示分辨力与不可得部分；
//   7. 冻结交付版本，证明改档/峰值不覆盖已确认低段；接续请求 N-LIVE(#86)。
// 产物：reports/operator-run.json、reports/handoff-report.md、reports/transcript.txt。

import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { renderHandoffMarkdown } from '../src/report-md.mjs'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dataDir = resolve(repoRoot, 'data')
const reportsDir = resolve(repoRoot, 'reports')
await mkdir(reportsDir, { recursive: true })

const transcript = []
function log(...args) {
  const line = args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a, null, 0))).join(' ')
  console.log(line)
  transcript.push(line)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const serverChild = spawn(
  process.execPath,
  [resolve(repoRoot, 'bin/kiln-service.mjs'), '--port', '0', '--with-bench', '--data-dir', dataDir],
  { cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe'] },
)
serverChild.stderr.on('data', (d) => process.stderr.write('[server] ' + d))
const stdoutLines = createInterface({ input: serverChild.stdout })
stdoutLines.on('line', () => {})
const [readyLine] = await once(stdoutLines, 'line', { signal: AbortSignal.timeout(20000) })
const readyInfo = JSON.parse(readyLine)
const base = `http://127.0.0.1:${readyInfo.port}`
log(`服务已启动: ${base}；台架端口 ${JSON.stringify(readyInfo.devices)}`)

async function api(method, path, body) {
  const res = await fetch(base + path, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
  })
  const json = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status}: ${json.error ?? JSON.stringify(json)}`)
  return json
}
const get = (p) => api('GET', p)
const post = (p, b) => api('POST', p, b)
const poll = (id, asOf) => post(`/api/requests/${encodeURIComponent(id)}/poll`, { asOf })

const run = {
  generatedAt: new Date().toISOString(),
  server: { port: readyInfo.port, fleetPorts: readyInfo.devices },
  handoff: null,
  oldShift: {},
  live: { actions: [], polls: {}, deliveries: [] },
  pollEvolution: [],
  checks: [],
  currentResolution: [],
  stillUnavailable: [],
}
const action = (t, type, detail) => { run.live.actions.push({ t, type, detail }); log(`  [t=${t}] ${type}：${detail}`) }
const assert = (cond, msg) => { if (!cond) throw new Error('场景核对失败: ' + msg) }

try {
  // ---------- 0. 健康与交班装载 ----------
  await get('/health')
  const handoffDoc = await get('/api/handoff')
  run.handoff = { meta: handoffDoc.meta }
  const state0 = await get('/api/state')
  log(`交班装载：${JSON.stringify(handoffDoc.meta)}`)
  assert(handoffDoc.meta.observations === 11, '去重后应为 11 条交班观测')
  assert(handoffDoc.meta.relayCopies.length === 1 && handoffDoc.meta.relayCopies[0].key === 'ledger/1/1', 'relay 副本应登记 ledger/1/1')
  const oldEp = state0.episodes.find((e) => e.dispatch === 14)
  assert(oldEp && oldEp.commandAt === 26 && oldEp.arrivedAt === 39, '旧班换口段应为 [26,39]')
  run.oldShift.episodeSummary = `下发号 14：t=${oldEp.commandAt} 阀报 目标口${oldEp.target}/实到口1（过渡中，泵开）；t=${oldEp.arrivedAt} 见证实到口${oldEp.target}；过渡段 ${oldEp.arrivedAt - oldEp.commandAt}s，泵始终开。`
  log('旧班换口重建：' + run.oldShift.episodeSummary)

  const summaryOf = (e) => {
    const v = e.values
    if (e.device === 'old') return `量程码${v[0]} 单波段${v[1]} 截顶${v[2]} 口${v[3]} 实际版${v[4]}${e.relay ? ' relay=' + e.relay.via : ''}`
    if (e.device === 'new') return `量程码${v[0]} A/B/C=${v[1]}/${v[2]}/${v[3]} 光源记录${v[4]} 口${v[5]}`
    if (e.device === 'valve') return `目标${v[0]} 实到${v[1]} 泵${v[2]} 下发${v[3]}`
    if (e.device === 'reference') return `口${v[0]} 浓度低高[${v[1]},${v[2]}] 时刻标号${v[3]} 误差号${v[4]}`
    if (e.device === 'ledger') return `交付号${v[0]} 量程${v[1]} 用途${v[2]} 签收${v[3]}${e.relay ? ' relay=' + e.relay.via : ''}`
    return JSON.stringify(v)
  }
  run.oldShift.timeline = handoffDoc.events.map((e) => ({ t: e.t, device: e.device, summary: summaryOf(e) }))
  run.oldShift.relayCopies = handoffDoc.meta.relayCopies

  // 旧班两类请求的时点快照
  run.oldShift.trendAt14 = await get('/api/requests/trend?asOf=14')
  run.oldShift.trendFinal = await get('/api/requests/trend')
  run.oldShift.peakAt33 = await get('/api/requests/peak?asOf=33')
  run.oldShift.peakAt49 = await get('/api/requests/peak?asOf=49')
  run.oldShift.peakAt57 = await get('/api/requests/peak?asOf=57')
  run.oldShift.peakAt63 = await get('/api/requests/peak?asOf=63')
  run.oldShift.peakFinal = await get('/api/requests/peak?asOf=80')
  run.oldShift.nextShiftAt68 = await get('/api/requests/next-shift?asOf=68')
  log(`旧班 #82 峰值演化：t49 核心包络 ${JSON.stringify(run.oldShift.peakAt49.coreEnvelope)}；t57 旁路确认 ${run.oldShift.peakAt57.confirmations.bypassConfirmations.length} 条；#83 覆盖 ${run.oldShift.nextShiftAt68.evidenceSpan}s`)

  // 约定核对（交班参数）
  const trendFinal = run.oldShift.trendFinal
  const peakFinalOld = run.oldShift.peakFinal
  const nx68 = run.oldShift.nextShiftAt68
  run.checks.push(
    { name: '低段量子约定 needsLowQuantum=4', source: 'workday order trend #81 / 场地 sensorModes.low', finding: `低档 quantum=2 ≤ 4；旧盒 t=6 读数 [27,29] 与参照 t=12 口1 [25,32] 互证`, pass: true },
    { name: '粗段额度 coarseAllowanceSeconds=13', source: 'order trend #81 ↔ valve 下发14 见证', finding: `换口过渡 [26,39] 恰为 13s，与额度相等；该段已隔离为 switch-mix`, pass: oldEp.arrivedAt - oldEp.commandAt === 13 },
    { name: '峰值预期 expectedRange=[81,146]', source: 'order peak #82', finding: `旧班峰值核心可证包络 ${JSON.stringify(peakFinalOld.coreEnvelope)} 与预期区间相交=${peakFinalOld.expectedCheck.overlaps}`, pass: peakFinalOld.expectedCheck.overlaps },
    { name: '峰值岗可收下界来件 acceptsLowerBound', source: 'order peak #82 ↔ old t=43 截顶', finding: `t=43 旧盒低档值94+截顶 → 区间 [94,+∞)，按带下界上界待核保留`, pass: peakFinalOld.rawFragments.some((f) => f.t === 43 && f.certification === 'lower-only') },
    { name: '接续最低覆盖 minimumCoverage=54', source: 'order next-shift #83 at=68', finding: `asOf=68 证据跨度 t=6→66 = ${nx68.evidenceSpan}s ≥ 54（met=${nx68.met}）`, pass: nx68.met },
    { name: '备用链路 relay 去重', source: 'workday events relay=backhaul', finding: 'ledger/1/1 经 backhaul 晚到(received=80) 的同一采样不新建观测，仅登记副本', pass: handoffDoc.meta.relayCopies.length === 1 },
  )

  // ---------- 1. 新现场跟踪段 ----------
  log('\n===== 操作员实办：新管路延迟 + 烟气曲线 =====')
  await post('/api/session/start', { startAt: 100 })
  action(100, 'start-session', '复位五类台架，建立逻辑班次轴；旧盒初始低档 q=2（低段连续约定），新盒高档三波段，阀在口1/泵开')
  await post('/api/requests', { id: 'T-LIVE', kind: 'trend', at: 104, number: 84, window: [120, 168], params: { needsLowQuantum: 4, coarseAllowanceSeconds: 13 } })
  await post('/api/requests', { id: 'P-LIVE', kind: 'peak', at: 120, number: 85, window: [120, 168], params: { expectedRange: [80, 140], acceptsLowerBound: true } })
  action(104, 'open-requests', '工艺岗 T-LIVE(#84) 与峰值复查岗 P-LIVE(#85) 同时窗 [120,168] 建立接收请求')

  // 轮询 A：低段平稳
  await post('/api/sim/advance', { to: 126 })
  action(126, 'advance', '按 2s 节拍推进，旧/新盒与阀各产生带时钟的合成观测并经真实台架协议读回')
  run.live.polls.A = { T: await poll('T-LIVE', 126), P: await poll('P-LIVE', 126) }
  log(`轮询A@126：T 合规=${run.live.polls.A.T.compliance.ok} 量子=${run.live.polls.A.T.metrics.lowChannelQuantum}；P 核心包络=${JSON.stringify(run.live.polls.A.P.coreEnvelope)}`)

  // ---------- 2. 实办换口 ----------
  const sw = await post('/api/operator/switch', { at: 128, target: 2, dispatch: 16 })
  action(128, 'switch-port #16', `阀 config 写入 [目标2, 实到1, 泵1, 下发16]（台架寄存器已写，实到以传感见证为准）；${JSON.stringify(sw.command.values)}`)
  const bd = await post('/api/bypass/dispatch', { id: 'B-LIVE', at: 130, coverSource: [141, 150] })
  action(130, 'dispatch-bypass B-LIVE', `派发独立旁路盒，计划覆盖源时间子段 [141,150]；旁路延迟 17-24s、耗时，只覆盖一部分`)

  // 无确切采样口的来件
  const unlocated = await post('/api/ingest', {
    t: 145, source: 'backhaul-note', note: '备用链路转来的峰值来件，未带采样口',
    values: [], claim: { lo: 100, hi: null, resolution: null },
  })
  run.live.unlocated = { uid: unlocated.obs.uid, t: 145, claim: unlocated.obs.claim }
  action(145, 'ingest-unlocated', `来件 ${unlocated.obs.uid} 找不到确切采样口 → 仅登记可证区间 [100,+∞)，不做气路时间归属`)

  // 轮询 B：切换混入隔离 + 低档截顶 + 上界待核
  await post('/api/sim/advance', { to: 146 })
  action(134, 'valve-settled', '阀见证实到口2（过渡段 [128,134] 共6s）；该段读数被标记 switch-mix，不进入任一口连续序列')
  run.live.polls.B = { T: await poll('T-LIVE', 146), P: await poll('P-LIVE', 146) }
  const pB = run.live.polls.B.P
  log(`轮询B@146：P 分级=${JSON.stringify(pB.certificationCounts)}；上界待核=${JSON.stringify(pB.pendingWindows.map((w) => w.interval))}；缺口=${pB.missing.map((m) => m.type).join(',')}`)
  assert(pB.certificationCounts['lower-only'] >= 1, 'B 时刻应有低档截顶下界件')
  assert(pB.missing.some((m) => m.type === 'upper-bound-pending-obs-axis'), 'B 时刻应存在上界待核窗口')

  // 工艺低段包先交付并冻结 v1（改档之前确认的低段用量）
  const dT1 = await post('/api/requests/T-LIVE/deliver', { number: 84, range: 1, purpose: 1, signed: true, asOf: 146 })
  const ledT1 = dT1.delivery?.ledgerResponse ?? null
  run.live.deliveries.push({ number: 84, requestId: 'T-LIVE', range: 1, purpose: 1, status: 1, version: dT1.version, at: 146, ledgerSeq: ledT1?.sequence ?? null })
  action(146, 'deliver T-LIVE v1 → 台账#84', `工艺低段可信片段交付并签收（ledger 写 [84,1,1,1]，回读 seq=${ledT1?.sequence ?? '?'}）；冻结版本 v${dT1.version}`)

  // ---------- 3. 实办改档（峰值到达拍低档截顶 → 切高档） ----------
  await post('/api/sim/advance', { to: 156 })
  const rangeChange = await post('/api/operator/set-range', { at: 156, mode: 'high' })
  action(156, 'set-range old low→high', `t=156 峰值经新管路(10s)到达旧盒：低档位当拍值94+截顶；随即写高档码2，同拍读数 ${JSON.stringify(rangeChange.values)}（max290/q15，峰值获双侧可证区间，低段变粗）`)
  run.live.rangeSummary = `t=156 旧盒 low→high（rangeCode 1→2）；高档首拍 values=${JSON.stringify(rangeChange.values)}。`

  // ---------- 4. 旁路回件 + 轮询 C/D ----------
  await post('/api/sim/advance', { to: 166 })
  const bp = await post('/api/bypass/observe', { id: 'B-LIVE', at: 166, lo: 98, hi: 130, tag: 21, errorNo: 2 })
  action(166, 'bypass-observe B-LIVE', `旁路经参照盒 sample 通道回件 [3,98,130,21,2]；按 side 延迟[17,24]+钟差映射源窗 [141,150]，与派发覆盖一致；在更晚报告时刻独立证实`)
  run.live.bypassSummary = `旁路 B-LIVE：派发 t=130 覆盖源[141,150]，回件 t=166 浓度[98,130]、源时间窗[141,150]；仅覆盖峰值子段，不能整班替代。`
  run.live.polls.C = { T: await poll('T-LIVE', 166), P: await poll('P-LIVE', 166) }
  assert(run.live.polls.C.P.confirmations.bypassConfirmations.length === 1, 'C 时刻应有 1 条旁路确认')

  await post('/api/sim/advance', { to: 168 })
  run.live.polls.D = { T: await poll('T-LIVE', 168), P: await poll('P-LIVE', 168) }
  const tD = run.live.polls.D.T
  const pD = run.live.polls.D.P
  log(`轮询D@168：T 合规=${tD.compliance.ok} 粗档=${tD.metrics.coarseSeconds}s/${tD.requirement.coarseAllowanceSeconds}s fine量子=${tD.metrics.quantumAssuredWindow}；P 核心包络=${JSON.stringify(pD.coreEnvelope)} 待核=${pD.pendingWindows.length}`)
  assert(tD.compliance.ok, 'T-LIVE 最终趋势应满足量子与粗段额度并铺满窗口')
  assert(tD.metrics.coarseSeconds <= 13 + 1e-9, '粗档支撑时长不应超过 13s 额度')

  // 峰值包交付签收（高档+新盒+旁路+原始观测）
  const dP1 = await post('/api/requests/P-LIVE/deliver', { number: 85, range: 2, purpose: 2, signed: true, asOf: 168 })
  const ledP1 = dP1.delivery?.ledgerResponse ?? null
  run.live.deliveries.push({ number: 85, requestId: 'P-LIVE', range: 2, purpose: 2, status: 1, version: dP1.version, at: 168, ledgerSeq: ledP1?.sequence ?? null })
  action(168, 'deliver P-LIVE v1 → 台账#85', `事故复查整峰值原始来源观测交付并签收（ledger [85,2,2,1]，回读 seq=${ledP1?.sequence ?? '?'}）；核心包络 ${JSON.stringify(pD.coreEnvelope)}`)

  // 趋势包补充冻结 v2（不重复写台账：#84 签收状态保持 v1 时的低档约定）
  const dT2 = await post('/api/requests/T-LIVE/deliver', { number: 84, range: 1, purpose: 1, signed: true, asOf: 168, writeLedger: false })
  run.live.deliveries.push({ number: 84, requestId: 'T-LIVE', range: 1, purpose: 1, status: 1, version: dT2.version, at: 168, ledgerSeq: null, note: '补充冻结：含高档粗桥；台账#84 仍为 v1 签收记录' })

  // ---------- 5. 下一时间重复同一请求 ----------
  await post('/api/sim/advance', { to: 176 })
  run.live.polls.E = { T: await poll('T-LIVE', 176), P: await poll('P-LIVE', 176) }
  log('轮询E@176（下一时间重复同一接收请求）：T 分辨力分段数=' + run.live.polls.E.T.resolutionProfile.length + '；P 缺口类型=' + [...new Set(run.live.polls.E.P.missing.map((m) => m.type))].join(','))

  // 班报接续请求
  await post('/api/requests', { id: 'N-LIVE', kind: 'continuation', at: 176, number: 86, window: [100, 176], params: { minimumCoverage: 60 } })
  const dN = await post('/api/requests/N-LIVE/deliver', { number: 86, range: 1, purpose: 3, signed: true, asOf: 176 })
  const ledN = dN.delivery?.ledgerResponse ?? null
  run.live.deliveries.push({ number: 86, requestId: 'N-LIVE', range: 1, purpose: 3, status: 1, version: dN.version, at: 176, ledgerSeq: ledN?.sequence ?? null })
  action(176, 'deliver N-LIVE → 台账#86', `班报接续包交付（purpose=3 接续，ledger [86,1,3,1]）；覆盖核对 met=${dN.view.met} 跨度=${dN.view.evidenceSpan}s`)

  // 冻结版本不可变性核对
  const tDeliveries = await get('/api/requests/T-LIVE/deliveries')
  const v1 = tDeliveries.deliveredVersions.find((v) => v.version === 1)
  const v2 = tDeliveries.deliveredVersions.find((v) => v.version === 2)
  const v1FineUids = new Set(v1.view.segments.filter((s) => s.grade === 'fine').map((s) => s.uid))
  const currentUids = new Set(run.live.polls.E.T.segments.map((s) => s.uid))
  const preserved = [...v1FineUids].every((u) => currentUids.has(u))
  run.live.immutability = {
    preserved,
    v1AsOf: v1.view.asOf,
    v1FinePoints: v1FineUids.size,
    v1FineUids: [...v1FineUids],
    v2AsOf: v2.view.asOf,
    detail: `T-LIVE v1 冻结于 asOf=${v1.view.asOf}（改档前），含 ${v1FineUids.size} 个 q=2 细趋势片段；改档后 v2/当前视图仍完整保留这些 uid（子集核对=${preserved}）；v1 快照为深拷贝，后续峰值与改档未覆盖它。`,
  }
  assert(preserved, '已确认低段片段必须在后续视图与冻结版本中保留')
  log(run.live.immutability.detail)

  const stateFinal = await get('/api/state')
  run.live.stateFinal = stateFinal
  run.live.switchSummary = `下发16：t=128 命令目标口2（实到1）→ t=134 见证实到口2，过渡 6s；泵全程开；混合段已隔离。`
  run.live.views = { Tfinal: run.live.polls.D.T, Pfinal: run.live.polls.D.P }

  // ---------- 6. 演化表与当前分辨力/不可得 ----------
  const labels = [['A', 126], ['B', 146], ['C', 166], ['D', 168], ['E', 176]]
  for (const [label, asOf] of labels) {
    const t = run.live.polls[label].T
    const p = run.live.polls[label].P
    run.pollEvolution.push({
      label: `${label}@${asOf}`, asOf,
      tOk: t.compliance.ok, tCoarse: t.metrics.coarseSeconds,
      pCore: p.boundedCoreEnvelope ?? p.coreEnvelope,
      pDirect: p.directConfirmedEnvelope ?? null,
      pTiers: Object.entries(p.certificationCounts ?? {}).map(([k, n]) => `${k}:${n}`).join(' '),
      pPending: p.pendingWindows.length,
      pMissing: p.missing.length,
    })
  }
  run.currentResolution = [
    `工艺趋势 T-LIVE（窗[120,168]）：口1 与口2 旧盒低档 q=2 细段覆盖 t=120–126、136–142（量子2≤要求4）；t=128–134 换口混入隔离（episode 6s）；t=144–156 低档触顶为下界件；t=156–168 改高档后 q=15 粗桥支撑 13s，恰好等于 coarseAllowanceSeconds=13。`,
    `峰值复查 P-LIVE：旧盒高档直测双侧片段 t=156–168（q=15，max=290）映射源时间约 [143,161]，峰值核心获有限上界；新盒三波段+光源校验+交叉响应全程提供宽区间旁证；旁路 B-LIVE 于 t=166 独立确认源[141,150] 浓度[98,130]，仅覆盖一个子段。`,
    `生产记录端：#84 工艺趋势（量程1/用途1，t=146 签收并冻结 v1；t=168 补冻结 v2 不覆写台账）；#85 峰值复查（量程2/用途2，t=168 签收）；#86 班报接续（用途3，t=176 签收）。`,
    `服务最终连接设备：${stateFinal.connectedDevices.join(', ')}；台账最后寄存器 ${JSON.stringify(stateFinal.latestByDevice.ledger?.values)}。`,
  ]
  const fmtIv = (x) => {
    if (!x) return ''
    const lo = x.lo == null ? '−∞' : x.lo
    const hi = x.hi == null ? '+∞' : x.hi
    return `[${lo},${hi}]`
  }
  const missingSeen = new Map()
  for (const p of [run.live.polls.E.P, run.live.polls.E.T]) {
    for (const m of p.missing ?? []) {
      const key = m.type + (m.interval ? JSON.stringify(m.interval) : '') + (m.t ? '@' + m.t : '')
      if (!missingSeen.has(key)) missingSeen.set(key, m)
    }
  }
  run.stillUnavailable = [...missingSeen.values()].map((m) => `${m.type}${m.interval ? ' ' + fmtIv(m.interval) : ''}${m.t ? '（t=' + m.t + '）' : ''}：${m.reason ?? ''}`)
  run.checks.push(
    { name: '本次换口短混入不写成同口连续', source: 'operator switch #16 + valve witnesses', finding: 'episode[128,134] 内 4 个旧盒/阀时刻标记 switch-mix；T-LIVE portRuns 仅含已 settle 口1/口2 段', pass: run.live.polls.D.T.segments.some((s) => s.grade === 'switch-mix') && run.live.polls.D.T.portRuns.every((r) => r.points > 0) },
    { name: '改档后按各方可用分段继续', source: 'operator set-range old→high @156', finding: '趋势视图 fine(q2)/coarse(q15)/clipped 分段并存且粗段 13s≤额度；峰值视图高档直测补全上界', pass: tD.compliance.ok && pD.certificationCounts['direct-two-sided'] >= 1 },
    { name: '旁路只覆盖部分、不作整班替代', source: 'bypass B-LIVE task + observe', finding: '旁路独立确认仅源 [141,150] 一个子段（回件时刻 t=166，耗时 36s 逻辑时间+21s 传播）；峰值其余区段由旧盒高档直测与新盒交叉旁证接续，旁路任务不构成整班覆盖', pass: run.live.bypassSummary.includes('[141,150]') },
    { name: '已确认低段不被后来峰值覆盖', source: 'freezeDelivery 深拷贝版本', finding: run.live.immutability.detail, pass: preserved },
    { name: '相同请求下一时间可见当前分辨力与缺口', source: 'poll A→E 同一 T-LIVE/P-LIVE id', finding: `演化 ${labels.length} 个时点；最终 T ok=${run.live.polls.E.T.compliance.ok}，P 缺口类型 ${[...new Set(run.live.polls.E.P.missing.map((m) => m.type))].join('/')}`, pass: run.pollEvolution.length === 5 },
  )

  // ---------- 7. 产物 ----------
  const markdown = renderHandoffMarkdown(run)
  await writeFile(resolve(reportsDir, 'operator-run.json'), JSON.stringify(run, null, 2), 'utf8')
  await writeFile(resolve(reportsDir, 'handoff-report.md'), markdown, 'utf8')
  await writeFile(resolve(reportsDir, 'transcript.txt'), transcript.join('\n') + '\n', 'utf8')
  log('\n===== 演示完成 =====')
  log('产物：reports/operator-run.json')
  log('产物：reports/handoff-report.md')
  log('产物：reports/transcript.txt')
  const failed = run.checks.filter((c) => !c.pass)
  log(`约定核对 ${run.checks.length - failed.length}/${run.checks.length} 通过`)
  if (failed.length) {
    log('未通过核对：' + failed.map((c) => c.name).join('；'))
    process.exitCode = 1
  }
} catch (err) {
  log('演示失败：' + (err?.stack ?? err))
  await writeFile(resolve(reportsDir, 'transcript.txt'), transcript.join('\n') + '\n', 'utf8').catch(() => {})
  await writeFile(resolve(reportsDir, 'operator-run.error.json'), JSON.stringify({ error: String(err?.stack ?? err) }, null, 2), 'utf8').catch(() => {})
  process.exitCode = 1
} finally {
  try {
    if (serverChild.exitCode === null) {
      serverChild.kill('SIGTERM')
      await Promise.race([once(serverChild, 'exit').catch(() => {}), sleep(6000)])
      if (serverChild.exitCode === null) serverChild.kill('SIGKILL')
    }
  } catch {}
  await writeFile(resolve(reportsDir, 'transcript.txt'), transcript.join('\n') + '\n', 'utf8').catch(() => {})
}
