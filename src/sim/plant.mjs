// 合成工艺对象（无化学实物）：确定性烟气曲线 + 抽气阀状态机 + 两代光谱盒报文生成。
//
// 生成侧使用的“真实传播延迟”取场地表区间内的确定值（口1=5s∈[3,7]，
// 口2=10s∈[8,12]，旁路=21s∈[17,24]）；服务的可证引擎只使用区间边界反演，
// 不知道这里的中点选择，因此演示能体现“按可证范围”而非“按真相”交付。

import { makeRng, round1 } from '../domain/time.mjs'
import { activeLampEpoch } from '../domain/calibration.mjs'

export const LIVE_CADENCE = 2
export const SWITCH_TRANSIT_SECONDS = 6
export const GEN_DELAY = { 1: 5, 2: 10, 3: 21 }

export class SimPlant {
  constructor(site, { startAt = 100, cadence = LIVE_CADENCE, seed = 20261208 } = {}) {
    this.site = site
    this.startAt = startAt
    this.now = startAt
    this.cadence = cadence
    this.rng = makeRng(seed)
    this.oldGear = 'low' // 旧盒初始低档（低段连续取数约定）
    this.newGear = 'high' // 新盒初始高档、三波段
    this.episodes = [] // 与 store 同步的命令记录（生成侧真相）
    this.bypass = null
  }

  /** 窑口侧真实烟气浓度曲线：低基线细波动 + 一次窑况变化峰值（峰值约 134）。 */
  curve(t) {
    const baseline = 26 + 2.5 * Math.sin(t / 7) + 1.2 * Math.sin(t / 2.3)
    const peak = 108 * Math.exp(-((t - 146) ** 2) / (2 * 11 ** 2))
    // 换口前后窑况微调（新路线抽到的烟气略不同，响应差异的一部分）
    const pathShift = t >= 134 ? 1.5 * Math.sin((t - 134) / 5) : 0
    return Math.max(0, round1(baseline + peak + pathShift))
  }

  commandSwitch({ at, target = 2, dispatch = 16 }) {
    this.now = Math.max(this.now, at)
    const ep = {
      id: `plant-switch-${dispatch}`,
      dispatch,
      target,
      commandAt: at,
      arrivedAt: at + SWITCH_TRANSIT_SECONDS,
      transit: SWITCH_TRANSIT_SECONDS,
    }
    this.episodes.push(ep)
    return ep
  }

  setOldGear(mode, at) {
    this.oldGear = mode
    this.now = Math.max(this.now, at)
  }

  /** 阀在时刻 t 的真实状态（生成侧）。 */
  valveStateAt(t) {
    for (const ep of [...this.episodes].reverse()) {
      if (t >= ep.commandAt) {
        if (t < ep.arrivedAt) {
          return { target: ep.target, actual: ep.fromPort ?? (ep.target === 2 ? 1 : 2), pump: 1, dispatch: ep.dispatch, phase: 'transition' }
        }
        return { target: ep.target, actual: ep.target, pump: 1, dispatch: ep.dispatch, phase: 'settled' }
      }
    }
    return { target: 1, actual: 1, pump: 1, dispatch: 15, phase: 'steady-primary' }
  }

  /** 到达分析仪表的气体浓度（含切换短混入的线性交叉）。 */
  gasAtInstrument(t, devicePort) {
    const vs = this.valveStateAt(t)
    if (vs.phase === 'transition') {
      const ep = this.episodes.find((e) => t >= e.commandAt && t < e.arrivedAt)
      const w = Math.min(1, Math.max(0, (t - ep.commandAt) / ep.transit))
      const cOld = this.curve(t - GEN_DELAY[1])
      const cNew = this.curve(t - GEN_DELAY[2])
      return round1((1 - w) * cOld + w * cNew + (this.rng() - 0.5) * 0.6)
    }
    const port = vs.actual
    return round1(this.curve(t - GEN_DELAY[port]) + (this.rng() - 0.5) * 0.6)
  }

  lampIdAt(t) {
    return activeLampEpoch(this.site, t).id
  }

  /** 旧盒报文 values（width=5）。 */
  oldPayload(t) {
    const vs = this.valveStateAt(t)
    const c = this.gasAtInstrument(t)
    const mode = this.site.sensorModes[this.oldGear]
    const code = this.oldGear === 'low' ? 1 : 2
    let value
    let cut = 0
    if (this.oldGear === 'low' && c > mode.max) {
      value = mode.max
      cut = 1
    } else {
      value = Math.round(clampNum(c, 0, mode.max))
    }
    return [code, value, cut, vs.actual, this.lampIdAt(t)]
  }

  /** 旧盒配套的独立小块原码（12 点，围绕当前气体；截顶时原码仍可见峰）。 */
  oldBlock(t, center) {
    const c = center ?? this.gasAtInstrument(t)
    return Array.from({ length: 12 }, (_, i) => {
      const micro = 2.6 * Math.sin(i / 1.7 + t / 3) + (i - 5.5) * 0.22
      return Math.round(clampNum(c + micro + (this.rng() - 0.5) * 0.8, 0, 999))
    })
  }

  /** 新盒三波段报文 values（width=6），含路径交叉响应与光源记录号。 */
  newPayload(t) {
    const vs = this.valveStateAt(t)
    const c = this.gasAtInstrument(t)
    const port = vs.actual
    const row = this.site.crossSensitivity[port === 1 ? 0 : 1]
    const x = 1.4 + 0.03 * c // 交叉组分的确定性水平
    const noise = () => Math.round((this.rng() - 0.5) * 2)
    const a = Math.round(12 + 0.8 * c + row[0] * x * 0.5 + noise())
    const b = Math.round(0 + 1.0 * c + row[1] * x * 0.12 + noise())
    const cc = Math.round(20 + 0.9 * c + row[2] * x * 0.1 + noise())
    const code = this.newGear === 'low' ? 1 : 2
    return [code, a, b, cc, this.lampIdAt(t), port]
  }

  /** 阀报文 values（width=4）。 */
  valvePayload(t) {
    const vs = this.valveStateAt(t)
    return [vs.target, vs.actual, vs.pump, vs.dispatch]
  }

  /** 旁路/参照回件：独立旁路盒在更晚时刻报告的一段浓度区间。 */
  bypassPayload({ lo, hi, tag = 21, errorNo = 2 }) {
    return [3, Math.round(lo), Math.round(hi), tag, errorNo]
  }
}

function clampNum(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v))
}
