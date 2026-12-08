// 把操作员实办的运行记录渲染成中文班报交接包（reports/handoff-report.md）。
// 数据全部来自服务视图，渲染层不做任何领域推断。

const iv = (x) => {
  if (x == null) return '–'
  if (Array.isArray(x)) return `[${x[0] ?? '−∞'}, ${x[1] ?? '+∞'}]`
  const lo = x.lo == null ? '−∞' : x.lo
  const hi = x.hi == null ? '+∞' : x.hi
  return `[${lo}, ${hi}]`
}
const fmtPorts = (p) => p && typeof p === 'object' ? Object.entries(p).map(([k, v]) => `${k}:${v}`).join('，') : '–'
const portCell = (f) => {
  if (f.port != null) return String(f.port)
  if (f.assertedPort != null) return `${f.assertedPort}*`
  return '?'
}
const srcIv = (w) => w ? `源[${Math.round(w.lo)}, ${Math.round(w.hi)}]（${w.pathKey} ${w.delay[0]}-${w.delay[1]}s）` : '无源时间'
const esc = (s) => String(s ?? '–').replace(/\|/g, '\\|').replace(/\n/g, ' ')

function table(headers, rows) {
  const head = `| ${headers.join(' | ')} |\n| ${headers.map(() => '---').join(' | ')} |\n`
  const body = rows.map((r) => `| ${r.map((c) => esc(c)).join(' | ')} |`).join('\n')
  return head + body + '\n'
}

function trendBlock(v, title) {
  if (!v) return `### ${title}\n\n（无视图）\n`
  const m = v.metrics ?? {}
  const c = v.compliance ?? {}
  const rows = [
    ['窗口 / asOf', `[${v.window?.[0]}, ${v.window?.[1]}] / ${v.asOf}`],
    ['覆盖模型', v.coverageModel ?? '–'],
    ['低通道量子 / 要求', `${m.lowChannelQuantum ?? '–'} / ${v.requirement?.needsLowQuantum ?? '–'}（${m.quantumMet ? '满足' : '不满足'}）`],
    ['窗口内 fine 量子', m.quantumAssuredWindow ?? '无（隔离或截顶）'],
    ['细段支撑 / 粗档时长 / 额度', `${m.fineSeconds ?? 0}s / ${m.coarseSeconds ?? 0}s / ${v.requirement?.coarseAllowanceSeconds ?? '–'}s（${m.coarseMet ? '合规' : '超额度'}）`],
    ['换口过渡段', `${m.switchEpisodeSeconds ?? 0}s；混入支撑 ${m.switchMixSeconds ?? 0}s`],
    ['截顶点', m.clippedPoints ?? 0],
    ['覆盖率', `${Math.round((m.coverageRatio ?? 0) * 100)}%（${m.coverageSeconds ?? 0}/${m.windowSeconds ?? 0}s）`],
    ['综合合规', c.ok ? '✔ 通过' : '✘ 有未决项'],
  ]
  let out = `### ${title}\n\n` + table(['指标', '值'], rows) + '\n'
  if (c.notes?.length) out += c.notes.map((n) => `- ${n}`).join('\n') + '\n\n'
  const prof = (v.resolutionProfile ?? []).map((s) => `${s.t}:${s.grade}${s.quantum ? '/q' + s.quantum : ''}${s.mixing ? '(混)' : ''}`)
  if (prof.length) out += `分辨力分段：${prof.join('  ')}\n\n`
  if (v.portRuns?.length) {
    out += '同口连续段：\n' + v.portRuns.map((r) => `- 口${r.port}：t=${r.firstT}→${r.lastT}，${r.points} 点，量子 ${r.quantum.join('/') || '–'}，断口 ${r.gaps.length}`).join('\n') + '\n\n'
  }
  if (v.missing?.length) {
    const clips = v.missing.filter((x) => x.type === 'low-ceiling-lower-only')
    const others = v.missing.filter((x) => x.type !== 'low-ceiling-lower-only')
    out += `待办/不可得：\n`
    if (clips.length) out += `- low-ceiling-lower-only [94, +∞]：${clips.length} 个低档截顶时刻（${clips.map((x) => 't=' + x.t).join('、')}）只有下界；移交峰值复查切面\n`
    out += others.map((x) => `- ${x.type}${x.interval ? ' ' + iv(x.interval) : ''}：${x.reason ?? ''}`).join('\n') + '\n\n'
  }
  return out
}

function peakBlock(v, title) {
  if (!v) return `### ${title}\n\n（无视图）\n`
  const ec = v.expectedCheck
  let out = `### ${title}\n\n`
  out += table(['项', '值'], [
    ['窗口 / asOf', `[${v.window?.[0]}, ${v.window?.[1]}] / ${v.asOf}`],
    ['窗口包络（全片段）', iv(v.windowEnvelope)],
    ['峰值核心包络（含截顶下界件）', iv(v.coreEnvelope)],
    ['核心双侧可证包络（含新盒交叉）', iv(v.boundedCoreEnvelope)],
    ['直接/旁路确认包络（旧盒直测+旁路）', iv(v.directConfirmedEnvelope)],
    ['业务预期区间', ec ? `${iv(ec.expectedRange)}；逐片段相交=${ec.overlaps ? '是' : '否'}` : '–'],
    ['接收策略', v.deliveryEligibility ?? '–'],
    ['认证分级计数', Object.entries(v.certificationCounts ?? {}).map(([k, n]) => `${k}=${n}`).join('，') || '–'],
    ['上界待核窗口', (v.pendingWindows ?? []).map((w) => iv(w.interval)).join('，') || '无'],
    ['缺口/限制数', v.missing?.length ?? 0],
  ]) + '\n'
  const fragRows = (v.rawFragments ?? []).map((f) => [
    f.t, f.device + (f.boot != null ? ` b${f.boot}/s${f.seq}` : ''),
    portCell(f), f.certification, iv(f.interval),
    f.sourceWindow ? `[${Math.round(f.sourceWindow.lo)},${Math.round(f.sourceWindow.hi)}]` : '–',
    (f.mixing ? '切换混入;' : '') + (f.clipped ? '截顶;' : '') + (f.lampOk === false ? '光源不符;' : '') + (f.crossConflict ? '交叉冲突;' : ''),
  ])
  if (fragRows.length) {
    out += '<details><summary>带实际来源的原始观测（' + fragRows.length + ' 条；口列 * 表示报文口但处于切换隔离段），点击展开</summary>\n\n'
    out += table(['t', '来源', '口', '认证级', '浓度可证区间', '源时间窗', '标记'], fragRows)
    out += '</details>\n\n'
  }
  const bp = v.confirmations?.bypassConfirmations ?? []
  if (bp.length) {
    out += '旁路独立确认（不同时间）：\n' + bp.map((b) => `- 回件时刻 t=${b.reportT}，${srcIv(b.sourceWindow)}，浓度 ${iv(b.interval)}（时刻标号 ${b.tag}，误差号 ${b.errorNo}）`).join('\n') + '\n\n'
  }
  if (v.missing?.length) out += `尚未取得/受限：\n${v.missing.map((m) => `- **${m.type}**${m.interval ? ' ' + iv(m.interval) : ''}：${m.reason ?? ''}`).join('\n')}\n\n`
  return out
}

export function renderHandoffMarkdown(run) {
  const h = run.handoff?.meta ?? {}
  const old = run.oldShift ?? {}
  const live = run.live ?? {}
  const polls = live.polls ?? {}
  const lines = []
  lines.push('# 陶瓷窑监测 · 换口 / 改档 / 班报接续交接包')
  lines.push('')
  lines.push(`- 生成时间：${run.generatedAt}`)
  lines.push(`- 服务：Node.js 本地服务（无第三方依赖），HTTP 端口 ${run.server?.port ?? '–'}；台架端口 ${fmtPorts(run.server?.fleetPorts)}`)
  lines.push('- 现场性质：仅模拟光谱与无化学实物台架（bench/probe.mjs 五类设备进程）')
  lines.push('- 时间轴：t 为班次参考秒；设备 clock 满足 `clock ≡ t + offset (mod 65536)`；浓度区间与源时间窗均为“可证范围”，不是隐藏真值。')
  lines.push('')

  lines.push('## 一、上一班交班资料装载与去重')
  lines.push('')
  lines.push(table(['项', '值'], [
    ['交班事件', `${h.eventsTotal ?? 0} 条`],
    ['去重后观测', `${h.observations ?? 0} 条（按 设备/boot/sequence）`],
    ['备用链路 relay 副本', (h.relayCopies ?? []).map((r) => `${r.key} 经 ${r.via}，received=${r.recv}`).join('；') || '无'],
    ['独立原码块', `${h.rawBlocks ?? 0} 块；挂载 ${h.rawBlocksAttached ?? 0}，独立保留 ${h.standaloneBlocks ?? 0}`],
    ['业务请求', (h.orders ?? []).join('、')],
  ]))
  lines.push('关键时间线（班次轴）：')
  lines.push('')
  lines.push(table(['t', '设备', '报文要点'], (run.oldShift?.timeline ?? []).map((e) => [e.t, e.device, e.summary])))
  lines.push('')
  lines.push('换口重建：' + (run.oldShift?.episodeSummary ?? '–'))
  lines.push('')

  lines.push('## 二、旧班报在不同时刻“当时看到的状态”（快照保留）')
  lines.push('')
  lines.push('### 日常工艺请求 #81（trend，needsLowQuantum=4，through=70，coarseAllowanceSeconds=13）')
  lines.push('')
  lines.push(trendBlock(old.trendAt14, 't=14 请求刚到达时的快照'))
  lines.push(trendBlock(old.trendFinal, '班次资料全量装配后的趋势视图'))
  lines.push('### 事故复查请求 #82（peak，expectedRange=[81,146]，until=63，acceptsLowerBound=true）')
  lines.push('')
  for (const key of ['peakAt33', 'peakAt49', 'peakAt57', 'peakAt63', 'peakFinal']) {
    const label = { peakAt33: 't=33 请求到达', peakAt49: 't=49 新盒三波段入栈', peakAt57: 't=57 参照/旁路口3 回件', peakAt63: 't=63 峰值窗口关闭', peakFinal: '全量（含 t=66 高档与 relay 到达）' }[key]
    lines.push(peakBlock(old[key], label))
  }
  lines.push('### 班报接续请求 #83（next-shift，minimumCoverage=54，at=68）')
  const nx = old.nextShiftAt68
  lines.push(table(['项', '值'], [
    ['证据跨度', `${nx?.evidenceSpan ?? '–'}s（t=${nx?.earliest}→${nx?.latest}）`],
    ['最低覆盖要求', `${nx?.minimumCoverage ?? '–'}s`],
    ['结论', nx?.met ? '满足接续' : '不足'],
    ['设备分布', JSON.stringify(nx?.byDevice ?? {})],
  ]))
  lines.push('')

  lines.push('## 三、本次操作员实办：新管路延迟 + 烟气曲线的一次换口与改档')
  lines.push('')
  lines.push('生成侧确定性曲线：基线约 26–34，峰值高斯中心 t=146、真值峰值约 134（超过旧盒低档上限 94）。')
  lines.push('管路生成延迟取可证区间内值：口1 旧路 5s∈[3,7]，口2 新备用路 10s∈[8,12]，旁路 21s∈[17,24]；服务只按区间反演。')
  lines.push('')
  lines.push(table(['逻辑时刻', '办理动作', '结果/见证'], [...(live.actions ?? [])].sort((a, b) => a.t - b.t).map((a) => [a.t, a.type, a.detail])))
  lines.push('')
  lines.push('换口结果：' + (live.switchSummary ?? '–'))
  lines.push('')
  lines.push('改档结果：' + (live.rangeSummary ?? '–'))
  lines.push('')
  if (live.unlocated) {
    lines.push('未找到确切采样口的来件：`' + live.unlocated.uid + '`（t=' + live.unlocated.t + '）仅交可证浓度区间 ' + iv(live.unlocated.claim) + '，不归属任何气路时间。')
    lines.push('')
  }
  lines.push('旁路办理：' + (live.bypassSummary ?? '–'))
  lines.push('')

  lines.push('## 四、可信片段交付不同使用方（同一时间窗 [120,168]）')
  lines.push('')
  lines.push(trendBlock(polls.D?.T ?? live.views?.Tfinal, '工艺岗 T-LIVE：窗口关闭时的日常趋势（asOf=168）'))
  lines.push(peakBlock(polls.D?.P ?? live.views?.Pfinal, '峰值复查岗 P-LIVE：整个峰值区间原始来源观测（asOf=168）'))
  lines.push('### 生产记录端签收与版本冻结')
  lines.push('')
  lines.push(table(['交付号', '请求', '量程', '用途', '签收', '版本', '逻辑时刻'], (live.deliveries ?? []).map((d) => [d.number, d.requestId, d.range, { 1: '日常工艺', 2: '事故复查', 3: '班报接续' }[d.purpose] ?? d.purpose, d.status === 1 ? '已签收' : '待签', d.version, d.at])))
  lines.push('')
  if (live.immutability) {
    lines.push('**已确认低段用量不被后来峰值覆盖的核对**：' + live.immutability.detail)
    lines.push('')
  }

  lines.push('## 五、相同接收请求在下一时间看到的分辨力与不可得部分')
  lines.push('')
  lines.push(table(['轮询', 'asOf', 'T 趋势合规', 'T 粗档秒数', 'P 双侧核心包络', 'P 直接/旁路确认', 'P 认证分级', 'P 上界待核', 'P 缺口数'],
    (run.pollEvolution ?? []).map((r) => [r.label, r.asOf, r.tOk ? '✔' : '✘', r.tCoarse + 's', iv(r.pCore), iv(r.pDirect), r.pTiers, r.pPending, r.pMissing])))
  lines.push('')
  lines.push('当前确有的分辨力（最终）：')
  for (const item of run.currentResolution ?? []) lines.push(`- ${item}`)
  lines.push('')
  lines.push('还不能取得的部分（最终视图去重）：')
  for (const item of run.stillUnavailable ?? []) lines.push(`- ${item}`)
  lines.push('')

  lines.push('## 六、约定核对（订单参数 -> 系统判定）')
  lines.push('')
  lines.push(table(['约定/参数', '来源', '系统判定', '结论'], (run.checks ?? []).map((c) => [c.name, c.source, c.finding, c.pass ? '✔ 成立' : '✘ 不成立'])))
  lines.push('')
  lines.push('## 七、复现')
  lines.push('')
  lines.push('```bash')
  lines.push('npm test                 # 台架协议测试 + 领域/服务端到端测试')
  lines.push('npm run server           # 启动本地服务并自动拉起五类台架（127.0.0.1:7880，含看板 /）')
  lines.push('npm run demo             # 重跑本次操作员实办，刷新 reports/operator-run.json 与本报告')
  lines.push('```')
  lines.push('')
  return lines.join('\n')
}
