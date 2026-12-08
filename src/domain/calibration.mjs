// 合成现场的标定与可证区间规则。
//
// 所有规则只使用 data/site.json 给出的场地参数（管路延迟、量程档、交叉响应
// 矩阵、光源纪元）以及设备报文本身；不引入任何化学量或第三方依赖。
//
// 端口 -> 气路档案的映射（由交班数据的证据闭合）：
//   口 1 主抽气口（旧窑口路线） -> paths.old  可证传播 [3,7] 秒
//   口 2 备用抽气口（窑口维护后启用的新路线） -> paths.new [8,12] 秒
//   口 3 独立旁路盒取样口 -> paths.side [17,24]，且只覆盖 through 之前的一段
// 阀的 目标口/实到口 见证切换过程；参照盒 t=57 的报文采样口正是 3。

import { round1 } from './time.mjs'

export const RANGE_CODE = Object.freeze({ 1: 'low', 2: 'high' })
export const PURPOSE_CODE = Object.freeze({ 1: 'trend', 2: 'peak', 3: 'continuation' })

export const PORT_PATH = Object.freeze({ 1: 'old', 2: 'new', 3: 'side' })

/** 交叉响应矩阵的行按气路选择：口1 -> 第 0 行，口2/口3 -> 第 1 行。 */
export function crossRowForPort(site, port) {
  const matrix = site.crossSensitivity ?? []
  if (port === 1) return matrix[0] ?? [1, 1, 1]
  return matrix[1] ?? matrix[0] ?? [1, 1, 1]
}

/** 某班次时刻生效的光源记录号（lampEpochs: [起始时刻, 记录号]，左闭右开）。 */
export function activeLampEpoch(site, t) {
  const epochs = site.lampEpochs ?? []
  let current = epochs[0] ? { id: epochs[0][1], from: epochs[0][0] } : { id: null, from: 0 }
  for (const [from, id] of epochs) {
    if (t >= from) current = { id, from }
  }
  const next = epochs.find(([from]) => from > t)
  return { id: current.id, from: current.from, until: next ? next[0] : null }
}

/**
 * 读数时刻 t（班次轴）上，来自端口 port 的气体在窑口侧的可证时间区间。
 * 传播延迟取场地表给出的上下界，再叠加观测设备时钟误差 maxErrorSeconds。
 */
export function sourceTimeWindow(site, deviceName, port, t) {
  const pathKey = PORT_PATH[port]
  const path = pathKey ? site.paths?.[pathKey] : null
  const device = (site.devices ?? []).find((d) => d.name === deviceName)
  const clockErr = device?.maxErrorSeconds ?? 0
  if (!path) return null
  const [dLo, dHi] = path.delaySeconds
  return {
    lo: t - dHi - clockErr,
    hi: t - dLo + clockErr,
    pathKey,
    delay: [dLo, dHi],
    clockErr,
  }
}

/** 量程量化单元：报出值按该档 quantum 形成半格不确定度。 */
export function gearCell(value, mode) {
  const half = mode.quantum / 2
  return { lo: round1(value - half), hi: round1(value + half), quantum: mode.quantum }
}

function interval(lo, hi) {
  return { lo: lo === null || lo === undefined ? null : round1(lo), hi: hi === null || hi === undefined ? null : round1(hi) }
}

/**
 * 旧盒（单波段）浓度可证区间。
 * values = [量程码, 单波段值, 截顶, 采样口, 实际版/当前校验版本]
 * 低档位 max=94 quantum=2：低段细；截顶=1 或值触顶时只给下界。
 * 高档位 max=290 quantum=15：峰值可证但低段被粗量化。
 */
export function deriveOldConcentration(obs, site) {
  const [code, value, cut, port, version] = obs.rawValues
  const gear = RANGE_CODE[code] ?? null
  const epoch = activeLampEpoch(site, obs.t)
  const lampOk = version === epoch.id
  const base = { device: 'old', gear, port, lampOk, lampRecord: version, epochId: epoch.id, reasons: [] }
  if (!gear) return { ...base, interval: null, resolution: null, oneSided: null, clipped: false, reasons: ['unknown-range-code'] }
  const mode = site.sensorModes[gear]
  if (cut === 1 || Number(value) >= mode.max) {
    return {
      ...base,
      interval: interval(mode.max, null),
      resolution: mode.quantum,
      oneSided: 'lower',
      clipped: true,
      reasons: ['range-ceiling-clipped'],
    }
  }
  const cell = gearCell(value, mode)
  const lo = Math.max(0, cell.lo)
  const hi = Math.min(mode.max, cell.hi)
  return {
    ...base,
    interval: interval(lo, hi),
    resolution: mode.quantum,
    oneSided: null,
    clipped: false,
    reasons: lampOk ? [] : ['lamp-record-mismatch'],
  }
}

/**
 * 新盒（三波段真实读数 + 光源记录号）浓度可证区间。
 * values = [量程码, 波段A, 波段B, 波段C, 光源记录号, 采样口]
 *
 * 标定约定（与 data/samples.json 互证）：B 为主测量波段，与旧盒单波段原码同尺
 * （交班 t=49 时 B=133，对应 old 通道 block 49 的 12 点均值 133.7）；
 * A/C 为交叉响应波段。当前气路的 crossSensitivity 行给出三波段对交叉气体的
 * 响应系数；我们不反解未知交叉组分，而是把 B 的量化格按该行 B 系数占比展宽为
 * 交叉响应不确定度，并把 A/C 的量化格作为多波段一致性旁证。光源记录号与
 * lampEpochs 不符时再追加一个量化格并标记 lamp-unverified。
 */
export function deriveNewConcentration(obs, site) {
  const [code, a, b, c, lampRec, port] = obs.rawValues
  const gear = RANGE_CODE[code] ?? 'high'
  const mode = site.sensorModes[gear]
  const epoch = activeLampEpoch(site, obs.t)
  const lampOk = lampRec === epoch.id
  const row = crossRowForPort(site, port)
  const kMax = Math.max(...row)
  const crossU = round1(mode.quantum * (row[1] / kMax)) // B 列系数对应的交叉展宽
  const lampU = lampOk ? 0 : mode.quantum
  const half = mode.quantum / 2
  let lo = b - half - crossU - lampU
  let hi = b + half + crossU + lampU

  const bandChecks = [
    { band: 'A', raw: a, cell: gearCell(a, mode), crossCoeff: row[0] },
    { band: 'B', raw: b, cell: gearCell(b, mode), crossCoeff: row[1], primary: true },
    { band: 'C', raw: c, cell: gearCell(c, mode), crossCoeff: row[2] },
  ]
  // 一致性旁证：若 A/C 的量化格与主区间不相交，保守地把包络扩到该格并标记冲突。
  let crossConflict = false
  for (const chk of bandChecks) {
    if (chk.primary) continue
    const cell = chk.cell
    if (cell.hi < lo || cell.lo > hi) {
      crossConflict = true
      lo = Math.min(lo, cell.lo)
      hi = Math.max(hi, cell.hi)
    }
  }
  lo = Math.max(0, lo)
  hi = Math.min(mode.max, hi)
  return {
    device: 'new',
    gear,
    port,
    lampOk,
    lampRecord: lampRec,
    epochId: epoch.id,
    interval: interval(round1(lo), round1(hi)),
    resolution: mode.quantum,
    oneSided: null,
    clipped: false,
    crossRow: row,
    crossAllowance: crossU + lampU,
    crossConflict,
    bandChecks,
    reasons: [
      ...(lampOk ? [] : ['lamp-record-mismatch']),
      ...(crossConflict ? ['cross-response-band-conflict'] : []),
    ],
  }
}

/** 参照盒/旁路盒报文：values = [采样口, 浓度低, 浓度高, 时刻标号, 误差号]。 */
export function deriveReferenceInterval(obs) {
  const [port, lo, hi, tag, errorNo] = obs.rawValues
  return {
    device: obs.device,
    gear: null,
    port,
    lampOk: true,
    interval: interval(lo, hi),
    resolution: null,
    oneSided: null,
    clipped: false,
    tag,
    errorNo,
    independent: port === 3,
    reasons: [],
  }
}

export function deriveConcentration(obs, site) {
  if (obs.device === 'old') return deriveOldConcentration(obs, site)
  if (obs.device === 'new') return deriveNewConcentration(obs, site)
  if (obs.device === 'reference') return deriveReferenceInterval(obs)
  if (obs.incoming && obs.claim) {
    return {
      device: obs.device ?? 'incoming',
      gear: obs.claim.gear ?? null,
      port: obs.port ?? null,
      lampOk: obs.claim.lampOk ?? true,
      interval: interval(obs.claim.lo ?? null, obs.claim.hi ?? null),
      resolution: obs.claim.resolution ?? null,
      oneSided: obs.claim.hi === null || obs.claim.hi === undefined ? 'upper' : null,
      clipped: false,
      unlocated: !obs.port,
      reasons: obs.port ? [] : ['sampling-port-unlocated'],
    }
  }
  return null
}
