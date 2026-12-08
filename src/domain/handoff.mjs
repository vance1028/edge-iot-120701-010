// 交班资料装载与规范化：data/site.json + data/workday.json + data/samples.json。
// 交班资料是上一班的“已发生记录”，服务启动时只读装载，绝不通过设备重放。

import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { clockToTime } from './time.mjs'

export async function loadSiteConfig(dataDir) {
  const parsed = JSON.parse(await readFile(resolve(dataDir, 'site.json'), 'utf8'))
  // site.json 形如 { site: { paths, sensorModes, ... }, devices: [...] }；
  // 领域引擎使用展平后的配置（场地参数 + 设备表）。
  return { ...(parsed.site ?? {}), devices: parsed.devices ?? [] }
}

export async function loadDataBundle(dataDir) {
  const dir = resolve(dataDir)
  const [site, workdayRaw, samplesRaw] = await Promise.all([
    loadSiteConfig(dir),
    readFile(resolve(dir, 'workday.json'), 'utf8'),
    readFile(resolve(dir, 'samples.json'), 'utf8'),
  ])
  const workday = JSON.parse(workdayRaw)
  const samples = JSON.parse(samplesRaw)
  return { site, events: workday.events ?? [], orders: workday.orders ?? [], samples }
}

/**
 * 把一条交班事件规范化为统一观测 Obs。
 * t 优先由设备 clock + offset 对回班次轴（与 reference 严格一致），
 * 同时保留 reference/received 原值用于“当时看到”的快照语义。
 */
export function normalizeHandoffEvent(event, site, ingestIndex = 0) {
  const deviceCfg = (site.devices ?? []).find((d) => d.name === event.device)
  const offset = deviceCfg?.offset ?? 0
  const tFromClock = clockToTime(event.clock, offset)
  const t = Number.isFinite(event.reference) ? event.reference : tFromClock
  return {
    uid: `handoff#${ingestIndex}:${event.device}/${event.boot}/${event.sequence}`,
    origin: 'handoff',
    device: event.device,
    boot: event.boot,
    seq: event.sequence,
    t,
    tClock: tFromClock,
    reference: event.reference,
    recv: event.received ?? null,
    clock: event.clock,
    rawValues: structuredClone(event.values),
    relay: event.relay ? { via: event.relay } : null,
    // 报文中自带的采样口字段（各设备位置不同）
    port: extractPort(event.device, event.values),
    samplesBlock: null,
    incoming: false,
    action: null,
  }
}

export function extractPort(device, values) {
  if (!Array.isArray(values)) return null
  if (device === 'old') return values[3] ?? null
  if (device === 'new') return values[5] ?? null
  if (device === 'reference') return values[0] ?? null
  if (device === 'valve') return values[1] ?? null // 实到口
  return null // ledger 无采样口字段
}

/** 把 samples.json 的独立原码块挂到对应观测；找不到对应观测则保留为独立原码证据。 */
export function attachSampleBlocks(obsList, samplesDoc) {
  const blocks = []
  for (const block of samplesDoc.blocks ?? []) {
    blocks.push({
      uid: `rawblock:${samplesDoc.channel}#${block.block}`,
      origin: 'samples',
      channel: samplesDoc.channel,
      blockId: block.block,
      t: block.block, // 块编号与班次时刻同标（34/43/49/57/66）
      values: block.values,
      attachedTo: null,
    })
  }
  const byKeyT = new Map()
  for (const obs of obsList) {
    if (obs.device === samplesDoc.channel && obs.t != null) {
      byKeyT.set(String(obs.t), obs)
    }
  }
  const standalone = []
  for (const blk of blocks) {
    const host = byKeyT.get(String(blk.blockId))
    if (host) {
      host.samplesBlock = { blockId: blk.blockId, values: blk.values }
      blk.attachedTo = host.uid
    } else {
      standalone.push(blk)
    }
  }
  return { attached: blocks.length - standalone.length, standaloneBlocks: standalone, allBlocks: blocks }
}

/**
 * 按 设备/boot/sequence 去重。备用链路 relay 转来的同一采样不产生新观测，
 * 只登记为副本（保留其更晚的 received，用于解释链路但不覆盖原记录）。
 */
export function dedupObservations(obsList) {
  const canonical = new Map()
  const relayCopies = []
  const duplicates = []
  for (const obs of obsList) {
    const key = `${obs.device}/${obs.boot}/${obs.seq}`
    if (obs.origin === 'handoff' && obs.boot != null && obs.seq != null) {
      const existing = canonical.get(key)
      if (existing) {
        if (obs.relay) {
          existing.relayCopies = existing.relayCopies ?? []
          existing.relayCopies.push({ recv: obs.recv, via: obs.relay.via, uid: obs.uid })
          relayCopies.push({ key, ...obs.relay, recv: obs.recv })
        } else {
          duplicates.push(key)
        }
        continue
      }
      canonical.set(key, obs)
    } else {
      canonical.set(obs.uid, obs)
    }
  }
  return { list: [...canonical.values()], relayCopies, duplicates }
}
