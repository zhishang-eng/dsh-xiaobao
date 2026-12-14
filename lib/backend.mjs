// 后端解析：local（零依赖）/ taskboard（HTTP）/ auto（探测后二选一）。
import { createLocalBackend } from './backends/local.mjs'
import { createTaskboardBackend } from './backends/taskboard.mjs'

const PROBE_TTL_MS = 60000
const probeCache = new Map()

/** 探测看板是否可达；失败不抛错，返回 false。缓存 60 秒，避免每次刷新都等超时。 */
export async function probeTaskboard(base, timeoutMs = 2500) {
  const key = String(base ?? '').trim()
  if (key === '') return false
  const cached = probeCache.get(key)
  if (cached !== undefined && Date.now() - cached.at < PROBE_TTL_MS) return cached.ok
  let ok = false
  try {
    const response = await fetch(key.replace(/\/+$/, '') + '/api/projects', { signal: AbortSignal.timeout(timeoutMs) })
    ok = response.ok
  } catch {
    ok = false
  }
  probeCache.set(key, { at: Date.now(), ok })
  return ok
}

export function clearProbeCache() {
  probeCache.clear()
}

/**
 * backend 模式：
 * - local：只用本地清单，不碰网络；
 * - taskboard：强制看板，读不到就报错（面板给安装引导）；
 * - auto（默认）：探测看板，通则用看板，否则落本地。
 */
export async function resolveBackend(cfg) {
  const raw = String(cfg?.backend ?? 'auto').trim()
  const mode = ['auto', 'local', 'taskboard'].includes(raw) ? raw : 'auto'
  if (mode === 'local') return createLocalBackend()
  const base = String(cfg?.apiBase ?? '').trim()
  if (mode === 'taskboard') return createTaskboardBackend(base)
  const ok = await probeTaskboard(base)
  return ok ? createTaskboardBackend(base) : createLocalBackend()
}