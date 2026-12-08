// 本地服务 HTTP 层（node:http，无第三方依赖）。
// 所有业务逻辑在 KilnService / ShiftStore；这里只做路由、 body 解析与 JSON 序列化。

import { createServer as createHttpServer } from 'node:http'
import { dashboardHtml } from './dashboard.mjs'

const MAX_BODY = 1 << 20

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload, null, 2)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) })
  res.end(body)
}

function sendHtml(res, status, html) {
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' })
  res.end(html)
}

async function readBody(req) {
  let raw = ''
  for await (const chunk of req) {
    raw += chunk
    if (raw.length > MAX_BODY) throw Object.assign(new Error('请求体过大'), { status: 413 })
  }
  if (!raw) return {}
  try {
    return JSON.parse(raw)
  } catch {
    throw Object.assign(new Error('请求体不是合法 JSON'), { status: 400 })
  }
}

export function createHttpHandler(service) {
  return async function handler(req, res) {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const p = url.pathname
    const q = url.searchParams
    try {
      if (req.method === 'GET' && p === '/health') {
        return sendJson(res, 200, { ok: true, service: 'kiln-spectral-headroom', time: new Date().toISOString(), devices: service.fleet ? [...service.fleet.clients.keys()] : [] })
      }
      if (req.method === 'GET' && p === '/') return sendHtml(res, 200, dashboardHtml())

      if (req.method === 'GET' && p === '/api/state') return sendJson(res, 200, service.state())
      if (req.method === 'GET' && p === '/api/site') return sendJson(res, 200, service.site)

      if (req.method === 'GET' && p === '/api/handoff') {
        return sendJson(res, 200, {
          meta: service.store.handoffMeta,
          events: service.store.obsList().filter((o) => o.origin === 'handoff').map(publicObs),
          rawBlocks: service.store.rawBlocks.map((b) => ({ uid: b.uid, channel: b.channel, blockId: b.blockId, t: b.t, attachedTo: b.attachedTo ?? null, values: b.values })),
        })
      }

      if (req.method === 'POST' && p === '/api/handoff/load') {
        const body = await readBody(req)
        const meta = await service.loadHandoff(body.dir)
        return sendJson(res, 200, { ok: true, meta })
      }

      if (req.method === 'GET' && p === '/api/requests') {
        return sendJson(res, 200, { requests: service.store.state().requests })
      }
      const deliveriesMatch = p.match(/^\/api\/requests\/([^/]+)\/deliveries$/)
      if (req.method === 'GET' && deliveriesMatch) {
        const rec = service.store.getRequest(decodeURIComponent(deliveriesMatch[1]))
        return sendJson(res, 200, {
          id: rec.id,
          deliveredVersions: rec.deliveredVersions.map((v) => ({
            version: v.version, at: v.at, number: v.number, range: v.range, purpose: v.purpose,
            ledgerStatus: v.ledgerStatus, fragmentUids: v.fragmentUids, view: v.view,
          })),
        })
      }
      if (req.method === 'POST' && p === '/api/requests') {
        const body = await readBody(req)
        if (!body.id || !body.kind) throw Object.assign(new Error('请求需要 id 与 kind'), { status: 400 })
        const reqRec = service.createRequest({
          id: body.id, kind: body.kind, at: body.at ?? null, number: body.number ?? null,
          window: body.window ?? null, params: body.params ?? {},
        })
        return sendJson(res, 201, { ok: true, request: reqRec })
      }

      const requestMatch = p.match(/^\/api\/requests\/([^/]+)(\/(poll|deliver|accept))?$/)
      if (requestMatch) {
        const id = decodeURIComponent(requestMatch[1])
        const action = requestMatch[3] ?? null
        if (req.method === 'GET' && !action) {
          return sendJson(res, 200, service.view(id, q.get('asOf') ? Number(q.get('asOf')) : null))
        }
        if (req.method === 'POST' && action === 'poll') {
          const body = await readBody(req)
          return sendJson(res, 200, service.poll(id, body.asOf ?? null))
        }
        if (req.method === 'POST' && action === 'deliver') {
          const body = await readBody(req)
          const frozen = await service.deliver(id, body)
          return sendJson(res, 201, { ok: true, ...frozen })
        }
        if (req.method === 'POST' && action === 'accept') {
          const body = await readBody(req)
          const rec = service.store.getRequest(id)
          const kindPurpose = rec.kind === 'peak' ? { range: 2, purpose: 2 } : { range: 1, purpose: 1 }
          const frozen = await service.deliver(id, { signed: true, ...kindPurpose, ...body })
          return sendJson(res, 201, { ok: true, ...frozen })
        }
      }

      if (req.method === 'POST' && p === '/api/session/start') {
        const body = await readBody(req)
        const state = await service.startSession(body)
        return sendJson(res, 201, { ok: true, state })
      }
      if (req.method === 'POST' && p === '/api/sim/advance') {
        const body = await readBody(req)
        const result = await service.advance(body)
        return sendJson(res, 200, result)
      }
      if (req.method === 'POST' && p === '/api/operator/switch') {
        const body = await readBody(req)
        return sendJson(res, 201, { ok: true, ...(await service.switchPort(body)) })
      }
      if (req.method === 'POST' && p === '/api/operator/set-range') {
        const body = await readBody(req)
        return sendJson(res, 201, { ok: true, ...(await service.setRange(body)) })
      }
      if (req.method === 'POST' && p === '/api/bypass/dispatch') {
        const body = await readBody(req)
        return sendJson(res, 201, { ok: true, task: service.dispatchBypass(body) })
      }
      if (req.method === 'POST' && p === '/api/bypass/observe') {
        const body = await readBody(req)
        return sendJson(res, 201, { ok: true, ...(await service.observeBypass(body)) })
      }
      if (req.method === 'POST' && p === '/api/ingest') {
        const body = await readBody(req)
        return sendJson(res, 201, { ok: true, obs: service.ingestIncoming(body) })
      }
      if (req.method === 'POST' && p === '/api/reset') {
        await service.shutdown()
        return sendJson(res, 200, { ok: true })
      }

      return sendJson(res, 404, { error: 'not-found', path: p })
    } catch (err) {
      const status = err.status ?? (err.code === 'device-offline' ? 503 : 400)
      return sendJson(res, status, { error: err.message, code: err.code ?? null })
    }
  }
}

function publicObs(o) {
  return {
    uid: o.uid, device: o.device, boot: o.boot, seq: o.seq, t: o.t, reference: o.reference ?? null,
    recv: o.recv, clock: o.clock, values: o.rawValues, port: o.port, relay: o.relay ?? null,
    relayCopies: o.relayCopies ?? null, hasBlock: !!o.samplesBlock,
  }
}

export function startHttp(service, { port = 7880, host = '127.0.0.1' } = {}) {
  const server = createHttpServer(createHttpHandler(service))
  return new Promise((resolve, reject) => {
    server.on('error', reject)
    server.listen(port, host, () => resolve(server))
  })
}
