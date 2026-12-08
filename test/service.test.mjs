import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import { startFleet } from '../src/devices/client.mjs'
import { KilnService } from '../src/service.mjs'
import { startHttp } from '../src/http.mjs'
import { loadSiteConfig } from '../src/domain/handoff.mjs'

const dataDir = resolve(dirname(fileURLToPath(import.meta.url)), '../data')

async function startStack({ withBench = true } = {}) {
  const site = await loadSiteConfig(dataDir)
  const fleet = withBench ? await startFleet({ dataDir }) : null
  const service = new KilnService({ site, fleet, dataDir })
  await service.loadHandoff(dataDir)
  const server = await startHttp(service, { port: 0, host: '127.0.0.1' })
  const port = server.address().port
  const base = `http://127.0.0.1:${port}`
  const api = async (method, path, body) => {
    const res = await fetch(base + path, {
      method,
      headers: body ? { 'content-type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20000),
    })
    const json = await res.json().catch(() => ({}))
    return { status: res.status, json }
  }
  return {
    service, fleet, server, base, api,
    async stop() {
      server.closeAllConnections?.()
      await new Promise((r) => server.close(r))
      await fleet?.stop()
    },
  }
}

test('HTTP 端到端：真实台架上完成换口、改档、旁路、交付与请求演化', { timeout: 90000 }, async () => {
  const stack = await startStack()
  try {
    const { api, fleet } = stack

    const health = await api('GET', '/health')
    assert.equal(health.status, 200)
    assert.deepEqual(health.json.devices.sort(), ['ledger', 'new', 'old', 'reference', 'valve'])

    const homeRes = await fetch(stack.base + '/')
    assert.equal(homeRes.status, 200)
    assert.match(await homeRes.text(), /陶瓷窑监测/)

    // 交班资料随服务启动已装载
    const reqs = await api('GET', '/api/requests')
    assert.equal(reqs.json.requests.length, 4) // trend/peak/select-range? 实际 orders 4 条
    assert.ok(reqs.json.requests.some((r) => r.id === 'next-shift'))

    // 新现场跟踪段与两个同时间窗请求
    const started = await api('POST', '/api/session/start', { startAt: 100 })
    assert.equal(started.status, 201)
    await api('POST', '/api/requests', { id: 'T-LIVE', kind: 'trend', at: 104, number: 84, window: [120, 168,], params: { needsLowQuantum: 4, coarseAllowanceSeconds: 13 } })
    await api('POST', '/api/requests', { id: 'P-LIVE', kind: 'peak', at: 120, number: 85, window: [120, 168], params: { expectedRange: [80, 140], acceptsLowerBound: true } })

    await api('POST', '/api/sim/advance', { to: 126 })
    const aT = (await api('POST', '/api/requests/T-LIVE/poll', { asOf: 126 })).json
    const aP = (await api('POST', '/api/requests/P-LIVE/poll', { asOf: 126 })).json
    assert.equal(aT.metrics.lowChannelQuantum, 2)
    assert.equal(aP.rawFragments.length >= 8, true)

    // 换口 + 旁路派发 + 无口来件
    const sw = await api('POST', '/api/operator/switch', { at: 128, target: 2, dispatch: 16 })
    assert.equal(sw.status, 201)
    assert.deepEqual(sw.json.command.values, [2, 1, 1, 16])
    await api('POST', '/api/bypass/dispatch', { id: 'B-T', at: 130, coverSource: [141, 150] })
    const ing = await api('POST', '/api/ingest', { t: 145, source: 'note', values: [], claim: { lo: 100, hi: null } })
    assert.equal(ing.status, 201)
    assert.equal(ing.json.obs.port, null)

    await api('POST', '/api/sim/advance', { to: 146 })
    const bP = (await api('POST', '/api/requests/P-LIVE/poll', { asOf: 146 })).json
    assert.ok(bP.certificationCounts['lower-only'] >= 1, '低档截顶应形成下界件')
    assert.ok(bP.missing.some((m) => m.type === 'upper-bound-pending-obs-axis'))
    assert.ok(bP.missing.some((m) => m.type === 'bypass-coverage-gap'))
    assert.ok(bP.missing.some((m) => m.type === 'unlocated-port'))

    // 改档前先冻结工艺低段 v1 并写台账 #84
    const dT1 = await api('POST', '/api/requests/T-LIVE/deliver', { number: 84, range: 1, purpose: 1, signed: true, asOf: 146 })
    assert.equal(dT1.status, 201)
    assert.equal(dT1.json.version, 1)
    assert.equal(dT1.json.delivery.ledgerResponse.status, 'ok')
    assert.equal(dT1.json.delivery.ledgerResponse.sequence, 1)

    // 峰值到达拍低档截顶，随即改高档
    await api('POST', '/api/sim/advance', { to: 156 })
    const rg = await api('POST', '/api/operator/set-range', { at: 156, mode: 'high' })
    assert.equal(rg.status, 201)
    assert.equal(rg.json.rangeCode, 2)
    assert.equal(rg.json.values[0], 2)
    assert.ok(rg.json.values[1] > 94, '高档首拍应读到峰值量级')

    // 旁路回件（真实写入 reference 台架的 sample 通道）
    await api('POST', '/api/sim/advance', { to: 166 })
    const bp = await api('POST', '/api/bypass/observe', { id: 'B-T', at: 166, lo: 98, hi: 130, tag: 21, errorNo: 2 })
    assert.equal(bp.status, 201)
    const cP = (await api('POST', '/api/requests/P-LIVE/poll', { asOf: 166 })).json
    assert.equal(cP.confirmations.bypassConfirmations.length, 1)
    assert.deepEqual(
      [cP.confirmations.bypassConfirmations[0].sourceWindow.lo, cP.confirmations.bypassConfirmations[0].sourceWindow.hi],
      [141, 150],
    )

    // 窗口关闭：趋势合规且粗段恰为 13s；峰值有直接双侧确认但仍有待核窗口
    await api('POST', '/api/sim/advance', { to: 168 })
    const dT = (await api('POST', '/api/requests/T-LIVE/poll', { asOf: 168 })).json
    const dP = (await api('POST', '/api/requests/P-LIVE/poll', { asOf: 168 })).json
    assert.equal(dT.compliance.ok, true)
    assert.equal(dT.metrics.quantumAssuredWindow, 2)
    assert.ok(Math.abs(dT.metrics.coarseSeconds - 13) < 1e-6, `粗档应 13s，实际 ${dT.metrics.coarseSeconds}`)
    assert.equal(dT.metrics.coverageRatio, 1)
    assert.ok(dP.directConfirmedEnvelope?.hi >= 140, '高档直测应给出峰值上界')
    assert.ok(dP.pendingWindows.length >= 1, '上升沿仍应有上界待核区段')

    // 峰值交付台账 #85；趋势补冻结 v2 但不重复写台账
    const dP1 = await api('POST', '/api/requests/P-LIVE/deliver', { number: 85, range: 2, purpose: 2, signed: true, asOf: 168 })
    assert.equal(dP1.json.delivery.ledgerResponse.sequence, 2)
    const dT2 = await api('POST', '/api/requests/T-LIVE/deliver', { number: 84, range: 1, purpose: 1, signed: true, asOf: 168, writeLedger: false })
    assert.equal(dT2.json.version, 2)

    // 下一时间重复同一请求
    await api('POST', '/api/sim/advance', { to: 176 })
    const eT = (await api('POST', '/api/requests/T-LIVE/poll', { asOf: 176 })).json
    const eP = (await api('POST', '/api/requests/P-LIVE/poll', { asOf: 176 })).json
    assert.equal(eT.compliance.ok, true)
    assert.ok(eP.missing.some((m) => m.type === 'unlocated-port'))
    assert.ok(eP.missing.some((m) => m.type === 'low-resolution-lost'))

    // 冻结版本不可覆盖：v1 的 fine uid 全部仍在当前视图
    const dels = await api('GET', '/api/requests/T-LIVE/deliveries')
    const versions = dels.json.deliveredVersions
    assert.equal(versions.length, 2)
    const v1 = versions.find((v) => v.version === 1)
    assert.equal(v1.view.asOf, 146)
    const v1Fine = v1.view.segments.filter((s) => s.grade === 'fine').map((s) => s.uid)
    assert.ok(v1Fine.length >= 5)
    const currentUids = new Set(eT.segments.map((s) => s.uid))
    assert.ok(v1Fine.every((u) => currentUids.has(u)))

    // 真实台架寄存器最终状态
    const ledgerRead = await fleet.clients.get('ledger').read()
    assert.deepEqual(ledgerRead.values, [85, 2, 2, 1])
    const refRead = await fleet.clients.get('reference').read()
    assert.deepEqual(refRead.values, [3, 98, 130, 21, 2])
    const valveRead = await fleet.clients.get('valve').read()
    assert.deepEqual(valveRead.values, [2, 2, 1, 16])
    const oldRead = await fleet.clients.get('old').read()
    assert.equal(oldRead.values[0], 2) // 高档
    assert.equal(oldRead.values[3], 2) // 口2
  } finally {
    await stack.stop()
  }
})

test('无台架的交班只读模式仍可看班报，设备动作返回 503', { timeout: 30000 }, async () => {
  const stack = await startStack({ withBench: false })
  try {
    const listed = await stack.api('GET', '/api/requests')
    assert.equal(listed.status, 200)
    assert.equal(listed.json.requests.length, 4)
    const peak = await stack.api('GET', '/api/requests/peak?asOf=57')
    assert.equal(peak.status, 200)
    assert.equal(peak.json.confirmations.bypassConfirmations.length, 1)

    const start = await stack.api('POST', '/api/session/start', { startAt: 100 })
    assert.equal(start.status, 503)
    assert.match(start.json.code ?? '', /device-offline/)
  } finally {
    await stack.stop()
  }
})
