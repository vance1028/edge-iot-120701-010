// 班次时间轴工具。
//
// 三套时间坐标（见《接线》与 data/site.json）：
//   t    交班资料里的班次参考时间（reference / orders.at），业务时间轴；
//   recv 网关到达秒数（received）；
//   c    设备本机秒（clock），独立计数、可在 65535 回绕。
// 场地表给出每台设备的 offset 与 maxErrorSeconds，交班资料中严格满足
//   c ≡ t + offset (mod 65536)。
// 现场运行时我们按同一约定写入 clock，再用本模块把读回的 clock 对回班次时间。

export const CLOCK_MOD = 65536

export function mod(n, m = CLOCK_MOD) {
  return ((Number(n) % m) + m) % m
}

/** 设备本机 clock -> 班次参考时间（模 65536）。 */
export function clockToTime(clock, offset) {
  return mod(clock - offset)
}

/** 班次参考时间 -> 写入设备的本机 clock（模 65536）。 */
export function timeToClock(t, offset) {
  return mod(t + offset)
}

/**
 * 把模周期映射回以 prev 为中心的单调时间，处理回绕。
 * 交班数据的 reference 都落在小整数区间，通常不需要；现场长时运行时使用。
 */
export function unwrapNear(mapped, prev, mod = CLOCK_MOD) {
  let t = mapped
  const half = mod / 2
  while (t < prev - half) t += mod
  while (t > prev + half) t -= mod
  return t
}

export const round1 = (v) => Math.round(v * 10) / 10
export const round2 = (v) => Math.round(v * 100) / 100

export function clamp(v, lo, hi) {
  if (lo !== null && lo !== undefined && v < lo) return lo
  if (hi !== null && hi !== undefined && v > hi) return hi
  return v
}

/** 区间是否相交（端点相接也算，切换边界需要保守地纳入）。 */
export function intervalsOverlap(aLo, aHi, bLo, bHi) {
  return Math.max(aLo, bLo) <= Math.min(aHi, bHi)
}

export function mergeIntervals(intervals) {
  const valid = intervals
    .filter((iv) => iv && Number.isFinite(iv.lo) && Number.isFinite(iv.hi))
    .map((iv) => ({ lo: Math.min(iv.lo, iv.hi), hi: Math.max(iv.lo, iv.hi) }))
    .sort((a, b) => a.lo - b.lo)
  const out = []
  for (const iv of valid) {
    const last = out[out.length - 1]
    if (last && iv.lo <= last.hi) last.hi = Math.max(last.hi, iv.hi)
    else out.push({ ...iv })
  }
  return out
}

export function unionLength(intervals) {
  return mergeIntervals(intervals).reduce((sum, iv) => sum + (iv.hi - iv.lo), 0)
}

/** 把时间点按采样节拍展开成支撑区间（半拍）。 */
export function supportAround(t, halfStep) {
  return { lo: t - halfStep, hi: t + halfStep }
}

/** 确定性伪随机（LCG），保证演示与测试可复现。 */
export function makeRng(seed = 20261208) {
  let s = seed >>> 0
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0
    return s / 4294967296
  }
}
