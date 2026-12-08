// 台架设备客户端：旧盒/阀走 TCP 换行 JSON，新盒/参照/台账走 HTTP POST /register。
// 与 bench/probe.mjs 的协议严格对应；每次请求开短连接（TCP）或一次 fetch（HTTP），
// 便于测试与服务在同一进程内并发驱动。

import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { connect } from 'node:net'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const REQUEST_TIMEOUT_MS = 6000

export class DeviceClient {
  /**
   * @param {string} name 设备名（site.devices[].name）
   * @param {object} cfg site.devices 中的设备表项
   * @param {{port:number}} endpoint 监听端口
   */
  constructor(name, cfg, endpoint) {
    this.name = name
    this.cfg = cfg
    this.wire = cfg.wire
    this.port = endpoint.port
    this.nextId = 1
  }

  async call(verb, more = {}) {
    const id = this.nextId++ & 0xffff
    const request = { id, verb, ...more }
    if (this.wire === 'http') return this.#callHttp(request)
    return this.#callTcp(request)
  }

  read() {
    return this.call('read')
  }

  sample(values, { clock, samples } = {}) {
    return this.call('sample', { clock, values, ...(samples !== undefined ? { samples } : {}) })
  }

  config(values, { clock } = {}) {
    return this.call('config', { clock, values })
  }

  reset() {
    return this.call('reset')
  }

  async #callHttp(request) {
    const response = await fetch(`http://127.0.0.1:${this.port}/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    if (response.status !== 200) throw new Error(`${this.name} HTTP ${response.status}`)
    return response.json()
  }

  #callTcp(request) {
    return new Promise((resolvePromise, reject) => {
      const socket = connect(this.port, '127.0.0.1')
      const lines = createInterface({ input: socket, crlfDelay: Infinity })
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        socket.destroy()
        reject(new Error(`${this.name} TCP 响应超时`))
      }, REQUEST_TIMEOUT_MS)
      timer.unref?.()
      const onLine = (line) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        lines.close()
        socket.destroy()
        try {
          resolvePromise(JSON.parse(line))
        } catch (err) {
          reject(new Error(`${this.name} 非法 JSON 响应: ${line.slice(0, 120)}`))
        }
      }
      lines.on('line', onLine)
      socket.on('error', (err) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(err)
      })
      once(socket, 'connect', { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })
        .then(() => socket.write(JSON.stringify(request) + '\n'))
        .catch((err) => {
          if (!settled) {
            settled = true
            clearTimeout(timer)
            reject(err)
          }
        })
    })
  }
}

/** 启动全部（或指定）台架 probe 子进程并返回客户端集合与停止函数。 */
export async function startFleet({ dataDir = resolve(REPO_ROOT, 'data'), only = null } = {}) {
  const inventoryPath = resolve(dataDir, 'site.json')
  const { readFile } = await import('node:fs/promises')
  const { devices } = JSON.parse(await readFile(inventoryPath, 'utf8'))
  const chosen = only ? devices.filter((d) => only.includes(d.name)) : devices
  const clients = new Map()
  const children = []

  for (const cfg of chosen) {
    const child = spawn(process.execPath, [resolve(REPO_ROOT, 'bench/probe.mjs'), cfg.name, '0', inventoryPath], {
      cwd: REPO_ROOT,
      stdio: ['ignore', 'pipe', 'inherit'],
    })
    child.on('exit', (code, signal) => {
      if (!child.__stopping) console.error(`[fleet] ${cfg.name} probe exited code=${code} signal=${signal}`)
    })
    const lineReader = createInterface({ input: child.stdout })
    const [startedLine] = await once(lineReader, 'line', { signal: AbortSignal.timeout(8000) })
    lineReader.close()
    const info = JSON.parse(startedLine)
    if (info.name !== cfg.name || info.wire !== cfg.wire) {
      child.kill()
      throw new Error(`台架启动信息不符: ${startedLine}`)
    }
    clients.set(cfg.name, new DeviceClient(cfg.name, cfg, { port: info.port }))
    children.push(child)
  }

  return {
    clients,
    children,
    ports: Object.fromEntries([...clients].map(([name, c]) => [name, c.port])),
    async stop() {
      await Promise.all(children.map((child) => new Promise((done) => {
        if (child.exitCode !== null) return done()
        child.__stopping = true
        const t = setTimeout(() => { child.kill('SIGKILL'); done() }, 2000)
        child.once('exit', () => { clearTimeout(t); done() })
        child.kill('SIGTERM')
      })))
    },
  }
}

/** 连接由外部终端启动的台架（端口表，例如 {old:7660,...}）。 */
export function connectFleet(site, ports) {
  const clients = new Map()
  for (const cfg of site.devices) {
    const port = ports[cfg.name]
    if (!port) continue
    clients.set(cfg.name, new DeviceClient(cfg.name, cfg, { port: Number(port) }))
  }
  return { clients, children: [], ports, async stop() {} }
}

export { REPO_ROOT }
