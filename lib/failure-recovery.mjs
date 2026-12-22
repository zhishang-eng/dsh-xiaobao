/**
 * 小宝 · 回合失败自动续跑（v0.18）
 *
 * 设计约束：
 *  - 只在「回合因临时模型/流错误中断」时，通过本机 sessionController 向同一会话补发一句续跑指令。
 *  - 有界：每个会话最多连续自动续跑 failureRecoveryMaxAttempts 次；指数退避；用完转 exhausted 等人工。
 *  - 只对明确的临时错误生效：PI_AI_ERROR 必须有临时错误签名；认证/参数/上下文超限等一律不自动续跑。
 *  - 人工介入优先：检测到用户自己发消息，立刻取消等待中的续跑并重置计数；中止（aborted）不续跑。
 *  - 重启不补发旧计时器：pending 落盘只为可观测，插件重新装配后把陈旧 pending 标为 cancelled。
 *  - 不修改会话历史、不新建会话、不重复执行已完成操作：续跑提示词要求 agent 先核对断点再继续。
 */

import { randomUUID } from 'node:crypto'
import { oneLine, redactSecrets } from './timeline-reports.mjs'
import { createJsonStore } from './json-store.mjs'

export const RECOVERY_VERSION = 1
export const DEFAULT_RECOVERY_MAX_ATTEMPTS = 3
export const DEFAULT_RECOVERY_DELAY_SECONDS = 15
export const DEFAULT_RECOVERY_MAX_DELAY_SECONDS = 120
const MAX_TRACKED_SESSIONS = 100
const MAX_HISTORY = 20
const MAX_ERROR_CHARS = 400
const PROMPT_TIMEOUT_MS = 15000

function parseRecoveryFile(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('回合续跑记录文件格式无效：顶层不是对象')
  }
  if (raw.version !== undefined && raw.version !== RECOVERY_VERSION) {
    throw new Error('回合续跑记录文件版本不支持：' + String(raw.version))
  }
  if (raw.sessions === null || typeof raw.sessions !== 'object' || Array.isArray(raw.sessions)) {
    throw new Error('回合续跑记录文件格式无效：缺少 sessions 对象')
  }
  return raw
}

// 这些是宿主 LlmFailure.code 里明确代表临时故障的码；不在名单里的错误不自动续跑。
const AUTO_RECOVERABLE_CODES = new Set([
  'RATE_LIMIT',
  'SERVER',
  'TIMEOUT',
  'TRANSPORT',
  'STREAM_CLOSED',
  'EMPTY_RESPONSE',
])
const TRANSIENT_SIGNATURE = /stream_error|server_error|upstream|rate[ _-]?limit|overloaded|timeout|timed out|temporar|unavailable|connection reset|ECONNRESET|socket|premature close|terminated|fetch failed/i
const VALID_STATUSES = new Set([
  'idle',
  'scheduled',
  'sent',
  'running',
  'recovered',
  'exhausted',
  'paused',
  'cancelled',
  'unrecoverable',
  'failed',
])

function clampInt(value, min, max, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(n)))
}

function cleanText(text, max = MAX_ERROR_CHARS) {
  return oneLine(redactSecrets(String(text ?? '')), max)
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  return ''
}

/**
 * 判断一个 turn/end reason 是否属于可自动续跑的临时失败。
 * 返回扁平结果，供调度器与面板共用；不读取/修改会话。
 */
export function classifyTurnFailure(reason) {
  const base = { recoverable: false, transient: false, aborted: false, code: '', message: '', detail: '' }
  if (reason === null || reason === undefined || typeof reason !== 'object') {
    return { ...base, code: 'UNKNOWN', message: '未知回合结束原因' }
  }
  const kind = String(reason.kind ?? '')
  if (kind === 'aborted') {
    return { ...base, aborted: true, code: 'ABORTED', message: '回合已被中止（或人工停止）', detail: '人工中止，不自动续跑' }
  }
  if (kind !== 'error') {
    return { ...base, code: kind === '' ? 'UNKNOWN' : kind, message: '非错误回合结束（' + (kind || 'unknown') + '）', detail: '不是错误，不自动续跑' }
  }
  const failure = reason.error !== null && typeof reason.error === 'object' ? reason.error : {}
  const outerCode = String(failure.code ?? '').trim()
  const rawMessage = String(failure.message ?? '')
  let parsed = null
  const trimmed = rawMessage.trim()
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      parsed = null
    }
  }
  let inner = parsed !== null && typeof parsed === 'object' ? parsed.error ?? parsed : null
  if (inner !== null && typeof inner === 'object' && inner.error !== null && typeof inner.error === 'object') inner = inner.error
  const innerType = inner !== null && typeof inner === 'object' ? String(inner.type ?? '').trim() : ''
  const innerCode = inner !== null && typeof inner === 'object' ? String(inner.code ?? '').trim() : ''
  const innerMessage = inner !== null && typeof inner === 'object' ? String(inner.message ?? '') : ''
  const display = innerMessage !== '' ? innerMessage : (rawMessage !== '' ? rawMessage : (outerCode || '模型服务返回错误'))
  const combined = [outerCode, innerType, innerCode, rawMessage, innerMessage].join(' ')
  const transient = TRANSIENT_SIGNATURE.test(combined)
  const outerUpper = outerCode.toUpperCase()
  const isPiError = outerUpper === 'PI_AI_ERROR'
  let recoverable = false
  let detail = ''
  if (isPiError) {
    recoverable = transient
    detail = transient ? '临时模型/流错误，可自动续跑' : 'PI_AI_ERROR 但不像临时错误，不自动续跑'
  } else if (AUTO_RECOVERABLE_CODES.has(outerUpper)) {
    recoverable = true
    detail = '临时错误码，可自动续跑'
  } else if (outerUpper === 'ABORTED') {
    return { ...base, aborted: true, code: 'ABORTED', message: cleanText(display), detail: '人工中止，不自动续跑' }
  } else {
    detail = '不在自动续跑错误范围内'
  }
  const code = outerCode || innerCode || innerType || 'UNKNOWN'
  return {
    recoverable,
    transient,
    aborted: false,
    code: cleanText(code, 80),
    message: cleanText(display),
    detail,
    innerType: cleanText(innerType, 80),
    innerCode: cleanText(innerCode, 80),
  }
}

/** 续跑指令：要求先核对断点，避免重复已完成或有副作用的操作。 */
export function buildContinuationPrompt({ attempt, maxAttempts, lastFailure }) {
  const failure = lastFailure !== null && typeof lastFailure === 'object' ? lastFailure : {}
  const code = cleanText(failure.code ?? 'PI_AI_ERROR', 80) || 'PI_AI_ERROR'
  const message = cleanText(failure.message ?? '', 300) || '临时模型/流错误'
  return [
    '你上一回合因临时模型/流错误中断（' + code + '：' + message + '）。这是小宝自动续跑第 ' + attempt + '/' + maxAttempts + ' 次。',
    '请先核对当前会话里已有的工具结果和文件状态，确认哪些步骤确已完成、哪些中断未完成，然后从断点继续；不要重复已完成或可能产生副作用的操作（如重复发送、重复写入、重复提交）。',
    '如果无法继续，请明确说明阻塞原因并停止，不要空转。完成后简要汇报已做、未做和验证结果。',
  ].join('\n')
}

function sessionIdOf(session, event) {
  if (typeof session === 'string') return session.trim()
  return firstString(
    session?.id,
    session?.sessionId,
    session?.header?.id,
    session?.meta?.id,
    event?.sessionId,
    event?.session?.id,
  )
}

function titleOf(session, event) {
  if (typeof session === 'string') return ''
  return cleanText(firstString(
    session?.title,
    session?.name,
    session?.meta?.title,
    session?.meta?.name,
    session?.header?.title,
    event?.data?.title,
  ), 120)
}

function newSession(id, title = '') {
  return {
    sessionId: id,
    title: title || '',
    attempts: 0,
    status: 'idle',
    lastFailure: null,
    lastRecovery: null,
    lastError: null,
    pending: null,
    nextRetryAt: null,
    inflightRequestId: '',
    updatedAt: Date.now(),
    history: [],
  }
}

function normalizeFailure(raw) {
  if (raw === null || raw === undefined || typeof raw !== 'object') return null
  return {
    code: cleanText(raw.code ?? '', 80) || 'UNKNOWN',
    message: cleanText(raw.message ?? ''),
    at: Number.isFinite(Number(raw.at)) ? Number(raw.at) : 0,
  }
}

function normalizeRecovery(raw) {
  if (raw === null || raw === undefined || typeof raw !== 'object') return null
  const requestId = typeof raw.requestId === 'string' ? raw.requestId : ''
  if (requestId === '') return null
  return {
    attempt: Math.max(1, Math.trunc(Number(raw.attempt) || 1)),
    requestId,
    at: Number.isFinite(Number(raw.at)) ? Number(raw.at) : 0,
  }
}

function normalizeHistory(raw) {
  if (!Array.isArray(raw)) return []
  const items = []
  for (const item of raw) {
    if (item === null || typeof item !== 'object') continue
    items.push({
      at: Number.isFinite(Number(item.at)) ? Number(item.at) : 0,
      type: cleanText(item.type ?? '', 60) || 'event',
      ...(typeof item.detail === 'string' && item.detail !== '' ? { detail: cleanText(item.detail, 240) } : {}),
    })
  }
  return items.slice(-MAX_HISTORY)
}

function normalizeSession(raw, id, now) {
  const base = newSession(id, cleanText(raw?.title ?? '', 120))
  const attempts = clampInt(raw?.attempts, 0, 999, 0)
  const status = VALID_STATUSES.has(raw?.status) ? raw.status : 'idle'
  const pendingRaw = raw?.pending !== null && typeof raw?.pending === 'object' ? raw.pending : null
  let pending = null
  if (pendingRaw !== null && typeof pendingRaw.requestId === 'string' && pendingRaw.requestId !== '') {
    pending = {
      attempt: Math.max(1, Math.trunc(Number(pendingRaw.attempt) || 1)),
      requestId: pendingRaw.requestId,
      dueAt: Number.isFinite(Number(pendingRaw.dueAt)) ? Number(pendingRaw.dueAt) : now,
    }
  }
  const nextRetryAt = Number.isFinite(Number(raw?.nextRetryAt)) ? Number(raw.nextRetryAt) : null
  return {
    ...base,
    attempts,
    status: status === 'sent' || status === 'running' ? status : status,
    lastFailure: normalizeFailure(raw?.lastFailure),
    lastRecovery: normalizeRecovery(raw?.lastRecovery),
    lastError: typeof raw?.lastError === 'string' && raw.lastError !== '' ? cleanText(raw.lastError, 240) : null,
    pending,
    nextRetryAt,
    updatedAt: Number.isFinite(Number(raw?.updatedAt)) ? Number(raw.updatedAt) : now,
    history: normalizeHistory(raw?.history),
  }
}

/**
 * @param {object} options
 * @param {object} [options.ctx] 宿主上下文（只用 ctx.on / ctx.get，均可缺失）
 * @param {object} [options.cfg] 插件配置（failureRecovery* 字段）
 * @param {string} [options.storageFile] 状态文件路径；缺省时只保留内存状态
 * @param {() => number} [options.now]
 * @param {number} [options.baseDelayMs] 测试用毫秒覆盖，优先于 cfg.failureRecoveryDelaySeconds
 * @param {number} [options.maxDelayMs] 测试用毫秒覆盖，优先于 cfg.failureRecoveryMaxDelaySeconds
 * @param {number} [options.promptTimeoutMs]
 */
export function createFailureRecoveryManager({
  ctx,
  cfg = {},
  storageFile,
  now = Date.now,
  baseDelayMs,
  maxDelayMs,
  promptTimeoutMs = PROMPT_TIMEOUT_MS,
} = {}) {
  const enabled = cfg?.failureRecoveryEnabled !== false
  const maxAttempts = clampInt(cfg?.failureRecoveryMaxAttempts, 1, 10, DEFAULT_RECOVERY_MAX_ATTEMPTS)
  const resolvedBaseMs = baseDelayMs !== undefined
    ? Math.max(1, Math.trunc(Number(baseDelayMs) || 1))
    : clampInt(cfg?.failureRecoveryDelaySeconds, 1, 600, DEFAULT_RECOVERY_DELAY_SECONDS) * 1000
  const resolvedMaxMs = maxDelayMs !== undefined
    ? Math.max(resolvedBaseMs, Math.trunc(Number(maxDelayMs) || resolvedBaseMs))
    : Math.max(resolvedBaseMs, clampInt(cfg?.failureRecoveryMaxDelaySeconds, 5, 3600, DEFAULT_RECOVERY_MAX_DELAY_SECONDS) * 1000)
  const file = typeof storageFile === 'string' && storageFile.trim() !== '' ? storageFile : null
  const store = createJsonStore({
    file,
    initial: () => ({ version: RECOVERY_VERSION, sessions: {} }),
    parse: parseRecoveryFile,
  })
  let loadedRaw = null
  try {
    loadedRaw = store.loadSync()
  } catch {
    loadedRaw = null
  }
  // 损坏且无法从备份恢复时保持空内存并让 store 拒绝写入；绝不拿空状态覆盖坏文件。
  const state = loadedRaw === null
    ? { version: RECOVERY_VERSION, sessions: {} }
    : { version: RECOVERY_VERSION, sessions: loadedRaw.sessions }
  const timers = new Map()
  let disposed = false
  let offEvents = null
  let lastPersistError = null
  let restartRestored = false

  // 启动读取：只恢复展示历史；上次没发出去的 pending 一律取消（重启不补发旧计时器）。
  {
    const rawSessions = state.sessions
    state.sessions = {}
    for (const [id, raw] of Object.entries(rawSessions)) {
      if (typeof id !== 'string' || id === '') continue
      const session = normalizeSession(raw, id, now())
      const staleActive = session.pending !== null || ['scheduled', 'sent', 'running'].includes(session.status)
      if (staleActive) {
        const message = session.pending !== null
          ? '插件重启，上次等待中的续跑未发送'
          : '插件重启，上次续跑状态未确认，已结束追踪'
        session.pending = null
        session.nextRetryAt = null
        session.inflightRequestId = ''
        session.status = 'cancelled'
        session.lastError = message
        session.updatedAt = now()
        session.history.push({ at: now(), type: 'restarted', detail: message })
        if (session.history.length > MAX_HISTORY) session.history.splice(0, session.history.length - MAX_HISTORY)
        restartRestored = true
      }
      state.sessions[id] = session
    }
  }

  function getService(name) {
    try {
      return typeof ctx?.get === 'function' ? ctx.get(name) : undefined
    } catch {
      return undefined
    }
  }

  function record(session, type, detail) {
    session.updatedAt = now()
    const item = { at: session.updatedAt, type, ...(detail ? { detail: cleanText(detail, 240) } : {}) }
    session.history.push(item)
    if (session.history.length > MAX_HISTORY) session.history.splice(0, session.history.length - MAX_HISTORY)
  }

  function entryFor(id, title = '') {
    let session = state.sessions[id]
    if (session === undefined) {
      session = newSession(id, title)
      session.updatedAt = now()
      state.sessions[id] = session
    } else if (title !== '' && session.title === '') {
      session.title = title
    }
    return session
  }

  function pruneSessions() {
    const ids = Object.keys(state.sessions)
    if (ids.length <= MAX_TRACKED_SESSIONS) return
    const active = (id) => timers.has(id) || state.sessions[id]?.pending !== null
    const ordered = ids.sort((a, b) => (state.sessions[a].updatedAt || 0) - (state.sessions[b].updatedAt || 0))
    for (const id of ordered) {
      if (Object.keys(state.sessions).length <= MAX_TRACKED_SESSIONS) break
      if (active(id)) continue
      delete state.sessions[id]
    }
  }

  function persist() {
    if (file === null) return
    pruneSessions()
    try {
      store.writeSync(state)
      lastPersistError = null
    } catch (error) {
      // 保存失败上抛给显式操作调用方；真实事件监听/定时器边界会捕获并保留 lastPersistError 供健康检查读取。
      lastPersistError = error instanceof Error ? error.message : String(error)
      throw error
    }
  }

  function flush() {
    if (lastPersistError !== null) return Promise.reject(new Error('回合续跑记录保存失败，最新状态仍在内存但尚未落盘：' + lastPersistError))
    return Promise.resolve()
  }

  function clearTimer(sessionId) {
    const timer = timers.get(sessionId)
    if (timer !== undefined) {
      clearTimeout(timer)
      timers.delete(sessionId)
    }
  }

  function delayFor(attempt) {
    return Math.min(resolvedMaxMs, resolvedBaseMs * 2 ** Math.max(0, attempt - 1))
  }

  function armTimer(session, pending) {
    clearTimer(session.sessionId)
    const delay = Math.max(0, pending.dueAt - now())
    const timer = setTimeout(() => {
      timers.delete(session.sessionId)
      void fire(session.sessionId, pending.attempt, pending.requestId).catch(() => {})
    }, delay)
    if (typeof timer?.unref === 'function') timer.unref()
    timers.set(session.sessionId, timer)
  }

  async function fire(sessionId, attempt, requestId) {
    if (disposed) return
    const session = state.sessions[sessionId]
    if (session === undefined || session.pending?.requestId !== requestId) return

    const controller = getService('sessionController')
    if (controller === null || controller === undefined || typeof controller.prompt !== 'function') {
      session.pending = null
      session.nextRetryAt = null
      session.status = 'failed'
      session.lastError = 'sessionController 服务不可用，续跑未发送'
      record(session, 'failed', session.lastError)
      persist()
      return
    }

    // 会话还忙（别的回合在跑）时不能 queue 追加，否则会变成排队执行一个多余回合；跳过本次。
    try {
      const agents = getService('agents')
      const live = agents?.get?.(sessionId)
      const agent = live?.agent ?? live
      const status = agent?.status
      if (typeof status === 'string' && status !== 'idle') {
        session.pending = null
        session.nextRetryAt = null
        session.status = 'cancelled'
        session.lastError = '会话繁忙，跳过本次续跑'
        record(session, 'busy-skip', session.lastError)
        persist()
        return
      }
    } catch {
      // 状态查询失败不阻塞续跑；prompt 自身会做合法性校验。
    }

    const prompt = buildContinuationPrompt({ attempt, maxAttempts, lastFailure: session.lastFailure })
    session.inflightRequestId = requestId
    try {
      await controller.prompt(
        { sessionId, requestId, mode: 'queue', content: [{ type: 'text', text: prompt }] },
        AbortSignal.timeout(promptTimeoutMs),
      )
    } catch (error) {
      if (disposed) return
      if (session.inflightRequestId === requestId) session.inflightRequestId = ''
      if (session.pending?.requestId === requestId) {
        session.pending = null
        session.nextRetryAt = null
        session.status = 'failed'
        session.lastError = cleanText(error instanceof Error ? error.message : String(error), 240)
        record(session, 'failed', session.lastError)
        persist()
      }
      return
    }
    if (disposed) return
    if (session.inflightRequestId === requestId) session.inflightRequestId = ''
    if (session.pending?.requestId !== requestId) return
    session.pending = null
    session.nextRetryAt = null
    session.lastRecovery = { attempt, requestId, at: now() }
    if (session.status !== 'running') session.status = 'sent'
    session.lastError = null
    record(session, 'accepted', '第 ' + attempt + ' 次续跑指令已注入')
    persist()
  }

  function handleEvent(sessionArg, eventArg) {
    if (disposed) return
    if (eventArg === null || typeof eventArg !== 'object') return
    const id = sessionIdOf(sessionArg, eventArg)
    if (id === '') return
    const type = String(eventArg.type ?? '')
    const data = eventArg.data !== null && typeof eventArg.data === 'object' ? eventArg.data : {}

    if (type === 'session/title') {
      const existing = state.sessions[id]
      const title = cleanText(data.title ?? titleOf(sessionArg, eventArg), 120)
      if (existing !== undefined && title !== '' && existing.title !== title) {
        existing.title = title
        persist()
      }
      return
    }

    if (type === 'user/message') {
      const source = data.source !== null && typeof data.source === 'object' ? data.source : null
      if (source === null || source.kind !== 'user') return
      const session = state.sessions[id]
      if (session === undefined) return
      const rpcId = String(source.rpcId ?? '')
      const ours = rpcId !== '' && (
        session.pending?.requestId === rpcId
        || session.inflightRequestId === rpcId
        || session.lastRecovery?.requestId === rpcId
      )
      if (ours) {
        if (session.status !== 'running') {
          session.status = 'running'
          session.nextRetryAt = null
          record(session, 'running', '续跑回合已开始')
          persist()
        }
        return
      }
      // 人类自己发了消息：立刻接管，取消等待中的续跑并重置连续失败计数。
      if (session.pending !== null || timers.has(id) || session.attempts > 0 || ['scheduled', 'sent', 'running', 'exhausted'].includes(session.status)) {
        clearTimer(id)
        session.pending = null
        session.nextRetryAt = null
        session.inflightRequestId = ''
        session.attempts = 0
        session.status = 'cancelled'
        session.lastError = null
        record(session, 'human-takeover', '检测到人工消息，已取消等待中的续跑并重置计数')
        persist()
      }
      return
    }

    if (type !== 'turn/end') return
    const reason = data.reason !== null && typeof data.reason === 'object' ? data.reason : null
    if (reason === null) return
    const kind = String(reason.kind ?? '')

    if (kind === 'completed') {
      const session = state.sessions[id]
      if (session === undefined) return
      clearTimer(id)
      const hadAttempts = session.attempts > 0
      session.pending = null
      session.nextRetryAt = null
      session.inflightRequestId = ''
      session.attempts = 0
      session.lastError = null
      if (hadAttempts) {
        session.status = 'recovered'
        record(session, 'completed', '续跑后回合完成，已恢复')
        persist()
      } else if (['scheduled', 'sent', 'running', 'exhausted', 'failed'].includes(session.status)) {
        session.status = 'idle'
        record(session, 'completed', '回合完成')
        persist()
      }
      return
    }

    if (kind === 'aborted') {
      const session = state.sessions[id]
      if (session === undefined) return
      clearTimer(id)
      session.pending = null
      session.nextRetryAt = null
      session.inflightRequestId = ''
      session.attempts = 0
      session.status = 'paused'
      record(session, 'aborted', '回合被中止，不自动续跑')
      persist()
      return
    }

    if (kind !== 'error') {
      const session = state.sessions[id]
      if (session === undefined) return
      clearTimer(id)
      session.pending = null
      session.nextRetryAt = null
      session.inflightRequestId = ''
      if (session.status !== 'unrecoverable') {
        session.status = 'unrecoverable'
        record(session, 'turn-' + kind, '回合以 ' + kind + ' 结束，不自动续跑')
        persist()
      }
      return
    }

    const failure = classifyTurnFailure(reason)
    if (state.sessions[id] === undefined && !failure.recoverable) return
    const session = entryFor(id, titleOf(sessionArg, eventArg))
    const title = titleOf(sessionArg, eventArg)
    if (title !== '') session.title = title
    clearTimer(id)
    session.pending = null
    session.nextRetryAt = null
    session.inflightRequestId = ''
    session.lastFailure = { code: failure.code, message: failure.message, at: now() }
    session.updatedAt = now()

    if (!failure.recoverable) {
      session.status = failure.aborted ? 'paused' : 'unrecoverable'
      if (failure.aborted) session.attempts = 0
      record(session, failure.aborted ? 'aborted' : 'unrecoverable', failure.detail || failure.message)
      persist()
      return
    }

    if (!enabled) {
      session.status = 'unrecoverable'
      session.lastError = '失败自动续跑已关闭，未自动续跑'
      record(session, 'disabled', '失败自动续跑已关闭，未自动续跑')
      persist()
      return
    }

    if (session.attempts >= maxAttempts) {
      session.status = 'exhausted'
      session.lastError = '连续自动续跑 ' + session.attempts + ' 次仍失败，等待人工处理'
      record(session, 'exhausted', session.lastError)
      persist()
      return
    }

    session.attempts += 1
    const attempt = session.attempts
    const requestId = randomUUID()
    const delay = delayFor(attempt)
    const dueAt = now() + delay
    session.status = 'scheduled'
    session.pending = { attempt, requestId, dueAt }
    session.nextRetryAt = dueAt
    session.lastError = null
    record(session, 'scheduled', '第 ' + attempt + ' 次续跑将在 ' + Math.max(1, Math.round(delay / 1000)) + ' 秒后发送（' + failure.code + '）')
    armTimer(session, session.pending)
    persist()
  }

  function cancel(sessionId, reason = '用户手动取消') {
    const id = String(sessionId ?? '').trim()
    if (id === '') throw new Error('缺少会话 id')
    const session = state.sessions[id]
    if (session === undefined) throw new Error('没有该会话的续跑记录')
    clearTimer(id)
    session.pending = null
    session.nextRetryAt = null
    session.inflightRequestId = ''
    session.attempts = 0
    session.status = 'cancelled'
    session.lastError = null
    record(session, 'cancelled', reason)
    persist()
    return { ok: true, sessionId: id, status: session.status }
  }

  function overview({ limit = 10 } = {}) {
    const max = clampInt(limit, 1, MAX_TRACKED_SESSIONS, 10)
    const all = Object.values(state.sessions)
    const sessions = all
      .slice()
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      .slice(0, max)
      .map((session) => ({
        sessionId: session.sessionId,
        title: session.title,
        status: session.status,
        attempts: session.attempts,
        maxAttempts,
        lastFailure: session.lastFailure === null ? null : { ...session.lastFailure },
        lastRecovery: session.lastRecovery === null ? null : { ...session.lastRecovery },
        lastError: session.lastError,
        nextRetryAt: session.pending?.dueAt ?? session.nextRetryAt ?? null,
        updatedAt: session.updatedAt,
        history: session.history.slice(-5).map((item) => ({ ...item })),
      }))
    return {
      enabled,
      maxAttempts,
      baseDelayMs: resolvedBaseMs,
      maxDelayMs: resolvedMaxMs,
      totals: {
        tracked: all.length,
        scheduled: all.filter((session) => session.status === 'scheduled').length,
        running: all.filter((session) => session.status === 'running' || session.status === 'sent').length,
        recovered: all.filter((session) => session.status === 'recovered').length,
        exhausted: all.filter((session) => session.status === 'exhausted').length,
      },
      sessions,
    }
  }

  async function dispose() {
    if (disposed) return flush()
    disposed = true
    try {
      if (typeof offEvents === 'function') offEvents()
    } catch {
      // 订阅释放失败不影响其余清理。
    }
    offEvents = null
    for (const [id, timer] of timers) {
      clearTimeout(timer)
      const session = state.sessions[id]
      if (session !== undefined && session.pending !== null) {
        session.pending = null
        session.nextRetryAt = null
        session.inflightRequestId = ''
        session.status = 'cancelled'
        session.lastError = '插件已卸载，未发送的续跑已取消'
        record(session, 'disposed', session.lastError)
      }
    }
    timers.clear()
    persist()
    return flush()
  }

  if (enabled && typeof ctx?.on === 'function') {
    try {
      const off = ctx.on('session/event', (session, event) => {
        try {
          handleEvent(session, event)
        } catch {
          // persist 已记录 lastPersistError 并抛出；这里防止存储故障打断宿主事件分发，健康检查会展示失败。
        }
      })
      offEvents = typeof off === 'function' ? off : null
    } catch {
      offEvents = null
    }
  }
  if (restartRestored) {
    try {
      persist()
    } catch {
      // 启动阶段存储失败不阻断插件加载；状态保持 degraded/failed，由健康检查与实际写操作上抛。
    }
  }

  return {
    overview,
    cancel,
    dispose,
    flush,
    /** 仅供测试/诊断直接推事件，与 ctx 'session/event' 监听走同一入口。 */
    _recordEvent: handleEvent,
    _state: state,
    _getPersistError: () => lastPersistError,
    persistenceStatus: () => ({ ...store.status(), persistError: lastPersistError }),
  }
}
