#!/usr/bin/env node
// 窑监测本地服务入口。
//
// 用法：
//   node bin/kiln-service.mjs                         # 只读交班模式（不连设备），端口 7880
//   node bin/kiln-service.mjs --with-bench --port 7880
//   node bin/kiln-service.mjs --bench-ports '{"old":7660,"new":7661,...}'
//
// 启动成功后向 stdout 打印一行 JSON（与 bench/probe.mjs 的启动行风格一致），
// 演示脚本据此发现实际端口；日志走 stderr。

import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { KilnService } from '../src/service.mjs'
import { startHttp } from '../src/http.mjs'
import { startFleet, connectFleet, REPO_ROOT } from '../src/devices/client.mjs'
import { loadSiteConfig } from '../src/domain/handoff.mjs'

const { values } = parseArgs({
  options: {
    port: { type: 'string', default: process.env.KILN_PORT ?? '7880' },
    host: { type: 'string', default: '127.0.0.1' },
    'data-dir': { type: 'string' },
    'with-bench': { type: 'boolean', default: false },
    'bench-ports': { type: 'string' },
    help: { type: 'boolean', default: false },
  },
})

if (values.help) {
  process.stdout.write(`窑监测本地服务
  --port <n>            HTTP 端口（默认 7880；0 = 动态端口）
  --host <ip>           默认 127.0.0.1
  --data-dir <dir>      场地/交班数据目录（默认 <repo>/data）
  --with-bench          自动启动五个 bench/probe 台架进程
  --bench-ports <json>  连接外部已启动台架的端口表
`)
  process.exit(0)
}

const dataDir = resolve(values['data-dir'] ?? resolve(REPO_ROOT, 'data'))
const site = await loadSiteConfig(dataDir)

let fleet = null
if (values['with-bench']) {
  process.stderr.write('[kiln-service] 启动合成台架进程…\n')
  fleet = await startFleet({ dataDir })
  process.stderr.write(`[kiln-service] 台架就绪: ${JSON.stringify(fleet.ports)}\n`)
} else if (values['bench-ports']) {
  fleet = connectFleet(site, JSON.parse(values['bench-ports']))
  process.stderr.write(`[kiln-service] 连接外部台架: ${JSON.stringify(fleet.ports)}\n`)
} else {
  process.stderr.write('[kiln-service] 未连接台架（交班只读模式；设备动作接口返回 503）\n')
}

const service = new KilnService({ site, fleet, dataDir })
const handoffMeta = await service.loadHandoff(dataDir)
process.stderr.write(`[kiln-service] 交班资料已装载: ${JSON.stringify(handoffMeta)}\n`)

const server = await startHttp(service, { port: Number(values.port), host: values.host })
const address = server.address()
process.stdout.write(JSON.stringify({
  event: 'kiln-service-ready',
  name: 'kiln-service',
  host: values.host,
  port: address.port,
  withBench: Boolean(values['with-bench']),
  devices: fleet?.ports ?? null,
  dataDir,
}) + '\n')

let shuttingDown = false
async function shutdown(signal) {
  if (shuttingDown) return
  shuttingDown = true
  process.stderr.write(`[kiln-service] 收到 ${signal}，关闭…\n`)
  server.close()
  await service.shutdown().catch(() => {})
  process.exit(0)
}
process.on('SIGINT', () => shutdown('SIGINT'))
process.on('SIGTERM', () => shutdown('SIGTERM'))
