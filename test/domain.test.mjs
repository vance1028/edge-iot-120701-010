import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import { loadDataBundle } from '../src/domain/handoff.mjs'
import { ShiftStore } from '../src/domain/store.mjs'
import { clockToTime, timeToClock } from '../src/domain/time.mjs'
import { subtractIntervals, enrichObs } from '../src/domain/reports.mjs'
import { sourceTimeWindow, deriveOldConcentration, activeLampEpoch } from '../src/domain/calibration.mjs'

const dataDir = resolve(dirname(fileURLToPath(import.meta.url)), '../data')
const bundle = await loadDataBundle(dataDir)
const { site } = bundle

function loadedStore() {
  const store = new ShiftStore(site)
  store.loadBundle(bundle)
  return store
}

test('设备 clock 与班次 reference 的偏移/回绕关系严格成立', () => {
  for (const ev of bundle.events) {
    const cfg = site.devices.find((d) => d.name === ev.device)
    assert.equal(clockToTime(ev.clock, cfg.offset), ev.reference, `${ev.device} t=${ev.reference}`)
    assert.equal(timeToClock(ev.reference, cfg.offset), ev.clock)
  }
  // 旧盒 offset=65524：t=34 对应 clock 回绕到 22
  assert.equal(timeToClock(34, 65524), 22)
  assert.equal(clockToTime(65530, 65524), 6)
})

test('交班包去重、relay 登记与原码块挂载正确', () => {
  const store = loadedStore()
  assert.equal(store.handoffMeta.eventsTotal, 12)
  assert.equal(store.handoffMeta.observations, 11) // ledger/1/1 relay 副本被去重
  assert.equal(store.handoffMeta.relayCopies.length, 1)
  assert.deepEqual(store.handoffMeta.relayCopies[0], { key: 'ledger/1/1', via: 'backhaul', recv: 80 })
  assert.equal(store.rawBlocks.length, 5)
  assert.equal(store.handoffMeta.rawBlocksAttached, 3)
  assert.equal(store.handoffMeta.standaloneBlocks, 2)
  // relay 副本仍挂在规范观测上
  const ledger81 = store.obsList().find((o) => o.device === 'ledger' && o.seq === 1)
  assert.equal(ledger81.relayCopies.length, 1)
  assert.equal(ledger81.relayCopies[0].via, 'backhaul')
})

test('换口 episode 重建：下发14 的 [26,39] 过渡段为 13s 且泵常开', () => {
  const store = loadedStore()
  assert.equal(store.episodes.length, 1)
  const ep = store.episodes[0]
  assert.equal(ep.dispatch, 14)
  assert.equal(ep.target, 2)
  assert.equal(ep.commandAt, 26)
  assert.equal(ep.arrivedAt, 39)
  assert.equal(ep.arrivedAt - ep.commandAt, 13)
  assert.equal(ep.pumpAlwaysOpen, true)
})

test('管路可证传播时间映射到源时间窗（含时钟误差）', () => {
  // 旧盒 t=43 报文口2 -> 新备用路 [8,12]，旧盒钟差 1s
  const w43 = sourceTimeWindow(site, 'old', 2, 43)
  assert.deepEqual([w43.lo, w43.hi], [30, 36])
  assert.equal(w43.pathKey, 'new')
  // 参照盒 t=57 口3 -> side [17,24]，参照钟差 1s
  const w57 = sourceTimeWindow(site, 'reference', 3, 57)
  assert.deepEqual([w57.lo, w57.hi], [32, 41])
  // 旧盒 t=6 口1 -> old [3,7]
  const w6 = sourceTimeWindow(site, 'old', 1, 6)
  assert.deepEqual([w6.lo, w6.hi], [-2, 4])
})

test('档位量子与截顶规则给出正确的可证浓度区间', () => {
  const mkOld = (values, t = 43) => ({ device: 'old', t, rawValues: values })
  const baseline = deriveOldConcentration(mkOld([1, 28, 0, 1, 1], 6), site)
  assert.deepEqual(baseline.interval, { lo: 27, hi: 29 })
  assert.equal(baseline.resolution, 2)
  assert.equal(baseline.lampOk, true) // t=6 生效纪元1，实际版=1

  const clip = deriveOldConcentration(mkOld([1, 94, 1, 2, 1], 43), site)
  assert.equal(clip.clipped, true)
  assert.equal(clip.oneSided, 'lower')
  assert.deepEqual(clip.interval, { lo: 94, hi: null })

  const high = deriveOldConcentration(mkOld([2, 97, 0, 2, 2], 66), site)
  assert.equal(high.gear, 'high')
  assert.equal(high.resolution, 15)
  assert.deepEqual(high.interval, { lo: 89.5, hi: 104.5 })
  assert.equal(high.lampOk, true) // t=66 生效纪元2，实际版=2

  const mismatch = deriveOldConcentration(mkOld([2, 97, 0, 2, 1], 66), site)
  assert.equal(mismatch.lampOk, false)
  assert.ok(mismatch.reasons.includes('lamp-record-mismatch'))

  assert.deepEqual(activeLampEpoch(site, 63).id, 1)
  assert.deepEqual(activeLampEpoch(site, 64).id, 2)
})

test('新盒三波段按光源纪元与气路交叉行派生宽区间并报告交叉冲突', () => {
  const store = loadedStore()
  const newObs = store.obsList().find((o) => o.device === 'new')
  const v = store.viewRequest('peak', 49)
  const frag = v.rawFragments.find((f) => f.uid === newObs.uid)
  assert.equal(frag.certification, 'cross-two-sided')
  assert.equal(frag.lampOk, true)
  assert.ok(frag.interval.lo < 109 && frag.interval.hi > 133) // 交叉展宽包住 B=133
  assert.equal(frag.sourceWindow.pathKey, 'new')
})

test('趋势视图：量子约定满足、13s 换口段被隔离、t34 不进入同口连续', () => {
  const store = loadedStore()
  const v14 = store.pollRequest('trend', 14)
  // 窗口 [14,70] 且 asOf=14：t=6 的基线在请求到达之前，窗口内尚无旧盒段
  assert.equal(v14.segments.length, 0)
  const vFinal = store.viewRequest('trend')
  assert.equal(vFinal.compliance.quantumMet, true)
  assert.equal(vFinal.compliance.coarseMet, true)
  assert.equal(vFinal.metrics.switchEpisodeSeconds, 13)
  const t34 = vFinal.segments.find((s) => s.t === 34)
  assert.equal(t34.grade, 'switch-mix')
  assert.equal(t34.port, null) // 不归属任何一口连续序列
  const t43 = vFinal.segments.find((s) => s.t === 43)
  assert.equal(t43.grade, 'clipped-lower')
  const t66 = vFinal.segments.find((s) => s.t === 66)
  assert.equal(t66.grade, 'coarse')
  // 口2 连续段包含 t43/t66，但 t34 隔离在段外
  const port2 = vFinal.portRuns.find((r) => r.port === 2)
  assert.equal(port2.points, 2)
})

test('峰值视图按时间演化：下界待核、旁路分段确认、预期区间相交', () => {
  const store = loadedStore()
  const at33 = store.viewRequest('peak', 33)
  assert.equal(at33.rawFragments.length, 0)

  const at49 = store.viewRequest('peak', 49)
  assert.equal(at49.rawFragments.length, 3) // old t34/t43 + new t49
  const pending43 = at49.pendingWindows.find((w) => w.interval.lo === 43 && w.interval.hi === 43)
  assert.ok(pending43, 't43 截顶应形成上界待核点窗口')
  assert.ok(at49.expectedCheck.overlaps)

  const at57 = store.viewRequest('peak', 57)
  assert.equal(at57.confirmations.bypassConfirmations.length, 1)
  const bp = at57.confirmations.bypassConfirmations[0]
  assert.deepEqual([bp.sourceWindow.lo, bp.sourceWindow.hi], [32, 41])
  assert.deepEqual(bp.interval, { lo: 64, hi: 85 })

  const final = store.viewRequest('peak', 80)
  assert.ok(final.expectedCheck.overlaps)
  assert.ok(final.missing.some((m) => m.type === 'low-resolution-lost'))
})

test('接续请求 #83 在 t=68 核对 54s 覆盖', () => {
  const store = loadedStore()
  const v = store.viewRequest('next-shift', 68)
  assert.equal(v.minimumCoverage, 54)
  assert.equal(v.earliest, 6)
  assert.equal(v.latest, 66)
  assert.equal(v.evidenceSpan, 60)
  assert.equal(v.met, true)
})

test('未找到确切采样口的来件只交可证区间', () => {
  const store = loadedStore()
  store.ingest({
    uid: 'incoming-1', origin: 'incoming', device: 'incoming', t: 45,
    rawValues: [], port: null, incoming: true,
    claim: { lo: 120, hi: null, resolution: null },
  })
  store.addRequest({ id: 'PX', kind: 'peak', at: 30, window: [30, 60], params: { acceptsLowerBound: true } })
  const v = store.viewRequest('PX', 60)
  const frag = v.rawFragments.find((f) => f.uid === 'incoming-1')
  assert.equal(frag.certification, 'unlocated-interval')
  assert.equal(frag.sourceWindow, null)
  assert.deepEqual(frag.interval, { lo: 120, hi: null })
  assert.ok(v.missing.some((m) => m.type === 'unlocated-port'))
})

test('交付冻结版本是深拷贝，后续观测不回写历史快照', () => {
  const store = loadedStore()
  const frozen = store.freezeDelivery('trend', { number: 81, range: 1, purpose: 1, asOf: 14 })
  const version = store.getRequest('trend').deliveredVersions[0]
  assert.equal(version.version, 1)
  assert.equal(version.view.asOf, 14)
  const before = version.view.segments.length
  // 之后再来一批观测
  store.ingest({ uid: 'late-1', origin: 'live', device: 'old', t: 15, boot: 2, seq: 99, rawValues: [1, 30, 0, 1, 2], port: 1 })
  const again = store.viewRequest('trend', 14)
  assert.equal(again.segments.length, version.view.segments.length) // 同 asOf 不引入新数据
  assert.equal(version.view.segments.length, before)
  assert.notEqual(version.view, frozen.view) // freeze 内部已克隆
})

test('区间减法与合并的基本性质', () => {
  assert.deepEqual(subtractIntervals([{ lo: 0, hi: 10 }], [{ lo: 3, hi: 7 }]), [
    { lo: 0, hi: 3 }, { lo: 7, hi: 10 },
  ])
  assert.deepEqual(subtractIntervals([{ lo: 43, hi: 43 }], [{ lo: 34, hi: 34 }]), [{ lo: 43, hi: 43 }])
})

test('泵实际开位为停时，浓度主张不可证', () => {
  const store = loadedStore()
  store.ingest({ uid: 'valve-pumpoff', origin: 'live', device: 'valve', t: 100, boot: 2, seq: 100, rawValues: [1, 1, 0, 15], port: 1 })
  store.ingest({ uid: 'old-pumpoff', origin: 'live', device: 'old', t: 102, boot: 2, seq: 101, rawValues: [1, 40, 0, 1, 2], port: 1 })
  const e = enrichObs(store, store.obsList().find((o) => o.uid === 'old-pumpoff'))
  assert.equal(e.pumpOpen, false)
  assert.equal(e.interval, null)
  assert.equal(e.certification, 'none')
  assert.ok(e.reasons.includes('pump-closed-unproven'))
})
