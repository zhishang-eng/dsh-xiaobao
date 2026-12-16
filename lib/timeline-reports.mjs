/**
 * 小宝 · 会话时间线进展报告（v0.11）
 *
 * 设计约束：
 *  - 只读有界摘录：最新窗口最多 400 个事件 / 每段文本有上限，绝不把整段会话外发。
 *  - 增量：每个会话记录事件游标，只总结游标之后的进展；事件被截断（长度回退）则从头扫尾窗。
 *  - 摘要先生成规则稿；模型可用时按配置补成更自然的进展摘要，失败/超时/输出不合规一律回落规则稿。
 *  - 快照落盘在 ~/.dsh/storages/dsh-bao/timeline-reports.json（原子写、保留最近 100 份）。
 *  - 不新建独立会话、不占任务卡、不重复调用任务看板。
 */

import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

export const TIMELINE_REPORT_VERSION = 1
export const MAX_STORED_REPORTS = 100
export const DEFAULT_MAX_EVENTS = 400
export const DEFAULT_MAX_TEXT_CHARS = 1200
export const DEFAULT_TIMELINE_MODEL_TIMEOUT_SECONDS = 25
const MAX_MODEL_OUTPUT_CHARS = 6000
const MAX_PROMPT_CHARS = 6000
const MAX_TRACKED_EVENTS = 600
const MAX_TRACKED_SESSIONS = 30

/** 单行化并截断：摘要里不保留多行 Markdown，避免把报告撑成整段聊天。 */
export function oneLine(text, max) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (value.length <= max) return value
  return value.slice(0, Math.max(0, max - 1)) + '…'
}

/** 抹掉最常见的凭据形态；规则摘要可能来自会话文本，不能把密钥带进持久化报告。 */
export function redactSecrets(text) {
  return String(text ?? '')
    .replace(/\b(sk-[A-Za-z0-9_-]{8,})\b/g, '[已隐去凭据]')
    .replace(/\b(Bearer\s+[A-Za-z0-9._~+/=-]{8,})\b/gi, 'Bearer [已隐去]')
    .replace(/\b(gh[pousr]_[A-Za-z0-9]{12,})\b/g, '[已隐去凭据]')
    .replace(/\b((?:api[_-]?key|secret|password|passwd|token)\s*[:=]\s*['"]?)[^\s'",;]{8,}/gi, '$1[已隐去]')
}

function cleanText(text, max) {
  return oneLine(redactSecrets(String(text ?? '')), max)
}

function stamp(ms) {
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null
}

function safeIso(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return new Date(value).toISOString()
  if (typeof value === 'string') {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString()
  }
  return null
}

function normalizeMeta(raw, sessionId) {
  const title = cleanText(raw?.title ?? '', 80) || ('会话 ' + String(sessionId).slice(0, 8))
  const cwd = typeof raw?.cwd === 'string' && raw.cwd.trim() !== '' ? raw.cwd.trim() : ''
  return { title, cwd }
}

function extractAssistantText(blocks) {
  if (!Array.isArray(blocks)) return ''
  return blocks
    .filter((block) => block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
    .trim()
}

/**
 * 从有界事件窗口抽取进展要素（纯函数）。
 * 只保留：文本末尾（最多 maxTexts 段）、工具名计数、工具错误、回合结束原因。
 * 不保留工具参数与完整工具输出，减少敏感信息和上下文占用。
 */
export function extractSessionProgress(events, options = {}) {
  const list = Array.isArray(events) ? events : []
  const maxEvents = Math.max(1, Math.min(1000, Number(options.maxEvents) || DEFAULT_MAX_EVENTS))
  const maxTextChars = Math.max(100, Math.min(4000, Number(options.maxTextChars) || DEFAULT_MAX_TEXT_CHARS))
  const maxTexts = Math.max(1, Math.min(20, Number(options.maxTexts) || 8))
  const maxErrors = Math.max(0, Math.min(20, Number(options.maxErrors) || 6))
  const window = list.slice(-maxEvents)
  const texts = []
  const tools = {}
  const toolErrors = []
  const turnEnds = []
  const callNames = new Map()
  let totalToolCalls = 0
  let toolResultCount = 0
  let assistantMessages = 0
  let skippedEvents = 0
  let hasAssistantText = false
  let hasToolActivity = false

  for (const event of window) {
    if (event === null || typeof event !== 'object') {
      skippedEvents += 1
      continue
    }
    if (event.type === 'assistant/message') {
      const content = event.data?.message?.content
      if (!Array.isArray(content)) {
        skippedEvents += 1
        continue
      }
      assistantMessages += 1
      const text = extractAssistantText(content)
      if (text !== '') {
        const clipped = cleanText(text, maxTextChars)
        if (clipped !== '') {
          hasAssistantText = true
          texts.push(clipped)
          if (texts.length > maxTexts) texts.shift()
        }
      }
      for (const block of content) {
        if (block === null || typeof block !== 'object' || block.type !== 'tool-call') continue
        const name = cleanText(block.name ?? 'unknown', 60) || 'unknown'
        totalToolCalls += 1
        hasToolActivity = true
        tools[name] = (Number(tools[name]) || 0) + 1
        if (block.id !== undefined && block.id !== null) callNames.set(String(block.id), name)
      }
    } else if (event.type === 'tool/result') {
      toolResultCount += 1
      const message = event.data?.message
      const dataError = event.data?.error
      const isError = message?.isError === true || (dataError !== null && typeof dataError === 'object')
      if (isError) {
        const key = message?.toolCallId === undefined || message?.toolCallId === null ? '' : String(message.toolCallId)
        const contentDetail = typeof message?.content === 'string'
          ? message.content
          : Array.isArray(message?.content)
            ? message.content.filter((part) => part?.type === 'text' && typeof part.text === 'string').map((part) => part.text).join(' ')
            : ''
        const errorDetail = typeof message?.error === 'string'
          ? message.error
          : (typeof dataError?.reason === 'string' && dataError.reason !== ''
              ? dataError.reason
              : (typeof dataError?.message === 'string' ? dataError.message : ''))
        const name = callNames.get(key) ?? (typeof dataError?.name === 'string' && dataError.name !== '' ? dataError.name : 'tool')
        const detail = errorDetail || contentDetail || '工具返回错误'
        toolErrors.push({ tool: cleanText(name, 60), message: cleanText(detail, 240) || '工具返回错误' })
        if (toolErrors.length > maxErrors) toolErrors.shift()
        hasToolActivity = true
      }
    } else if (event.type === 'turn/end') {
      const kind = cleanText(event.data?.reason?.kind ?? 'completed', 40) || 'completed'
      const failure = event.data?.reason?.error?.message ?? event.data?.reason?.message ?? ''
      turnEnds.push({ kind, message: failure === '' ? '' : cleanText(failure, 200) })
      if (turnEnds.length > 6) turnEnds.shift()
    } else {
      skippedEvents += 1
    }
  }

  return {
    scanned: window.length,
    totalEvents: list.length,
    assistantMessages,
    textCount: texts.length,
    texts,
    latestText: texts.length > 0 ? texts[texts.length - 1] : '',
    toolCalls: totalToolCalls,
    tools,
    toolResultCount,
    toolErrors,
    turnEnds,
    lastTurnEnd: turnEnds.length > 0 ? turnEnds[turnEnds.length - 1] : null,
    hasProgress: hasAssistantText || hasToolActivity,
    skippedEvents,
  }
}

/** 模型输出统一校验：只接受对象，summary 必须非空；数组逐项单行截断。 */
export function parseModelSummary(raw) {
  let text = String(raw ?? '').trim()
  if (text === '') return null
  const fenced = text.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i)
  if (fenced !== null) text = fenced[1].trim()
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  let parsed
  try {
    parsed = JSON.parse(text.slice(start, end + 1))
  } catch {
    return null
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const summary = cleanUnsafe(parsed.summary, 360)
  if (summary === '') return null
  const title = cleanUnsafe(parsed.title, 60)
  const progress = cleanList(parsed.progress, 6, 200)
  const nextSteps = cleanList(parsed.nextSteps, 4, 160)
  if (progress.length === 0) return null
  return { title, summary, progress, nextSteps }
}

function cleanUnsafe(value, max) {
  return value === null || value === undefined ? '' : oneLine(redactSecrets(value), max)
}

function cleanList(value, maxItems, maxChars) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const item of value) {
    const text = cleanUnsafe(typeof item === 'string' ? item : '', maxChars)
    if (text !== '') out.push(text)
    if (out.length >= maxItems) break
  }
  return out
}

function describeTurnEnd(turnEnd) {
  if (turnEnd === null || turnEnd === undefined) return ''
  const kind = String(turnEnd.kind ?? 'completed')
  if (kind === 'completed') return ''
  if (kind === 'max-tokens') return '输出达到上限被截断'
  if (kind === 'aborted') return '回合被中止'
  if (kind === 'error') return '回合报错' + (turnEnd.message !== '' ? '：' + turnEnd.message : '')
  return '回合非正常结束：' + kind
}

function sessionLabel(meta, sessionId) {
  const title = cleanText(meta?.title ?? '', 80)
  return title !== '' && title !== ('会话 ' + String(sessionId).slice(0, 8)) ? title : '会话 ' + String(sessionId).slice(0, 8)
}

/** 规则摘要：零外部依赖、零模型调用，永远是可用兜底。 */
export function buildRuleReport({ sessionId, meta, digest, generatedAt, trigger = 'manual' }) {
  const labels = []
  if (digest.textCount > 0) labels.push(digest.textCount + ' 段助手文本')
  if (digest.toolCalls > 0) labels.push(digest.toolCalls + ' 次工具调用')
  if (digest.toolErrors.length > 0) labels.push(digest.toolErrors.length + ' 次工具报错')
  const summary = '这段会话有 ' + (labels.length > 0 ? labels.join('、') : '新的回合边界') + '。'
  const progress = []
  if (digest.latestText !== '') progress.push('最新进展：' + oneLine(digest.latestText, 360))
  const earlier = digest.texts.length > 1 ? digest.texts[digest.texts.length - 2] : ''
  if (earlier !== '' && earlier !== digest.latestText) progress.push('此前进展：' + oneLine(earlier, 220))
  const toolNames = Object.keys(digest.tools)
  if (toolNames.length > 0) {
    progress.push('工具活动：' + toolNames.slice(0, 8).map((name) => name + '×' + digest.tools[name]).join('、') + (toolNames.length > 8 ? ' 等' : ''))
  }
  for (const error of digest.toolErrors.slice(-3)) {
    progress.push('遇到问题：' + error.tool + (error.message !== '' ? ' — ' + oneLine(error.message, 160) : ''))
  }
  const turnProblem = describeTurnEnd(digest.lastTurnEnd)
  if (turnProblem !== '') progress.push('回合状态：' + turnProblem)
  if (progress.length === 0) progress.push('只观察到回合边界，还没有可读的助手进展或工具活动。')
  const nextSteps = []
  if (digest.toolErrors.length > 0) nextSteps.push('先处理上述工具报错，再决定是否继续当前任务。')
  if (turnProblem !== '') nextSteps.push('当前回合没有正常完成，先确认是否中断或超限，再决定是否继续。')
  return {
    title: sessionLabel(meta, sessionId),
    summary,
    progress,
    nextSteps,
    trigger,
    generatedAt,
  }
}

/** 生成给模型的有界提示词；这里只放摘录，不放整段事件。 */
export function buildTimelinePrompt({ sessionId, meta, digest }) {
  const system = [
    '你是小宝，负责把一段 DSH 会话整理成给项目主人看的中文「进展报告」。',
    '只依据用户给的有界摘录，不要编造没出现的文件、结论、测试结果或承诺；没完成就明确写未完成。',
    '不要输出任何密钥、令牌、密码或完整凭据。',
    '只输出一个 JSON 对象，不要 Markdown 代码块。字段：',
    '{"title":"不超过40字","summary":"不超过160字，说明本轮推进了什么","progress":["2-5条可核对进展，每条不超过80字"],"nextSteps":["0-3条下一步，每条不超过60字，没有就给空数组"]}',
  ].join('\n')
  const lines = []
  lines.push('会话：' + sessionLabel(meta, sessionId))
  lines.push('助手文本摘录（较早→较新，最多 ' + digest.texts.length + ' 段）：')
  if (digest.texts.length === 0) lines.push('（无助手文本）')
  for (const text of digest.texts.slice(-4)) lines.push('- ' + oneLine(text, 700))
  const names = Object.keys(digest.tools)
  if (names.length > 0) lines.push('工具调用计数：' + names.slice(0, 12).map((name) => name + '×' + digest.tools[name]).join('、'))
  lines.push('工具成功结果数：' + Math.max(0, digest.toolResultCount - digest.toolErrors.length) + '；工具报错数：' + digest.toolErrors.length)
  for (const error of digest.toolErrors.slice(-3)) lines.push('工具报错：' + error.tool + ' — ' + oneLine(error.message, 160))
  const turnProblem = describeTurnEnd(digest.lastTurnEnd)
  if (digest.lastTurnEnd !== null) lines.push('最近回合结束：' + digest.lastTurnEnd.kind + (turnProblem !== '' ? '（' + turnProblem + '）' : ''))
  const user = lines.join('\n').slice(0, MAX_PROMPT_CHARS)
  return { system, user }
}

function fallbackReasonMessage(reason) {
  return reason === '' ? '' : '模型摘要未采纳：' + reason
}

/**
 * 调模型补摘要。永不抛错：失败返回 { ok:false, reason }，调用方回落规则稿。
 * 复用宿主 llm.stream 的文本增量协议（和 deepen-ai 相同的最小实现）。
 */
export async function summarizeWithModel({ llm, selection, prompt, timeoutMs = DEFAULT_TIMELINE_MODEL_TIMEOUT_SECONDS * 1000 }) {
  if (
    selection === null ||
    selection === undefined ||
    typeof selection.provider !== 'string' ||
    selection.provider.trim() === '' ||
    typeof selection.model !== 'string' ||
    selection.model.trim() === ''
  ) {
    return { ok: false, reason: '未配置可用模型（timelineReportProvider/timelineReportModel 或默认模型不可用）' }
  }
  if (llm === null || llm === undefined || typeof llm.stream !== 'function') {
    return { ok: false, reason: '宿主 llm 服务不可用' }
  }
  const budget = Math.max(1, Number(timeoutMs) || DEFAULT_TIMELINE_MODEL_TIMEOUT_SECONDS * 1000)
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, budget)
  try {
    const options = {
      provider: selection.provider,
      model: selection.model,
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt.user }] }],
      system: prompt.system,
      maxTokens: 800,
      temperature: 0.2,
      signal: controller.signal,
    }
    if (typeof selection.reasoningEffort === 'string' && selection.reasoningEffort !== '') options.reasoningEffort = selection.reasoningEffort
    const aborted = new Promise((_, reject) => {
      if (controller.signal.aborted) reject(new Error('模型摘要超时'))
      else controller.signal.addEventListener('abort', () => reject(new Error('模型摘要超时')), { once: true })
    })
    aborted.catch(() => {})
    const iterator = llm.stream(options)[Symbol.asyncIterator]()
    const parts = []
    let totalLength = 0
    while (true) {
      const pending = iterator.next()
      pending.catch(() => {})
      const step = await Promise.race([pending, aborted])
      if (step.done) break
      if (timedOut) throw new Error('模型摘要超时')
      const chunk = step.value
      if (chunk === null || chunk === undefined) continue
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
        parts.push(chunk.text)
        totalLength += chunk.text.length
        if (totalLength > MAX_MODEL_OUTPUT_CHARS) throw new Error('模型输出过长，已放弃')
      } else if (chunk.type === 'block-end' && chunk.block?.type === 'text' && typeof chunk.block.text === 'string') {
        // 有的适配器只在 block-end 给完整文本；已有 delta 时忽略，避免重复拼接。
        if (parts.length === 0) parts.push(chunk.block.text)
      } else if (chunk.type === 'finish') {
        const kind = chunk.reason?.kind
        if (kind === 'error') throw new Error('模型调用失败：' + (chunk.reason?.failure?.message ?? '未知错误'))
        if (kind === 'aborted') throw new Error('模型调用被中止')
        if (kind === 'tool-calls') throw new Error('模型返回了意外的工具调用')
        if (kind === 'max-tokens' && parts.join('').trim() === '') throw new Error('模型输出超出上限且为空')
      }
    }
    if (timedOut) throw new Error('模型摘要超时')
    const parsed = parseModelSummary(parts.join(''))
    if (parsed === null) return { ok: false, reason: '模型输出不是可解析的进展 JSON' }
    return { ok: true, parsed }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (timedOut || message === '模型摘要超时') {
      const seconds = Math.round(budget / 100) / 10
      return { ok: false, reason: '模型摘要超时（超过 ' + seconds + ' 秒）' }
    }
    return { ok: false, reason: '模型摘要失败：' + message }
  } finally {
    clearTimeout(timer)
  }
}

export function renderTimelineReport(report) {
  const item = report ?? {}
  const lines = []
  lines.push('## 会话时间线报告 · ' + oneLine(item.title ?? '', 80))
  const sourceText = item.source === 'model'
    ? '模型摘要' + (item.model ? '（' + item.model + '）' : '')
    : '规则摘要'
  const triggerText = item.trigger === 'auto' ? '自动生成' : (item.trigger === 'tool' ? '会话请求' : '手动生成')
  lines.push('生成于 ' + (safeIso(item.generatedAt) ?? String(item.generatedAt ?? '')) + ' · ' + sourceText + ' · ' + triggerText)
  lines.push('')
  lines.push(oneLine(item.summary ?? '', 500))
  const progress = Array.isArray(item.progress) ? item.progress : []
  if (progress.length > 0) {
    lines.push('')
    lines.push('进展：')
    for (const point of progress) lines.push('- ' + oneLine(point, 500))
  }
  const nextSteps = Array.isArray(item.nextSteps) ? item.nextSteps : []
  if (nextSteps.length > 0) {
    lines.push('')
    lines.push('下一步：')
    for (const point of nextSteps) lines.push('- ' + oneLine(point, 300))
  }
  if (typeof item.fallbackReason === 'string' && item.fallbackReason !== '') {
    lines.push('')
    lines.push('说明：' + item.fallbackReason + '，已使用规则摘要。')
  }
  return lines.join('\n')
}

function loadStore(storageFile) {
  const empty = { reports: [], sessions: {} }
  if (!storageFile) return empty
  try {
    const parsed = JSON.parse(readFileSync(storageFile, 'utf8'))
    const reports = Array.isArray(parsed?.reports)
      ? parsed.reports.filter((item) => item !== null && typeof item === 'object' && typeof item.id === 'string' && typeof item.sessionId === 'string').slice(0, MAX_STORED_REPORTS)
      : []
    const sessions = parsed?.sessions !== null && typeof parsed?.sessions === 'object' && !Array.isArray(parsed?.sessions) ? parsed.sessions : {}
    return { reports, sessions }
  } catch {
    return empty
  }
}

function cleanLoadedSessions(raw) {
  const out = {}
  if (raw === null || typeof raw !== 'object') return out
  let count = 0
  for (const [id, value] of Object.entries(raw)) {
    if (count >= 120 || typeof id !== 'string' || id === '' || value === null || typeof value !== 'object') continue
    count += 1
    out[id] = {
      cursor: Math.max(0, Number(value.cursor) || 0),
      title: cleanText(value.title ?? '', 80),
      cwd: typeof value.cwd === 'string' ? value.cwd : '',
      lastEventAt: Number(value.lastEventAt) || 0,
      lastReportAt: Number(value.lastReportAt) || 0,
      lastAutoAt: Number(value.lastAutoAt) || 0,
      eventCount: Math.max(0, Number(value.eventCount) || 0),
    }
  }
  return out
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  return ''
}

/**
 * 时间线报告管理器：
 *   generate({sessionId?, trigger?, mode?, force?})  生成一份增量报告
 *   overview({limit?, sessionId?})                  报告列表 + 已知会话
 *   latest({sessionId?})                            最近一份
 *   autoTick()                                      定时巡检（有新事件才总结）
 *   flush() / dispose()
 */
export function createTimelineReportManager({ ctx, cfg = {}, getSelection, storageFile }) {
  const loaded = loadStore(storageFile)
  let reports = loaded.reports
  let sessions = cleanLoadedSessions(loaded.sessions)
  const tracked = new Map()
  const generating = new Set()
  let disposed = false
  let pendingWrite = Promise.resolve()
  const maxStored = Math.max(1, Math.min(500, Number(cfg.timelineMaxReports) || MAX_STORED_REPORTS))

  function metaOfSession(session, sessionId) {
    const id = sessionId || firstString(session?.id, session?.sessionId, session?.header?.id)
    if (!id) return null
    const title = firstString(session?.title, session?.name, session?.meta?.title, session?.meta?.name)
    const cwd = firstString(
      session?.cwd,
      session?.workspacePath,
      session?.meta?.cwd,
      session?.meta?.workspacePath,
      session?.header?.cwd,
      session?.header?.workspacePath,
    )
    return {
      id,
      title: title === '' ? '' : cleanText(title, 80),
      cwd: cwd === '' ? '' : cwd,
    }
  }

  function rememberMeta(meta, at = Date.now()) {
    if (meta === null || meta === undefined || typeof meta.id !== 'string' || meta.id === '') return
    const current = sessions[meta.id] ?? {
      cursor: 0,
      title: '',
      cwd: '',
      lastEventAt: 0,
      lastReportAt: 0,
      lastAutoAt: 0,
      eventCount: 0,
    }
    if (meta.title !== '') current.title = meta.title
    if (meta.cwd !== '') current.cwd = meta.cwd
    sessions[meta.id] = current
  }

  function recordEvent(session, event) {
    if (disposed) return
    let id = ''
    let sessionObject = session
    let payload = event
    if (typeof session === 'string') {
      // 兼容少数事件总线把 sessionId 作为首参的形态；标准宿主签名是 (session, event)。
      id = session
      payload = event
    } else {
      const meta = metaOfSession(session, '')
      id = meta?.id ?? ''
      sessionObject = session
    }
    if (id === '' || payload === null || typeof payload !== 'object') return
    let entry = tracked.get(id)
    if (entry === undefined) {
      entry = { events: [], meta: metaOfSession(sessionObject, id) ?? { id, title: '', cwd: '' }, lastEventAt: 0 }
    }
    entry.events.push(payload)
    if (entry.events.length > MAX_TRACKED_EVENTS) entry.events.splice(0, entry.events.length - MAX_TRACKED_EVENTS)
    entry.lastEventAt = Date.now()
    const latestMeta = metaOfSession(sessionObject, id)
    if (latestMeta !== null) {
      if (latestMeta.title !== '') entry.meta.title = latestMeta.title
      if (latestMeta.cwd !== '') entry.meta.cwd = latestMeta.cwd
    }
    tracked.delete(id)
    tracked.set(id, entry)
    while (tracked.size > MAX_TRACKED_SESSIONS) {
      const oldest = tracked.keys().next().value
      tracked.delete(oldest)
    }
    const state = sessions[id]
    rememberMeta({ id, title: entry.meta.title, cwd: entry.meta.cwd }, entry.lastEventAt)
    if (state !== undefined) state.lastEventAt = Math.max(Number(state.lastEventAt) || 0, entry.lastEventAt)
  }

  let offEvents = null
  if (typeof ctx?.on === 'function') {
    try {
      const off = ctx.on('session/event', recordEvent)
      offEvents = typeof off === 'function' ? off : null
    } catch {
      offEvents = null
    }
  }

  function getEvents(sessionId) {
    let live = []
    try {
      const session = ctx?.get?.('sessions')?.get?.(sessionId)
      if (session !== undefined && session !== null) {
        const meta = metaOfSession(session, sessionId)
        if (meta !== null) rememberMeta(meta)
        if (typeof session.snapshotEvents === 'function') {
          const snapshot = session.snapshotEvents()
          if (Array.isArray(snapshot)) live = snapshot
        } else if (Array.isArray(session.events)) {
          live = session.events
        }
      }
    } catch {
      live = []
    }
    if (live.length > 0) return live
    return tracked.get(sessionId)?.events ?? []
  }

  async function discoverSessionIds() {
    const ids = new Set()
    const add = (session, fallbackId = '') => {
      const meta = metaOfSession(session, fallbackId)
      if (meta === null) return
      ids.add(meta.id)
      rememberMeta(meta)
      const entry = tracked.get(meta.id)
      if (entry !== undefined) {
        if (meta.title !== '') entry.meta.title = meta.title
        if (meta.cwd !== '') entry.meta.cwd = meta.cwd
      }
    }
    try {
      const service = ctx?.get?.('sessions')
      const source = typeof service?.list === 'function' ? service.list() : (typeof service?.listSessions === 'function' ? service.listSessions() : null)
      const listed = source !== null && source !== undefined && typeof source.then === 'function' ? await source : source
      if (Array.isArray(listed)) {
        for (const item of listed) {
          if (typeof item === 'string') add(null, item)
          else add(item)
        }
      } else if (listed instanceof Map) {
        for (const [id, item] of listed) add(typeof item === 'object' && item !== null ? item : null, String(id))
      } else if (listed !== null && typeof listed === 'object' && Array.isArray(listed.sessions)) {
        for (const item of listed.sessions) add(item)
      }
    } catch {
      // 宿主没有会话列表能力时，只依赖事件监听到的会话；不阻塞手动生成。
    }
    for (const [id, entry] of tracked) {
      ids.add(id)
      rememberMeta({ id, title: entry.meta.title, cwd: entry.meta.cwd })
    }
    for (const id of Object.keys(sessions)) ids.add(id)
    for (const report of reports) if (typeof report.sessionId === 'string') ids.add(report.sessionId)
    return [...ids]
  }

  function resolveSessionId(input) {
    const wanted = typeof input === 'string' ? input.trim() : ''
    const known = new Set([...tracked.keys(), ...Object.keys(sessions)])
    for (const report of reports) if (typeof report.sessionId === 'string') known.add(report.sessionId)
    if (wanted !== '') {
      if (known.has(wanted) || getEvents(wanted).length > 0) return wanted
      const matches = [...known].filter((id) => id.startsWith(wanted))
      if (matches.length === 1) return matches[0]
      if (matches.length > 1) throw new Error('会话 id 前缀不唯一：' + wanted + '；请给出完整 id')
      throw new Error('没找到会话「' + wanted + '」；可能还没有新事件，先在面板刷新或直接手动生成')
    }
    let best = ''
    let bestAt = -1
    const consider = (id, at) => {
      const value = Number(at) || 0
      if (id !== '' && value > bestAt) {
        best = id
        bestAt = value
      }
    }
    for (const [id, entry] of tracked) consider(id, entry.lastEventAt)
    for (const [id, state] of Object.entries(sessions)) {
      consider(id, Math.max(Number(state.lastEventAt) || 0, Number(state.lastReportAt) || 0))
    }
    for (const report of reports) {
      const at = Date.parse(report.generatedAt ?? '')
      consider(report.sessionId, Number.isFinite(at) ? at : 0)
    }
    if (best === '') throw new Error('还没有捕获到会话事件；请先开始或继续一个对话，再生成时间线报告')
    return best
  }

  function latestReportFor(sessionId) {
    for (const report of reports) if (report.sessionId === sessionId) return report
    return null
  }

  function sessionSummary(sessionId) {
    const meta = sessions[sessionId]
    const entry = tracked.get(sessionId)
    const events = getEvents(sessionId)
    const storedCursor = Math.max(0, Number(meta?.cursor) || 0)
    const cursor = events.length < storedCursor ? 0 : Math.min(events.length, storedCursor)
    const latest = latestReportFor(sessionId)
    const title = meta?.title || entry?.meta?.title || latest?.title || ('会话 ' + sessionId.slice(0, 8))
    const lastActivity = Math.max(
      Number(meta?.lastEventAt) || 0,
      Number(entry?.lastEventAt) || 0,
      Number(meta?.lastReportAt) || 0,
      latest ? Date.parse(latest.generatedAt ?? '') || 0 : 0,
    )
    return {
      sessionId,
      title,
      cwd: meta?.cwd || entry?.meta?.cwd || '',
      eventCount: events.length,
      newEvents: Math.max(0, events.length - cursor),
      lastActivityAt: stamp(lastActivity),
      lastReportAt: latest?.generatedAt ?? stamp(meta?.lastReportAt),
      latestReportId: latest?.id ?? null,
    }
  }

  function listSessions() {
    const ids = new Set([...tracked.keys(), ...Object.keys(sessions)])
    for (const report of reports) if (typeof report.sessionId === 'string') ids.add(report.sessionId)
    return [...ids]
      .map((id) => sessionSummary(id))
      .sort((a, b) => String(b.lastActivityAt ?? '').localeCompare(String(a.lastActivityAt ?? '')))
  }

  function schedulePersist() {
    if (!storageFile) return pendingWrite
    const json = JSON.stringify({
      version: TIMELINE_REPORT_VERSION,
      savedAt: new Date().toISOString(),
      reports: reports.slice(0, maxStored),
      sessions,
    })
    pendingWrite = pendingWrite.then(async () => {
      try {
        await mkdir(dirname(storageFile), { recursive: true })
        const tmp = storageFile + '.tmp-' + process.pid
        await writeFile(tmp, json, 'utf8')
        await rename(tmp, storageFile)
      } catch {
        // 报告落盘失败只影响重启恢复；不阻断本次生成与返回。
      }
    })
    return pendingWrite
  }

  function requestedMode(mode) {
    const value = typeof mode === 'string' ? mode.trim().toLowerCase() : ''
    if (value === 'rules' || value === 'auto' || value === 'model') return value === 'model' ? 'auto' : value
    const fallback = String(cfg.timelineReportMode ?? 'auto').trim().toLowerCase()
    return fallback === 'rules' ? 'rules' : 'auto'
  }

  function modelSelection() {
    const provider = typeof cfg.timelineReportProvider === 'string' ? cfg.timelineReportProvider.trim() : ''
    const model = typeof cfg.timelineReportModel === 'string' ? cfg.timelineReportModel.trim() : ''
    if (provider !== '' && model !== '') return { provider, model }
    try {
      if (typeof getSelection === 'function') {
        const selected = getSelection()
        if (
          selected !== null &&
          selected !== undefined &&
          typeof selected.provider === 'string' &&
          selected.provider.trim() !== '' &&
          typeof selected.model === 'string' &&
          selected.model.trim() !== ''
        ) {
          return selected
        }
      }
    } catch {
      // 默认模型探测失败时当作未配置，回落规则稿。
    }
    return null
  }

  async function generate(args = {}) {
    const sessionId = resolveSessionId(args.sessionId)
    if (generating.has(sessionId)) {
      return { ok: true, created: false, unchanged: true, reason: '这个会话正在生成时间线报告，请稍后再看', sessionId }
    }
    generating.add(sessionId)
    try {
      const meta = sessions[sessionId] ?? {}
      const events = getEvents(sessionId)
      if (events.length === 0) {
        return { ok: true, created: false, unchanged: true, reason: '这个会话还没有可总结的事件', sessionId, session: sessionSummary(sessionId) }
      }
      const previousCursor = Math.max(0, Number(meta.cursor) || 0)
      const cursor = events.length < previousCursor ? 0 : previousCursor
      if (events.length === cursor && !args.force) {
        const latest = latestReportFor(sessionId)
        return {
          ok: true,
          created: false,
          unchanged: true,
          reason: latest === null ? '还没有新的可总结进展' : '自上次报告后没有新进展，保留上一份报告',
          sessionId,
          report: latest,
          session: sessionSummary(sessionId),
        }
      }
      let slice = events.slice(cursor)
      let reportFromCursor = cursor
      if (args.force && slice.length === 0) {
        // 强制重生成且无新事件时，用最近的有界窗口重做一份完整摘要。
        slice = events.slice(-DEFAULT_MAX_EVENTS)
        reportFromCursor = Math.max(0, events.length - slice.length)
      }
      const digest = extractSessionProgress(slice, { maxEvents: DEFAULT_MAX_EVENTS, maxTextChars: DEFAULT_MAX_TEXT_CHARS })
      const state = sessions[sessionId] ?? {
        cursor: 0,
        title: '',
        cwd: '',
        lastEventAt: 0,
        lastReportAt: 0,
        lastAutoAt: 0,
        eventCount: 0,
      }
      sessions[sessionId] = state
      state.cursor = events.length
      state.eventCount = events.length
      state.lastEventAt = Math.max(Number(state.lastEventAt) || 0, Date.now())
      if (typeof meta.title === 'string' && meta.title !== '') state.title = meta.title
      if (typeof meta.cwd === 'string' && meta.cwd !== '') state.cwd = meta.cwd
      if (!digest.hasProgress) {
        schedulePersist()
        return {
          ok: true,
          created: false,
          unchanged: true,
          reason: '这段窗口里只有回合边界或未知事件，还没有可读的助手进展',
          sessionId,
          session: sessionSummary(sessionId),
        }
      }
      const now = Date.now()
      const generatedAt = new Date(now).toISOString()
      const trigger = args.trigger === 'auto' ? 'auto' : (args.trigger === 'tool' ? 'tool' : 'manual')
      const rule = buildRuleReport({ sessionId, meta: { title: state.title, cwd: state.cwd }, digest, generatedAt, trigger })
      let composed = { ...rule, source: 'rules', model: '', fallbackReason: '' }
      const mode = requestedMode(args.mode)
      if (mode !== 'rules') {
        const selection = modelSelection()
        const prompt = buildTimelinePrompt({ sessionId, meta: { title: state.title, cwd: state.cwd }, digest })
        const timeoutSeconds = Math.max(3, Math.min(120, Number(cfg.timelineReportTimeoutSeconds) || DEFAULT_TIMELINE_MODEL_TIMEOUT_SECONDS))
        const result = await summarizeWithModel({
          llm: ctx?.get?.('llm'),
          selection,
          prompt,
          timeoutMs: timeoutSeconds * 1000,
        })
        if (result.ok === true) {
          composed = {
            ...rule,
            title: result.parsed.title !== '' ? result.parsed.title : rule.title,
            summary: result.parsed.summary,
            progress: result.parsed.progress,
            nextSteps: result.parsed.nextSteps,
            source: 'model',
            model: selection.provider + '/' + selection.model,
            fallbackReason: '',
          }
        } else {
          composed.fallbackReason = fallbackReasonMessage(result.reason)
        }
      }
      const report = {
        id: 'tlr-' + randomUUID(),
        sessionId,
        title: composed.title,
        summary: composed.summary,
        progress: composed.progress,
        nextSteps: composed.nextSteps,
        source: composed.source,
        model: composed.model ?? '',
        fallbackReason: composed.fallbackReason ?? '',
        trigger,
        generatedAt,
        fromCursor: reportFromCursor,
        toCursor: events.length,
        window: {
          eventsScanned: digest.scanned,
          assistantMessages: digest.assistantMessages,
          assistantTexts: digest.textCount,
          toolCalls: digest.toolCalls,
          toolErrors: digest.toolErrors.length,
        },
      }
      report.text = renderTimelineReport(report)
      reports.unshift(report)
      if (reports.length > maxStored) reports = reports.slice(0, maxStored)
      state.lastReportAt = now
      if (trigger === 'auto') state.lastAutoAt = now
      schedulePersist()
      return { ok: true, created: true, unchanged: false, report, session: sessionSummary(sessionId) }
    } finally {
      generating.delete(sessionId)
    }
  }

  function overview(input = {}) {
    const limit = Math.max(1, Math.min(50, Number(input.limit) || 10))
    const filter = typeof input.sessionId === 'string' && input.sessionId.trim() !== '' ? input.sessionId.trim() : ''
    const filtered = filter === '' ? reports : reports.filter((report) => report.sessionId === filter)
    const sliced = filtered.slice(0, limit)
    return {
      ok: true,
      version: TIMELINE_REPORT_VERSION,
      reports: sliced,
      latest: sliced[0] ?? null,
      sessions: listSessions().filter((entry) => filter === '' || entry.sessionId === filter),
      summary: sliced.length === 0 ? '还没有时间线报告' : '最近 ' + sliced.length + ' 份时间线报告',
    }
  }

  function latest(input = {}) {
    const filter = typeof input.sessionId === 'string' && input.sessionId.trim() !== '' ? input.sessionId.trim() : ''
    const report = filter === '' ? (reports[0] ?? null) : latestReportFor(filter)
    return report === null
      ? { ok: true, report: null, reason: filter === '' ? '还没有时间线报告' : '这个会话还没有时间线报告' }
      : { ok: true, report }
  }

  async function autoTick() {
    if (disposed || cfg.timelineReportAuto === false) return { ok: true, generated: 0 }
    const intervalMinutes = Math.max(1, Math.min(24 * 60, Number(cfg.timelineReportMinutes) || 30))
    const minNewEvents = Math.max(1, Math.min(200, Number(cfg.timelineMinNewEvents) || 8))
    const now = Date.now()
    let generated = 0
    for (const id of await discoverSessionIds()) {
      if (disposed) break
      const events = getEvents(id)
      if (events.length === 0) continue
      const state = sessions[id] ?? { cursor: 0, lastAutoAt: 0 }
      const cursor = events.length < (Number(state.cursor) || 0) ? 0 : (Number(state.cursor) || 0)
      if (events.length - cursor < minNewEvents) continue
      const lastAutoAt = Number(state.lastAutoAt) || 0
      if (lastAutoAt > 0 && now - lastAutoAt < intervalMinutes * 60 * 1000) continue
      const result = await generate({ sessionId: id, trigger: 'auto' })
      if (result.created === true) generated += 1
    }
    return { ok: true, generated }
  }

  async function flush() {
    await pendingWrite
  }

  async function dispose() {
    disposed = true
    try {
      if (typeof offEvents === 'function') offEvents()
    } catch {
      // 清理监听失败不影响卸载。
    }
    await pendingWrite
  }

  const timer = (() => {
    if (cfg.timelineReportsEnabled === false) return null
    const checkSeconds = Math.max(5, Math.min(3600, Number(cfg.timelineReportCheckSeconds) || 60))
    const handle = setInterval(() => {
      autoTick().catch(() => {})
    }, checkSeconds * 1000)
    if (typeof handle.unref === 'function') handle.unref()
    return handle
  })()

  // 把关闭定时器的清理并进 dispose：调用方只需 await manager.dispose()。
  const disposeAll = async () => {
    if (timer !== null) clearInterval(timer)
    await dispose()
  }

  return {
    generate,
    overview,
    latest,
    autoTick,
    listSessions,
    flush,
    dispose: disposeAll,
    // 测试/管理端只读状态
    sessionIds: () => discoverSessionIds(),
    _recordEvent: (session, event) => recordEvent(session, event),
  }
}

export { stamp, safeIso }
