// 抽气阀换口过程重建。
//
// 阀报文 values = [目标口, 实到口, 泵状态, 下发号]。
// 一次换口以下发号（或目标口变化）聚成一个 episode：
//   commandAt  ：第一次见到 目标=新口 且 实到仍为旧口（或服务端命令时刻）；
//   arrivedAt  ：第一次见到 实到=目标（现场传感见证，config ok 只代表寄存器写入）；
//   切换段 [commandAt, arrivedAt] 内阀位未 settle，管路中是短混入，
//   这段时间的任何读数都不得写成“连续取自同一口”。
// 泵实际开位（pump===1）是气路成立的前提；泵停时所有浓度主张不可证。

export function buildSwitchEpisodes(valveObs) {
  const sorted = [...valveObs]
    .filter((o) => o.device === 'valve' && Array.isArray(o.rawValues))
    .sort((a, b) => a.t - b.t || a.seq - b.seq)

  const episodes = []
  let current = null // 仅在 target !== actual 的过渡见证期间存在

  const snapshot = (o) => ({
    t: o.t,
    target: o.rawValues[0],
    actual: o.rawValues[1],
    pump: o.rawValues[2],
    dispatch: o.rawValues[3],
    uid: o.uid,
    action: o.action ?? null,
  })

  for (const o of sorted) {
    const s = snapshot(o)
    const settled = s.target === s.actual
    if (!settled && !current) {
      // 第一次见到“目标口≠实到口”：换口过渡开始（命令寄存器已写，现场尚未到位）
      current = {
        id: `switch-${s.dispatch}-to-${s.target}`,
        dispatch: s.dispatch,
        target: s.target,
        fromPort: s.target === 2 ? 1 : 2,
        commandAt: s.t,
        commandWitness: s.uid,
        arrivedAt: null,
        arrivedWitness: null,
        pumpOpen: s.pump === 1,
        pumpAlwaysOpen: s.pump === 1,
        witnesses: [s],
      }
      episodes.push(current)
    } else if (current) {
      current.witnesses.push(s)
      current.pumpAlwaysOpen = current.pumpAlwaysOpen && s.pump === 1
      if (s.pump !== 1) current.pumpOpen = false
      if (settled) {
        // 现场传感见证实到口 = 目标口，过渡结束
        current.arrivedAt = s.t
        current.arrivedWitness = s.uid
        current = null
      }
    }
    // target===actual 且无开放 episode：稳态读数（含初始寄存器），不产生换口段
  }
  return episodes
}

/** 找到时刻 t 落在未 settle 切换段内的 episode（端点保守包含）。 */
export function episodeAtTime(episodes, t) {
  return episodes.find((ep) => ep.commandAt <= t && (ep.arrivedAt ?? Infinity) >= t) ?? null
}

/** 依据阀时间线判断某读数时刻可证的采样口；返回 {port, mixing, episode, reasons}。 */
export function attributePort(obs, episodes) {
  const ep = episodeAtTime(episodes, obs.t)
  if (ep) {
    return {
      assertedPort: obs.port,
      provenPort: null,
      mixing: true,
      episode: ep.id,
      reasons: [`switch-transition:${ep.id}`, `transition-window[${ep.commandAt},${ep.arrivedAt ?? '?'}]`],
    }
  }
  const port = obs.port ?? null
  const reasons = []
  if (port == null) reasons.push('sampling-port-unlocated')
  // 与已闭合 episode 的目标一致性（仅提示，不否决报文自带口字段）
  const settled = episodes.filter((e) => e.arrivedAt != null && obs.t >= e.arrivedAt)
  const last = settled.at(-1)
  if (last && port != null && port !== last.target && obs.t - last.arrivedAt <= 6) {
    reasons.push('port-assertion-lag-after-valve-settled')
  }
  return { assertedPort: port, provenPort: port, mixing: false, episode: null, reasons }
}
