// 后端解析：local（零依赖）/ taskboard（HTTP）/ auto（探测后二选一）。
import { createLocalBackend } from './backends/local.mjs'
import { createTaskboardBackend } from './backends/taskboard.mjs'

const PROBE_OK_TTL_MS = 60000
const PROBE_FAIL_TTL_MS = 10000
const PROBE_RETRY_DELAY_MS = 300
const probeCache = new Map()

/** 探测看板是否可达；失败不抛错，返回 false。
 *  成功缓存 60 秒；失败只缓存 10 秒（看板重启的空窗不该被记 60 秒）。
 *  失败先重试 1 次（间隔 300ms），避免一次抖动就判死刑。 */
export async function probeTaskboard(base, timeoutMs = 2500) {
  const key = String(base ?? '').trim()
  if (key === '') return false
  const cached = probeCache.get(key)
  if (cached !== undefined) {
    const ttl = cached.ok ? PROBE_OK_TTL_MS : PROBE_FAIL_TTL_MS
    if (Date.now() - cached.at < ttl) return cached.ok
  }
  const attempt = async () => {
    try {
      const response = await fetch(key.replace(/\/+$/, '') + '/api/projects', { signal: AbortSignal.timeout(timeoutMs) })
      return response.ok
    } catch {
      return false
    }
  }
  let ok = await attempt()
  if (!ok) {
    await new Promise((resolve) => setTimeout(resolve, PROBE_RETRY_DELAY_MS))
    ok = await attempt()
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
 * - auto（默认）：探测看板，通则用看板；探测失败时：
 *   · 上一次成功用的是看板 → 仍返回看板后端（读取会报错，由刷新层保留旧快照并标 stale），
 *     绝不能把有数据的时刻静默切成一个空的本地清单；
 *   · 从未成功连过看板（新装/无看板）→ 落本地清单，面板给安装引导。
 */
export async function resolveBackend(cfg, options = {}) {
  const raw = String(cfg?.backend ?? 'auto').trim()
  const mode = ['auto', 'local', 'taskboard'].includes(raw) ? raw : 'auto'
  if (mode === 'local') return createLocalBackend()
  const base = String(cfg?.apiBase ?? '').trim()
  if (mode === 'taskboard') return createTaskboardBackend(base)
  const ok = await probeTaskboard(base)
  if (ok) return createTaskboardBackend(base)
  if (options?.previousKind === 'taskboard') return createTaskboardBackend(base)
  return createLocalBackend()
}
