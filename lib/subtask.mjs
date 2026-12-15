/**
 * 小宝 · 按卡启动标准模式子任务并监管
 *
 * 一个工具面（bao_subtask）背后是这一套状态机：
 *   start   → 按卡创建 standard 预设有会话（可写），下发任务内容，监听 turn/end
 *   status  → 读取运行状态 / 截止时间 / 审核状态 / 卡片状态
 *   output  → 读取实时输出（最新汇报 + 最近工具活动 + 自动提取的证据）
 *   correct → 追加纠正评论到卡；执行中通过 agent.steer 实时送达，否则留到 rerun
 *   pause   → cancel 执行/审核会话并回写评论
 *   rerun   → 携带上一次输出、证据、纠正与审核意见，新开会话重跑
 *   review  → 由独立审核会话（默认只读 bao 预设）检查实际产物并给出 REVIEW: PASS/CHANGES
 *   accept  → 仅当用户明确授权小宝做交付验收时可用（需 authorizedByUser + 原话）
 *
 * 审核闭环的硬约束：
 *   - 通过（卡片移入 done）只有两条路：独立审核会话判定 PASS，或用户明确授权后的 accept。
 *   - 执行会话自己的输出绝不当作审核结论；审核会话 id 与执行会话 id 必须不同。
 */

import { randomUUID } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { dirname, resolve as resolvePath } from 'node:path'

import { resolveBackend } from './backend.mjs'

export const DEFAULT_TIMEOUT_MINUTES = 30
export const MAX_TIMEOUT_MS = 24 * 60 * 60 * 1000
export const DEFAULT_REVIEW_TIMEOUT_MINUTES = 15
export const MAX_REVIEW_TIMEOUT_MS = 6 * 60 * 60 * 1000
export const STANDARD_MODE = 'standard'

const ACTIVE_STATUSES = ['starting', 'running']
const WAITING_REVIEW_STATUSES = ['awaiting_review', 'review_error']
const RERUNNABLE_STATUSES = ['paused', 'timed_out', 'failed', 'changes_requested', 'review_error', 'awaiting_review', 'interrupted']
const ACCEPTABLE_STATUSES = ['awaiting_review', 'changes_requested', 'review_error', 'passed']

const MARKER = {
  result: (run) => '<!-- bao:subtask-result run=' + run.runId + ' attempt=' + run.attempt + ' -->',
  correction: (run) => '<!-- bao:subtask-correction run=' + run.runId + ' attempt=' + run.attempt + ' -->',
  pause: (run) => '<!-- bao:subtask-pause run=' + run.runId + ' attempt=' + run.attempt + ' -->',
  timeout: (run) => '<!-- bao:subtask-timeout run=' + run.runId + ' attempt=' + run.attempt + ' -->',
  review: (run) => '<!-- bao:subtask-review run=' + run.runId + ' attempt=' + run.attempt + ' -->',
  reviewError: (run) => '<!-- bao:subtask-review-error run=' + run.runId + ' attempt=' + run.attempt + ' -->',
  accept: (run) => '<!-- bao:subtask-accept run=' + run.runId + ' attempt=' + run.attempt + ' -->',
}

function errMsg(error) {
  return error instanceof Error ? error.message : String(error)
}

function truncate(text, max) {
  const value = String(text ?? '')
  if (value.length <= max) return value
  return value.slice(0, Math.max(0, max - 1)) + '…'
}

function formatDuration(ms) {
  const total = Math.max(0, Math.round(Number(ms) / 1000))
  if (total < 60) return total + ' 秒'
  const minutes = Math.floor(total / 60)
  const seconds = total % 60
  if (minutes < 60) return seconds === 0 ? minutes + ' 分钟' : minutes + ' 分 ' + seconds + ' 秒'
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return rest === 0 ? hours + ' 小时' : hours + ' 小时 ' + rest + ' 分'
}

function iso(ms) {
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null
}

function parseMaybeJson(value) {
  if (typeof value !== 'string') return value
  try {
    return JSON.parse(value)
  } catch {
    return value
  }
}

function summarizeArgs(args) {
  if (typeof args === 'string') return truncate(args.replace(/\s+/g, ' '), 200)
  try {
    return truncate(JSON.stringify(args ?? {}), 200)
  } catch {
    return truncate(String(args), 200)
  }
}

function extractMessageText(message) {
  const content = message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => (block && block.type === 'text' && typeof block.text === 'string' ? block.text : ''))
    .filter((text) => text !== '')
    .join('\n')
}

function dedupe(list) {
  return Array.from(new Set(list.filter((item) => typeof item === 'string' && item.trim() !== '')))
}

function collectCallEvidence(name, args, files, commands) {
  if (args === null || typeof args !== 'object') return
  const lower = String(name ?? '').toLowerCase()
  if (/(shell|bash|exec|command|terminal|pwsh|powershell|run)/.test(lower)) {
    const command = args.command ?? args.cmd ?? args.script
    if (typeof command === 'string' && command.trim() !== '') commands.push(truncate(command.trim(), 300))
  }
  if (/(write|edit|patch|apply|create|delete|move|rename|mkdir|save)/.test(lower)) {
    for (const key of ['file_path', 'filePath', 'path', 'file', 'filename', 'target']) {
      const value = args[key]
      if (typeof value === 'string' && value.trim() !== '') files.push(value.trim())
    }
  }
}

/**
 * 从会话事件日志提取汇报与证据。只依赖事件结构，不依赖模型自述：
 *   assistant/message → 文本块（最新一条非空文本即最终汇报）+ tool-call 块（name/arguments）
 *   tool/result       → isError 与错误摘要
 *   turn/end          → reason（completed / max-tokens / error / aborted / blocked）
 */
export function digestTranscript(events) {
  const list = Array.isArray(events) ? events : []
  const texts = []
  const toolCalls = []
  const toolErrors = []
  const tools = {}
  const files = []
  const commands = []
  const callNames = new Map()
  let toolResultCount = 0
  let lastAssistantText = ''
  let lastTurnEnd = null

  for (const event of list) {
    if (event === null || typeof event !== 'object') continue
    if (event.type === 'assistant/message') {
      const content = event.data?.message?.content
      if (!Array.isArray(content)) continue
      const textParts = []
      for (const block of content) {
        if (block === null || typeof block !== 'object') continue
        if (block.type === 'text' && typeof block.text === 'string') {
          textParts.push(block.text)
        } else if (block.type === 'tool-call') {
          const name = String(block.name ?? 'unknown')
          const args = parseMaybeJson(block.arguments)
          toolCalls.push({ id: block.id ?? null, name, args })
          if (block.id !== undefined) callNames.set(block.id, name)
          tools[name] = (Number(tools[name]) || 0) + 1
          collectCallEvidence(name, args, files, commands)
        }
      }
      const joined = textParts.join('\n').trim()
      if (joined !== '') {
        texts.push(joined)
        lastAssistantText = joined
      }
    } else if (event.type === 'tool/result') {
      toolResultCount += 1
      const message = event.data?.message
      if (message?.isError === true) {
        const name = callNames.get(message.toolCallId) ?? 'tool'
        toolErrors.push({ tool: name, message: truncate(extractMessageText(message), 400) })
      }
    } else if (event.type === 'turn/end') {
      lastTurnEnd = event.data?.reason ?? null
    }
  }

  return {
    texts,
    finalText: lastAssistantText,
    toolCalls: toolCalls.map((call) => ({ id: call.id, name: call.name, summary: summarizeArgs(call.args) })),
    toolErrors,
    toolResultCount,
    tools,
    files: dedupe(files),
    commands: dedupe(commands),
    turnEndReason: lastTurnEnd,
  }
}

/** 把事件里的 turn/end reason 翻成人话。 */
export function describeTurnEnd(reason) {
  if (reason === null || typeof reason !== 'object') return 'completed'
  const kind = String(reason.kind ?? 'completed')
  if (kind === 'completed') return 'completed'
  if (kind === 'max-tokens') return 'max-tokens（输出达到上限被截断）'
  if (kind === 'error') {
    const message = reason.error?.message ?? reason.message ?? '未知错误'
    return 'error：' + truncate(String(message), 300)
  }
  if (kind === 'aborted') {
    const cancelKind = reason.reason?.kind ?? 'unknown'
    const cancelReason = reason.reason?.reason
    return 'aborted（取消原因：' + cancelKind + (cancelReason ? ' · ' + truncate(String(cancelReason), 200) : '') + '）'
  }
  if (kind === 'blocked') return 'blocked'
  return kind
}

/**
 * 解析独立审核会话的结论。要求输出最后给出明确的 `REVIEW: PASS` 或 `REVIEW: CHANGES`，
 * 多处出现时以最后一处为准；没有明确结论返回 null（绝不默认通过）。
 */
export function parseReviewVerdict(text) {
  const matches = [...String(text ?? '').matchAll(/REVIEW\s*[:：]\s*(PASS|CHANGES)\b/gi)]
  if (matches.length === 0) return null
  const value = matches[matches.length - 1][1].toUpperCase()
  return value === 'PASS' ? 'pass' : 'changes'
}

function phaseOf(status) {
  if (ACTIVE_STATUSES.includes(status)) return 'worker'
  if (status === 'reviewing') return 'review'
  if (WAITING_REVIEW_STATUSES.includes(status)) return 'review'
  if (status === 'passed' || status === 'accepted') return 'done'
  return 'idle'
}

function extractEvidenceLines(digest) {
  const lines = []
  const toolNames = Object.entries(digest?.tools ?? {}).map(([name, count]) => name + '×' + count).join('、')
  lines.push('- 工具调用：' + (digest?.toolCalls?.length ?? 0) + ' 次' + (toolNames === '' ? '' : '（' + toolNames + '）'))
  lines.push('- 工具结果：' + (digest?.toolResultCount ?? 0) + ' 条，失败 ' + (digest?.toolErrors?.length ?? 0) + ' 条')
  if ((digest?.files ?? []).length > 0) {
    lines.push('- 涉及写入/改动的文件：')
    for (const file of digest.files.slice(0, 15)) lines.push('  - `' + file + '`')
  } else {
    lines.push('- 涉及写入/改动的文件：未从工具调用参数中识别到（请以最终汇报和会话日志为准）')
  }
  if ((digest?.commands ?? []).length > 0) {
    lines.push('- 执行/验证命令（节选）：')
    for (const command of digest.commands.slice(0, 10)) lines.push('  - `' + truncate(command.replace(/\s+/g, ' '), 180) + '`')
  }
  if ((digest?.toolErrors ?? []).length > 0) {
    lines.push('- 工具失败（前 5 条）：')
    for (const item of digest.toolErrors.slice(0, 5)) lines.push('  - ' + item.tool + '：' + truncate(item.message.replace(/\s+/g, ' '), 200))
  }
  const recent = (digest?.toolCalls ?? []).slice(-8)
  if (recent.length > 0) {
    lines.push('- 最近工具调用：')
    for (const call of recent) lines.push('  - ' + call.name + ' ' + call.summary)
  }
  return lines
}

function normalizeMode(mode) {
  const raw = String(mode ?? STANDARD_MODE).trim().toLowerCase()
  if (raw === STANDARD_MODE || raw === 'writable' || raw === '可写' || raw === '标准') return STANDARD_MODE
  throw new Error('mode 仅支持 standard（标准模式，可写）；收到：' + String(mode))
}

function resolveTimeoutMs(args, fallbackMs) {
  const rawSeconds = args?.timeoutSeconds
  if (rawSeconds !== undefined && rawSeconds !== null && String(rawSeconds).trim() !== '') {
    const seconds = Number(rawSeconds)
    if (!Number.isFinite(seconds) || seconds <= 0) throw new Error('timeoutSeconds 必须是正数')
    return Math.min(Math.round(seconds * 1000), MAX_TIMEOUT_MS)
  }
  const rawMinutes = args?.timeoutMinutes
  if (rawMinutes !== undefined && rawMinutes !== null && String(rawMinutes).trim() !== '') {
    const minutes = Number(rawMinutes)
    if (!Number.isFinite(minutes) || minutes <= 0) throw new Error('timeoutMinutes 必须是正数')
    return Math.min(Math.round(minutes * 60 * 1000), MAX_TIMEOUT_MS)
  }
  return fallbackMs
}

function buildWorkerPrompt({ task, project, cwd, runId, attempt, extra, corrections, previous }) {
  const lines = []
  lines.push('你是「小宝」按任务卡启动的标准模式（standard，可写）执行子任务。')
  lines.push('')
  lines.push('## 任务卡')
  lines.push('- 卡号：' + (task.identifier ?? task.id) + '（卡片 id：' + task.id + '）')
  lines.push('- 标题：' + String(task.title ?? ''))
  lines.push('- 项目：' + (project?.name ?? task.projectId ?? ''))
  lines.push('- 工作目录：' + cwd)
  lines.push('- 运行：' + runId + ' · 第 ' + attempt + ' 次尝试')
  lines.push('')
  lines.push('### 卡片内容 / 验收标准')
  const description = String(task.description ?? '').trim()
  lines.push(description === '' ? '（卡片没有描述；请按标题完成，并在最终回复里给出可核对的验证证据。）' : truncate(description, 10000))
  if (typeof extra === 'string' && extra.trim() !== '') {
    lines.push('')
    lines.push('### 本次启动补充')
    lines.push(extra.trim())
  }
  if (Array.isArray(corrections) && corrections.length > 0) {
    lines.push('')
    lines.push('### 监管纠正（必须逐条落实）')
    for (const item of corrections) lines.push('- ' + truncate(String(item.text ?? ''), 1000))
  }
  if (previous !== undefined && previous !== null) {
    lines.push('')
    lines.push('## 上一次尝试的结果与证据（重跑时提供，避免重复踩坑）')
    lines.push('- 上一次运行：' + previous.runId + '（status: ' + previous.status + '）')
    if (previous.error) lines.push('- 上一次结束原因：' + truncate(String(previous.error), 500))
    const prevText = String(previous.workerDigest?.finalText ?? previous.output ?? '').trim()
    lines.push(prevText === '' ? '- 上一次最终汇报：（无）' : '- 上一次最终汇报：\n' + truncate(prevText, 4000))
    const prevEvidence = extractEvidenceLines(previous.workerDigest ?? {})
    lines.push('- 上一次证据：')
    lines.push(...prevEvidence.map((line) => '  ' + line))
    if (previous.review?.verdict === 'changes') {
      lines.push('- 独立审核退回意见：\n' + truncate(String(previous.review.text ?? ''), 4000))
    }
  }
  lines.push('')
  lines.push('## 执行纪律')
  lines.push('1. 只在以上工作目录内完成这张卡要求的改动，不要越界处理其他任务。')
  lines.push('2. 看板卡片由小宝回写：不要修改卡片状态，不要自行判定通过，也不要把卡标 done。')
  lines.push('3. 完成后用最终回复汇报：做了什么改动、执行过的验证命令与结果、可核对的证据（文件路径 / 输出摘要）、遗留问题。证据必须真实，不得编造。')
  lines.push('4. 如遇无法继续的阻塞，直接说明原因和所需信息，不要假装完成。')
  return lines.join('\n')
}

function buildReviewerPrompt(run) {
  const lines = []
  lines.push('你是独立审核会话：只做审核，不是执行者。')
  lines.push('')
  lines.push('## 待审核任务卡')
  lines.push('- 卡号：' + (run.taskIdentifier ?? run.taskId) + '（卡片 id：' + run.taskId + '）')
  lines.push('- 标题：' + run.taskTitle)
  lines.push('- 工作目录：' + run.cwd)
  lines.push('')
  lines.push('### 卡片内容 / 验收标准')
  const description = String(run.workerPromptCard ?? '').trim()
  lines.push(description === '' ? '（卡片没有描述；按标题与执行者汇报核对）' : truncate(description, 10000))
  lines.push('')
  lines.push('## 执行会话（已结束）')
  lines.push('- 执行会话 id：' + (run.sessionId ?? '') + '（审核会话 id 必须与之不同；当前是独立新会话）')
  lines.push('- 运行：' + run.runId + ' · 第 ' + run.attempt + ' 次尝试')
  lines.push('')
  lines.push('### 执行者最终汇报')
  lines.push(String(run.workerDigest?.finalText ?? run.output ?? '').trim() === ''
    ? '（执行者没有最终文本汇报）'
    : truncate(String(run.workerDigest?.finalText ?? run.output ?? ''), 6000))
  lines.push('')
  lines.push('### 自动提取的证据')
  lines.push(...extractEvidenceLines(run.workerDigest ?? {}))
  if (Array.isArray(run.corrections) && run.corrections.length > 0) {
    lines.push('')
    lines.push('## 小宝此前追加的纠正')
    for (const item of run.corrections) lines.push('- ' + truncate(String(item.text ?? ''), 1000))
  }
  lines.push('')
  lines.push('## 审核要求')
  lines.push('1. 只读审查：不得修改任何文件，不得改看板状态，不得调用任何会启动/修改任务的工具。')
  lines.push('2. 独立核对：对照上面卡片的验收标准，亲自查看工作目录里的实际改动 / 产物 / 测试结果；不要只听执行者自述。')
  lines.push('3. 检查是否越界、是否漏项、证据是否足以支撑验收。')
  lines.push('4. 最后一行必须单独给出明确结论，二选一：`REVIEW: PASS` 或 `REVIEW: CHANGES`。')
  lines.push('5. 如果是 CHANGES，在结论前用条目列出必须修正的问题；不要给出含糊结论。')
  return lines.join('\n')
}

function renderResultComment(run, digest, outcome) {
  const label = outcome === 'completed' ? '执行完成，等待审核' : (outcome === 'aborted' ? '执行被中止' : '执行失败')
  const lines = []
  lines.push(MARKER.result(run))
  lines.push('## 小宝 · 标准模式子任务结果（attempt ' + run.attempt + ' · ' + label + '）')
  lines.push('')
  lines.push('- 卡片：' + (run.taskIdentifier ?? run.taskId))
  lines.push('- 运行：' + run.runId)
  lines.push('- 执行会话：' + (run.sessionId ?? '') + '（preset=' + run.preset + '，mode=' + run.mode + '）')
  lines.push('- 工作目录：' + run.cwd)
  lines.push('- 开始：' + (iso(run.startedAt) ?? '') + ' · 结束：' + new Date().toISOString())
  lines.push('- 耗时：' + formatDuration(Date.now() - (run.startedAt ?? Date.now())) + ' / 超时上限 ' + formatDuration(run.timeoutMs))
  lines.push('- 结束原因：' + describeTurnEnd(digest?.turnEndReason ?? { kind: outcome }))
  lines.push('')
  lines.push('### 执行者汇报')
  const text = String(digest?.finalText ?? '').trim()
  lines.push(text === '' ? '（执行者没有最终文本汇报；请查看会话日志或让其重跑）' : truncate(text, 8000))
  lines.push('')
  lines.push('### 证据（自动从会话日志提取）')
  lines.push(...extractEvidenceLines(digest ?? {}))
  if ((run.warnings ?? []).length > 0) {
    lines.push('')
    lines.push('### 小宝提示')
    for (const warning of run.warnings.slice(-5)) lines.push('- ' + warning)
  }
  lines.push('')
  lines.push(outcome === 'completed'
    ? '> 执行者不自行判定通过。审核闭环：由独立审核会话判定（REVIEW: PASS / CHANGES），或在用户明确授权后由小宝做交付验收。'
    : '> 本次未成功结束。可直接 correct（纠正后 rerun）或 pause。')
  return lines.join('\n')
}

function renderPauseComment(run, reason) {
  const lines = []
  lines.push(MARKER.pause(run))
  lines.push('## 小宝 · 子任务已暂停（attempt ' + run.attempt + '）')
  lines.push('')
  lines.push('- 卡片：' + (run.taskIdentifier ?? run.taskId) + ' · 运行：' + run.runId)
  lines.push('- 原状态：' + (run.statusBeforePause ?? 'running') + ' · 暂停时间：' + new Date().toISOString())
  if (String(reason ?? '').trim() !== '') lines.push('- 原因：' + String(reason).trim())
  const text = String(run.workerDigest?.finalText ?? run.output ?? '').trim()
  if (text !== '') {
    lines.push('')
    lines.push('### 暂停前最新输出')
    lines.push(truncate(text, 3000))
  }
  lines.push('')
  lines.push('> 可追加纠正评论后用 rerun 重跑；重跑会携带暂停前的输出与纠正。')
  return lines.join('\n')
}

function renderTimeoutComment(run, digest) {
  const lines = []
  lines.push(MARKER.timeout(run))
  lines.push('## 小宝 · 子任务超时已暂停（attempt ' + run.attempt + '）')
  lines.push('')
  lines.push('- 卡片：' + (run.taskIdentifier ?? run.taskId) + ' · 运行：' + run.runId)
  lines.push('- 超时上限：' + formatDuration(run.timeoutMs) + ' · 已自动 cancel 执行会话')
  if (String(run.corrections?.slice(-1)?.[0]?.text ?? '').trim() !== '') {
    lines.push('- 监管最近纠正：' + truncate(run.corrections[run.corrections.length - 1].text, 800))
  }
  lines.push('')
  lines.push('### 超时前最新输出')
  const text = String(digest?.finalText ?? run.output ?? '').trim()
  lines.push(text === '' ? '（暂无最终汇报；请查看会话日志）' : truncate(text, 4000))
  lines.push('')
  lines.push('### 证据（自动从会话日志提取）')
  lines.push(...extractEvidenceLines(digest ?? {}))
  lines.push('')
  lines.push('> 纠正建议：请收敛范围、先跑最小验证并汇报证据，然后在超时上限内重跑。可直接 correct 后 rerun。')
  return lines.join('\n')
}

function renderCorrectionComment(run, text) {
  const lines = []
  lines.push(MARKER.correction(run))
  lines.push('## 小宝 · 子任务纠正（attempt ' + run.attempt + '）')
  lines.push('')
  lines.push('- 卡片：' + (run.taskIdentifier ?? run.taskId) + ' · 运行：' + run.runId)
  lines.push('- 时间：' + new Date().toISOString())
  lines.push('')
  lines.push(String(text).trim())
  return lines.join('\n')
}

function renderReviewComment(run, verdict, text) {
  const lines = []
  lines.push(MARKER.review(run))
  lines.push('## 小宝 · 独立审核结论：' + (verdict === 'pass' ? '通过（PASS）' : '退回修改（CHANGES）'))
  lines.push('')
  lines.push('- 卡片：' + (run.taskIdentifier ?? run.taskId) + ' · 运行：' + run.runId + ' · attempt ' + run.attempt)
  lines.push('- 执行会话：' + (run.sessionId ?? '') + ' · 审核会话：' + (run.review?.sessionId ?? '') + (run.review?.sessionId === run.sessionId ? '（异常：与执行会话相同）' : '（独立会话）'))
  lines.push('- 审核预设：' + (run.review?.preset ?? '') + ' · 自动发起：' + (run.review?.auto === true ? '是' : '否'))
  lines.push('- 时间：' + new Date().toISOString())
  lines.push('')
  lines.push('### 审核意见')
  lines.push(truncate(String(text ?? '').trim() || '（审核会话没有文本意见）', 6000))
  lines.push('')
  lines.push(verdict === 'pass'
    ? '> 独立审核通过，卡片移到 done。'
    : '> 独立审核退回，卡片回到 in_progress；可补充纠正后用 rerun 重跑。')
  return lines.join('\n')
}

function renderReviewErrorComment(run, error) {
  const lines = []
  lines.push(MARKER.reviewError(run))
  lines.push('## 小宝 · 独立审核未完成（需要关注）')
  lines.push('')
  lines.push('- 卡片：' + (run.taskIdentifier ?? run.taskId) + ' · 运行：' + run.runId + ' · attempt ' + run.attempt)
  lines.push('- 执行会话：' + (run.sessionId ?? '') + (run.review?.sessionId ? ' · 审核会话：' + run.review.sessionId : ''))
  lines.push('- 原因：' + truncate(String(error ?? run.error ?? '未知'), 800))
  lines.push('- 时间：' + new Date().toISOString())
  lines.push('')
  if (run.review?.text) {
    lines.push('### 审核会话最后输出')
    lines.push(truncate(run.review.text, 3000))
    lines.push('')
  }
  lines.push('> 未经独立审核通过，也未获用户明确授权小宝验收：卡片不会进入 done。可重新发起 review，或用户明确授权后用 accept。')
  return lines.join('\n')
}

function renderAcceptComment(run, auth) {
  const lines = []
  lines.push(MARKER.accept(run))
  lines.push('## 小宝 · 交付验收（用户明确授权）')
  lines.push('')
  lines.push('- 卡片：' + (run.taskIdentifier ?? run.taskId) + ' · 运行：' + run.runId + ' · attempt ' + run.attempt)
  lines.push('- 验收方式：用户明确授权小宝做交付验收（authorizedByUser=true）')
  lines.push('- 用户授权原话：' + truncate(String(auth.authorization ?? ''), 1000))
  lines.push('- 验收前状态：' + auth.statusBefore + ' · 此前独立审核结论：' + (auth.reviewVerdictBefore ?? '无'))
  lines.push('- 验收时间：' + new Date().toISOString())
  lines.push('')
  lines.push('### 执行者汇报')
  lines.push(truncate(String(run.workerDigest?.finalText ?? run.output ?? '').trim() || '（无）', 6000))
  lines.push('')
  lines.push('### 证据（自动从会话日志提取）')
  lines.push(...extractEvidenceLines(run.workerDigest ?? {}))
  lines.push('')
  lines.push('> 本次验收依据用户明确授权，已将卡片移到 done。')
  return lines.join('\n')
}

function mergeDigest(previous, next) {
  if (previous === undefined || previous === null) return next
  if (next === undefined || next === null) return previous
  return {
    ...next,
    texts: next.texts.length > 0 ? next.texts : previous.texts,
    finalText: next.finalText !== '' ? next.finalText : previous.finalText,
    turnEndReason: next.turnEndReason ?? previous.turnEndReason,
  }
}

/**
 * @param {object} options
 * @param {object} options.ctx       Cordis context（用于读取 agents / agentPresets / sessions 服务）
 * @param {object} options.cfg       dsh-bao 配置（apiBase / backend / wipLimit 等）
 * @param {() => object} [options.getAgentOptions] 默认模型选择（与小宝汇报会话共用）
 * @param {(change: object) => void} [options.onChange] 运行状态变化回调（starting 之后的每次跳变；用于 IM 通知）
 * @param {string} [options.storageFile] 运行记录落盘路径（JSON）；设置后重启/重载可恢复「中断」的运行
 */
export function createSubtaskManager({ ctx, cfg, getAgentOptions, onChange, storageFile }) {
  const runs = new Map()
  const runsByTask = new Map()
  let disposed = false
  let polling = false
  const emitted = new Map()
  let persistChain = Promise.resolve()
  const pollMs = Math.max(10, Number(cfg?.subtaskPollMs) || 1000)
  const defaultReviewTimeoutMs = (() => {
    const configuredMs = Number(cfg?.subtaskReviewTimeoutMs)
    if (Number.isFinite(configuredMs) && configuredMs > 0) return Math.min(configuredMs, MAX_REVIEW_TIMEOUT_MS)
    const minutes = Number(cfg?.subtaskReviewTimeoutMinutes)
    if (Number.isFinite(minutes) && minutes > 0) return Math.min(minutes * 60 * 1000, MAX_REVIEW_TIMEOUT_MS)
    return DEFAULT_REVIEW_TIMEOUT_MINUTES * 60 * 1000
  })()

  function serializeRun(run) {
    const review = run.review
    return {
      runId: run.runId,
      taskId: run.taskId,
      taskIdentifier: run.taskIdentifier,
      taskTitle: run.taskTitle,
      projectId: run.projectId ?? null,
      projectName: run.projectName ?? null,
      cwd: run.cwd,
      mode: run.mode,
      preset: run.preset,
      timeoutMs: run.timeoutMs,
      timeoutMinutes: run.timeoutMinutes,
      attempt: run.attempt,
      autoReview: run.autoReview === true,
      createdAt: run.createdAt,
      startedAt: run.startedAt ?? null,
      deadlineAt: run.deadlineAt ?? null,
      endedAt: run.endedAt ?? null,
      status: run.status,
      sessionId: run.sessionId ?? null,
      observedWorkerTurnEnds: run.observedWorkerTurnEnds ?? 0,
      observedReviewTurnEnds: run.observedReviewTurnEnds ?? 0,
      output: truncate(String(run.output ?? ''), 6000),
      workerDigest: run.workerDigest === null || run.workerDigest === undefined ? null : JSON.parse(JSON.stringify(run.workerDigest)),
      corrections: Array.isArray(run.corrections) ? run.corrections.map((item) => ({ at: item.at, text: String(item.text ?? ''), delivered: item.delivered ?? null })) : [],
      acceptance: run.acceptance ?? null,
      error: run.error ?? null,
      warnings: Array.isArray(run.warnings) ? run.warnings.slice(-8) : [],
      cardStatus: run.cardStatus ?? null,
      supersededBy: run.supersededBy ?? null,
      previousRunId: run.previousRunId ?? null,
      statusBeforePause: run.statusBeforePause ?? null,
      review: review === null || review === undefined ? null : {
        sessionId: review.sessionId ?? null,
        preset: review.preset ?? null,
        startedAt: review.startedAt ?? null,
        finishedAt: review.finishedAt ?? null,
        deadlineAt: review.deadlineAt ?? null,
        verdict: review.verdict ?? null,
        text: truncate(String(review.text ?? ''), 6000),
        error: review.error ?? null,
        auto: review.auto === true,
        timeoutMs: review.timeoutMs ?? null,
      },
    }
  }

  function schedulePersist() {
    if (typeof storageFile !== 'string' || storageFile.trim() === '') return
    const file = storageFile
    let snapshot
    try {
      snapshot = JSON.stringify({ version: 1, savedAt: new Date().toISOString(), runs: Array.from(runs.values()).slice(-50).map(serializeRun) }, null, 2)
    } catch {
      return
    }
    persistChain = persistChain.then(async () => {
      try {
        await mkdir(dirname(file), { recursive: true })
        const tmp = file + '.tmp-' + process.pid
        await writeFile(tmp, snapshot, 'utf8')
        await rename(tmp, file)
      } catch {
        // 运行记录持久化是尽力而为；写失败不影响状态机与通知。
      }
    })
  }

  function loadPersistedRuns() {
    if (typeof storageFile !== 'string' || storageFile.trim() === '') return
    let parsed
    try {
      parsed = JSON.parse(readFileSync(storageFile, 'utf8'))
    } catch {
      return
    }
    const saved = Array.isArray(parsed?.runs) ? parsed.runs : []
    for (const record of saved.slice(-50)) {
      if (record === null || typeof record !== 'object') continue
      if (typeof record.runId !== 'string' || record.runId === '' || typeof record.taskId !== 'string' || record.taskId === '') continue
      if (runs.has(record.runId)) continue
      const wasStatus = typeof record.status === 'string' && record.status !== '' ? record.status : 'paused'
      const active = wasStatus === 'starting' || wasStatus === 'running' || wasStatus === 'reviewing'
      const status = active ? 'interrupted' : wasStatus
      const reviewSaved = record.review !== null && typeof record.review === 'object' ? record.review : null
      const run = {
        runId: record.runId,
        taskId: record.taskId,
        taskIdentifier: record.taskIdentifier ?? record.taskId,
        taskTitle: String(record.taskTitle ?? ''),
        taskDescription: '',
        workerPromptCard: '',
        projectId: record.projectId ?? null,
        projectName: record.projectName ?? null,
        cwd: String(record.cwd ?? ''),
        mode: record.mode === STANDARD_MODE ? record.mode : STANDARD_MODE,
        preset: record.preset ?? record.mode ?? STANDARD_MODE,
        timeoutMs: Number.isFinite(record.timeoutMs) && record.timeoutMs > 0 ? record.timeoutMs : DEFAULT_TIMEOUT_MINUTES * 60 * 1000,
        timeoutMinutes: Number.isFinite(record.timeoutMinutes) ? record.timeoutMinutes : DEFAULT_TIMEOUT_MINUTES,
        attempt: Number.isFinite(record.attempt) && record.attempt > 0 ? record.attempt : 1,
        autoReview: record.autoReview !== false,
        createdAt: Number.isFinite(record.createdAt) ? record.createdAt : Date.now(),
        startedAt: Number.isFinite(record.startedAt) ? record.startedAt : null,
        deadlineAt: null,
        endedAt: Number.isFinite(record.endedAt) ? record.endedAt : (active ? Date.now() : null),
        status,
        sessionId: typeof record.sessionId === 'string' ? record.sessionId : null,
        handle: null,
        timer: null,
        reviewTimer: null,
        review: reviewSaved === null ? null : {
          sessionId: reviewSaved.sessionId ?? null,
          preset: reviewSaved.preset ?? null,
          handle: null,
          startedAt: reviewSaved.startedAt ?? null,
          finishedAt: reviewSaved.finishedAt ?? (active ? Date.now() : null),
          deadlineAt: null,
          verdict: reviewSaved.verdict ?? null,
          text: String(reviewSaved.text ?? ''),
          error: reviewSaved.error ?? (active && reviewSaved.verdict === null ? '执行被中断（插件重载 / DSH 重启或崩溃），审核未完成' : null),
          auto: reviewSaved.auto === true,
          timeoutMs: reviewSaved.timeoutMs ?? defaultReviewTimeoutMs,
        },
        observedWorkerTurnEnds: Number.isFinite(record.observedWorkerTurnEnds) ? record.observedWorkerTurnEnds : 0,
        observedReviewTurnEnds: Number.isFinite(record.observedReviewTurnEnds) ? record.observedReviewTurnEnds : 0,
        output: String(record.output ?? ''),
        workerDigest: record.workerDigest !== null && typeof record.workerDigest === 'object' ? record.workerDigest : null,
        corrections: Array.isArray(record.corrections) ? record.corrections.filter((item) => item !== null && typeof item === 'object').map((item) => ({ at: Number.isFinite(item.at) ? item.at : 0, text: String(item.text ?? ''), delivered: item.delivered ?? null })) : [],
        acceptance: record.acceptance ?? null,
        error: active ? '执行被中断（插件重载 / DSH 重启或崩溃），最后状态：' + wasStatus : (record.error ?? null),
        warnings: Array.isArray(record.warnings) ? record.warnings.slice(-8) : [],
        cardStatus: record.cardStatus ?? null,
        supersededBy: record.supersededBy ?? null,
        previousRunId: record.previousRunId ?? null,
        statusBeforePause: record.statusBeforePause ?? null,
      }
      runs.set(run.runId, run)
      const list = runsByTask.get(run.taskId) ?? []
      list.push(run.runId)
      runsByTask.set(run.taskId, list)
      // 恢复出来的记录只作为历史呈现，不触发「状态变化」通知。
      emitted.set(run.runId, run.status)
    }
  }

  loadPersistedRuns()

  function notifyChange(change) {
    if (typeof onChange !== 'function') return
    try {
      const result = onChange(change)
      if (result !== undefined && result !== null && typeof result.then === 'function') result.catch(() => {})
    } catch {
      // 通知回调不得影响状态机。
    }
  }

  /** 检测运行状态跳变：回调 onChange（IM 通知）并落盘。starting 本身不算跳变。 */
  function emitTransitions() {
    let changed = false
    for (const run of Array.from(runs.values())) {
      const previous = emitted.get(run.runId) ?? 'starting'
      if (previous === run.status) continue
      emitted.set(run.runId, run.status)
      changed = true
      notifyChange({
        runId: run.runId,
        taskId: run.taskId,
        taskIdentifier: run.taskIdentifier,
        taskTitle: run.taskTitle,
        projectName: run.projectName ?? null,
        status: run.status,
        previousStatus: previous,
        error: run.error ?? null,
        autoReview: run.autoReview === true,
        cardStatus: run.cardStatus ?? null,
        outputExcerpt: truncate(String(run.workerDigest?.finalText ?? run.output ?? ''), 500),
        review: run.review === null || run.review === undefined ? null : {
          verdict: run.review.verdict ?? null,
          error: run.review.error ?? null,
          textExcerpt: truncate(String(run.review.text ?? ''), 800),
        },
      })
    }
    if (changed) schedulePersist()
  }

  const pollTimer = setInterval(() => {
    pollAll().catch(() => {})
  }, pollMs)
  if (typeof pollTimer.unref === 'function') pollTimer.unref()

  function getEvents(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return []
    try {
      const session = ctx.get('sessions')?.get?.(sessionId)
      const events = session?.events
      return Array.isArray(events) ? events : []
    } catch {
      return []
    }
  }

  function requireSessionsService() {
    const sessions = ctx.get('sessions')
    if (sessions === undefined || sessions === null || typeof sessions.get !== 'function') {
      throw new Error('宿主未提供 sessions 服务，无法读取子任务状态与输出')
    }
  }

  function requireAgentsServices() {
    const agents = ctx.get('agents')
    if (agents === undefined || agents === null || typeof agents.create !== 'function') {
      throw new Error('宿主未提供 agents 服务，当前环境开不了标准模式子任务')
    }
    const presets = ctx.get('agentPresets')
    if (presets === undefined || presets === null || typeof presets.resolve !== 'function') {
      throw new Error('宿主未提供 agentPresets 服务，当前环境开不了标准模式子任务')
    }
    return { agents, presets }
  }

  function agentOptions() {
    if (typeof getAgentOptions !== 'function') return {}
    try {
      return getAgentOptions() ?? {}
    } catch {
      return {}
    }
  }

  async function resolveTask(ref) {
    const key = String(ref ?? '').trim()
    if (key === '') throw new Error('缺少卡号 task（卡片 id 或 identifier，例如 LOCAL-1 或卡片 id）')
    const backend = await resolveBackend(cfg)
    const board = await backend.fetchBoard()
    const tasks = Array.isArray(board?.tasks) ? board.tasks : []
    const lower = key.toLowerCase()
    const found = tasks.find((task) => task.id === key || task.identifier === key)
      ?? tasks.find((task) => String(task.identifier ?? '').toLowerCase() === lower)
    if (found === undefined) throw new Error('没找到卡「' + key + '」；请确认卡号（id 或 identifier）')
    let task = found
    try {
      task = await backend.getTask(found.id)
    } catch {
      task = found
    }
    const projects = Array.isArray(board?.projects) ? board.projects : []
    const project = projects.find((item) => item.id === task.projectId) ?? null
    return { task, project, backend }
  }

  function resolveCwd(args, project) {
    const requested = typeof args?.cwd === 'string' ? args.cwd.trim() : ''
    const raw = requested !== '' ? requested : String(project?.workspacePath ?? '').trim()
    if (raw === '') {
      throw new Error('缺少工作目录 cwd，且卡片所属项目没有 workspacePath；请显式传 cwd')
    }
    const cwd = resolvePath(raw)
    let stat
    try {
      stat = statSync(cwd)
    } catch {
      throw new Error('工作目录不存在或不可访问：' + cwd)
    }
    if (!stat.isDirectory()) throw new Error('工作目录不是文件夹：' + cwd)
    return cwd
  }

  function latestRunForTask(taskRef) {
    const key = String(taskRef ?? '').trim()
    if (key === '') return null
    const lower = key.toLowerCase()
    let best = null
    for (const run of runs.values()) {
      if (run.taskId === key || run.taskIdentifier === key || String(run.taskIdentifier ?? '').toLowerCase() === lower) {
        if (best === null || run.attempt > best.attempt || (run.attempt === best.attempt && run.createdAt > best.createdAt)) best = run
      }
    }
    return best
  }

  function findRun(args) {
    const runId = typeof args?.runId === 'string' ? args.runId.trim() : ''
    if (runId !== '') {
      const run = runs.get(runId)
      if (run === undefined) throw new Error('没找到子任务运行「' + runId + '」')
      return run
    }
    const taskRef = typeof args?.task === 'string' ? args.task.trim() : ''
    if (taskRef !== '') {
      const run = latestRunForTask(taskRef)
      if (run === null) throw new Error('这张卡还没有子任务记录：' + taskRef)
      return run
    }
    throw new Error('需要 runId 或 task（卡号）来定位子任务')
  }

  function summarize(run) {
    const now = Date.now()
    const elapsedMs = run.startedAt !== null && run.startedAt !== undefined ? (run.endedAt ?? now) - run.startedAt : 0
    return {
      runId: run.runId,
      taskId: run.taskId,
      taskIdentifier: run.taskIdentifier,
      taskTitle: run.taskTitle,
      projectId: run.projectId ?? null,
      projectName: run.projectName ?? null,
      mode: run.mode,
      preset: run.preset,
      cwd: run.cwd,
      attempt: run.attempt,
      status: run.status,
      phase: phaseOf(run.status),
      sessionId: run.sessionId ?? null,
      createdAt: iso(run.createdAt),
      startedAt: iso(run.startedAt),
      deadlineAt: iso(run.deadlineAt),
      endedAt: iso(run.endedAt),
      elapsedMs,
      timeoutMs: run.timeoutMs,
      timeoutMinutes: Math.round((run.timeoutMs / 60000) * 100) / 100,
      outputExcerpt: truncate(String(run.workerDigest?.finalText ?? run.output ?? ''), 1200),
      error: run.error ?? null,
      review: run.review === null || run.review === undefined ? null : {
        sessionId: run.review.sessionId,
        preset: run.review.preset,
        verdict: run.review.verdict ?? null,
        auto: run.review.auto === true,
        startedAt: iso(run.review.startedAt),
        finishedAt: iso(run.review.finishedAt),
        error: run.review.error ?? null,
        textExcerpt: truncate(String(run.review.text ?? ''), 1200),
      },
      acceptance: run.acceptance ?? null,
      corrections: run.corrections.map((item) => ({ at: iso(item.at), text: truncate(item.text, 500), delivered: item.delivered })),
      cardStatus: run.cardStatus ?? null,
      warnings: (run.warnings ?? []).slice(-8),
      canReview: WAITING_REVIEW_STATUSES.includes(run.status),
      canRerun: RERUNNABLE_STATUSES.includes(run.status),
      canAccept: ACCEPTABLE_STATUSES.includes(run.status),
      supersededBy: run.supersededBy ?? null,
    }
  }

  async function cardComment(run, body) {
    try {
      const backend = await resolveBackend(cfg)
      await backend.addComment(run.taskId, body)
      return true
    } catch (error) {
      run.warnings.push('评论写入失败：' + errMsg(error))
      return false
    }
  }

  async function cardMove(run, status) {
    try {
      const backend = await resolveBackend(cfg)
      const fresh = await backend.getTask(run.taskId)
      run.cardStatus = fresh.status ?? run.cardStatus
      if (fresh.status === status) {
        run.cardStatus = status
        return true
      }
      if (fresh.status === 'canceled') {
        run.warnings.push('卡片已 canceled，未变更为 ' + status)
        return false
      }
      if (fresh.status === 'done' && status !== 'done') {
        run.warnings.push('卡片已 done，未自动回退到 ' + status)
        return false
      }
      const moved = await backend.moveTask(run.taskId, fresh.version, status)
      const next = moved?.task ?? moved
      run.cardStatus = next?.status ?? status
      return true
    } catch (error) {
      run.warnings.push('卡片状态变更为 ' + status + ' 失败：' + errMsg(error))
      return false
    }
  }

  function clearWorkerTimer(run) {
    if (run.timer !== null && run.timer !== undefined) {
      clearTimeout(run.timer)
      run.timer = null
    }
  }

  function clearReviewTimer(run) {
    if (run.reviewTimer !== null && run.reviewTimer !== undefined) {
      clearTimeout(run.reviewTimer)
      run.reviewTimer = null
    }
  }

  function disposeHandleOf(handle) {
    if (handle === undefined || handle === null) return
    try {
      Promise.resolve(handle.dispose?.()).catch(() => {})
    } catch {
      // dispose 失败不影响会话日志与状态机，吞掉。
    }
  }

  function disposeWorkerHandle(run) {
    const handle = run.handle
    run.handle = null
    disposeHandleOf(handle)
  }

  function disposeReviewHandle(run) {
    const handle = run.review?.handle
    if (run.review !== undefined && run.review !== null) run.review.handle = null
    disposeHandleOf(handle)
  }

  function cancelAgent(handle, reason) {
    try {
      handle?.agent?.cancel?.({ kind: 'user', reason })
    } catch (error) {
      return errMsg(error)
    }
    return null
  }

  function newRunRecord({ task, project, cwd, timeoutMs, attempt, autoReview }) {
    const run = {
      runId: 'sub-' + randomUUID(),
      taskId: task.id,
      taskIdentifier: task.identifier ?? task.id,
      taskTitle: String(task.title ?? ''),
      taskDescription: String(task.description ?? ''),
      projectId: task.projectId ?? project?.id ?? null,
      projectName: project?.name ?? null,
      workerPromptCard: String(task.description ?? ''),
      cwd,
      mode: STANDARD_MODE,
      preset: STANDARD_MODE,
      timeoutMs,
      timeoutMinutes: Math.round((timeoutMs / 60000) * 100) / 100,
      attempt,
      autoReview: autoReview !== false,
      createdAt: Date.now(),
      startedAt: null,
      deadlineAt: null,
      endedAt: null,
      status: 'starting',
      sessionId: null,
      handle: null,
      timer: null,
      reviewTimer: null,
      review: null,
      observedWorkerTurnEnds: 0,
      observedReviewTurnEnds: 0,
      output: '',
      workerDigest: null,
      corrections: [],
      acceptance: null,
      error: null,
      warnings: [],
      cardStatus: task.status ?? null,
      supersededBy: null,
      previousRunId: null,
    }
    runs.set(run.runId, run)
    const list = runsByTask.get(run.taskId) ?? []
    list.push(run.runId)
    runsByTask.set(run.taskId, list)
    emitted.set(run.runId, 'starting')
    return run
  }

  function addCorrection(run, text, delivered) {
    run.corrections.push({ at: Date.now(), text: String(text).trim(), delivered })
    schedulePersist()
  }

  async function launchWorker(run, prompt) {
    const { agents, presets } = requireAgentsServices()
    let preset
    try {
      preset = await presets.resolve(STANDARD_MODE)
    } catch (error) {
      throw new Error('解析标准模式预设（standard）失败：' + errMsg(error))
    }
    if (preset === undefined || preset === null) {
      throw new Error('「标准模式」预设（standard）未注册：无法启动可写执行子任务')
    }
    const presetId = preset.id ?? STANDARD_MODE
    const sessionId = randomUUID()
    run.sessionId = sessionId
    let handle
    try {
      handle = await agents.create({
        sessionId,
        meta: { cwd: run.cwd, agentPreset: presetId },
        setup: async (agentCtx) => {
          await presets.mount(agentCtx, presetId)
        },
        agentOptions: agentOptions(),
      })
    } catch (error) {
      run.status = 'failed'
      run.error = '标准模式执行会话创建失败：' + errMsg(error)
      run.endedAt = Date.now()
      await cardComment(run, renderResultComment(run, digestTranscript([]), 'failed'))
      throw new Error(run.error)
    }
    run.handle = handle
    run.startedAt = Date.now()
    run.status = 'running'
    await cardMove(run, 'in_progress')
    try {
      handle.agent.followup({
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: prompt }],
        source: { kind: 'user' },
      })
    } catch (error) {
      clearWorkerTimer(run)
      run.status = 'failed'
      run.error = '子任务消息没发出去：' + errMsg(error)
      run.endedAt = Date.now()
      disposeWorkerHandle(run)
      await cardComment(run, renderResultComment(run, digestTranscript(getEvents(run.sessionId)), 'failed'))
      throw new Error(run.error)
    }
    run.deadlineAt = Date.now() + run.timeoutMs
    clearWorkerTimer(run)
    run.timer = setTimeout(() => {
      handleWorkerTimeout(run).catch(() => {})
    }, run.timeoutMs)
    if (typeof run.timer.unref === 'function') run.timer.unref()
    return run
  }

  async function handleWorkerTimeout(run) {
    if (disposed || run.status !== 'running') return
    run.status = 'timed_out'
    run.endedAt = Date.now()
    run.error = '超时：超过 ' + formatDuration(run.timeoutMs) + ' 未结束，已自动暂停'
    clearWorkerTimer(run)
    const cancelError = cancelAgent(run.handle, '小宝：子任务超时暂停')
    if (cancelError !== null) run.warnings.push('自动取消失败：' + cancelError)
    const digest = digestTranscript(getEvents(run.sessionId))
    run.workerDigest = mergeDigest(run.workerDigest, digest)
    if (digest.finalText !== '') run.output = digest.finalText
    disposeWorkerHandle(run)
    await cardComment(run, renderTimeoutComment(run, run.workerDigest ?? digest))
  }

  function pollAll() {
    if (disposed || polling) return Promise.resolve()
    polling = true
    return (async () => {
      try {
        for (const run of Array.from(runs.values())) {
          if (disposed) break
          if (run.status === 'running') await pollWorker(run)
          else if (run.status === 'reviewing') await pollReview(run)
        }
      } finally {
        polling = false
        if (!disposed) emitTransitions()
      }
    })()
  }

  async function pollWorker(run) {
    const events = getEvents(run.sessionId)
    if (events.length === 0) return
    const turnEnds = events.filter((event) => event?.type === 'turn/end')
    if (turnEnds.length <= run.observedWorkerTurnEnds) return
    run.observedWorkerTurnEnds = turnEnds.length
    if (run.status !== 'running') return
    await finishWorker(run, events, turnEnds[turnEnds.length - 1])
  }

  async function finishWorker(run, events, turnEndEvent) {
    clearWorkerTimer(run)
    const digest = digestTranscript(events)
    run.workerDigest = mergeDigest(run.workerDigest, digest)
    if (digest.finalText !== '') run.output = digest.finalText
    run.endedAt = Date.now()
    run.deadlineAt = null
    disposeWorkerHandle(run)
    if (run.status !== 'running') return
    const reason = turnEndEvent?.data?.reason ?? { kind: 'completed' }
    const kind = reason?.kind ?? 'completed'
    if (kind === 'completed') {
      run.status = 'awaiting_review'
      await cardComment(run, renderResultComment(run, digest, 'completed'))
      await cardMove(run, 'in_review')
      if (run.autoReview) {
        try {
          await startReview(run, { auto: true })
        } catch (error) {
          run.status = 'review_error'
          run.error = '独立审核未能启动：' + errMsg(error)
          await cardComment(run, renderReviewErrorComment(run, run.error))
        }
      }
    } else if (kind === 'aborted') {
      run.status = 'paused'
      run.error = '执行会话被中止：' + describeTurnEnd(reason)
      await cardComment(run, renderResultComment(run, digest, 'aborted'))
    } else {
      run.status = 'failed'
      run.error = '执行会话异常结束：' + describeTurnEnd(reason)
      await cardComment(run, renderResultComment(run, digest, 'failed'))
    }
  }

  function reviewPresetCandidates() {
    return Array.from(new Set([String(cfg?.reviewPreset ?? '').trim(), 'bao', 'standard'].filter((item) => item !== '')))
  }

  async function startReview(run, options = {}) {
    if (!WAITING_REVIEW_STATUSES.includes(run.status)) {
      throw new Error('当前状态「' + run.status + '」不能发起独立审核；只有 awaiting_review 或 review_error 时可以发起')
    }
    const { agents, presets } = requireAgentsServices()
    const candidates = reviewPresetCandidates()
    let preset = null
    let lastError = null
    for (const id of candidates) {
      try {
        const resolved = await presets.resolve(id)
        if (resolved !== undefined && resolved !== null) {
          preset = resolved
          break
        }
      } catch (error) {
        lastError = error
      }
    }
    if (preset === null) {
      throw new Error('没有可用的独立审核预设（尝试：' + candidates.join('、') + '）' +
        (lastError === null ? '' : '：' + errMsg(lastError)) + '；请确认预设已注册（重启 DSH）')
    }
    const presetId = preset.id ?? candidates[0]
    const sessionId = randomUUID()
    // 独立审核会话必须是一个全新会话，绝不能与执行会话同 id。
    if (sessionId === run.sessionId) throw new Error('内部错误：审核会话不能与执行会话共用 sessionId')
    const previousStatus = run.status
    const timeoutMs = options.timeoutMs ?? defaultReviewTimeoutMs
    let handle
    try {
      handle = await agents.create({
        sessionId,
        meta: { cwd: run.cwd, agentPreset: presetId },
        setup: async (agentCtx) => {
          await presets.mount(agentCtx, presetId)
        },
        agentOptions: agentOptions(),
      })
    } catch (error) {
      throw new Error('独立审核会话创建失败：' + errMsg(error))
    }
    const prompt = buildReviewerPrompt(run)
    run.review = {
      sessionId,
      preset: presetId,
      handle,
      startedAt: Date.now(),
      finishedAt: null,
      deadlineAt: Date.now() + timeoutMs,
      verdict: null,
      text: '',
      error: null,
      auto: options.auto === true,
      timeoutMs,
    }
    run.status = 'reviewing'
    run.error = null
    run.observedReviewTurnEnds = 0
    clearReviewTimer(run)
    run.reviewTimer = setTimeout(() => {
      handleReviewTimeout(run).catch(() => {})
    }, timeoutMs)
    if (typeof run.reviewTimer.unref === 'function') run.reviewTimer.unref()
    try {
      handle.agent.followup({
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: prompt }],
        source: { kind: 'user' },
      })
    } catch (error) {
      clearReviewTimer(run)
      disposeReviewHandle(run)
      run.review = null
      run.status = previousStatus
      throw new Error('审核会话消息没发出去：' + errMsg(error))
    }
    return run
  }

  async function handleReviewTimeout(run) {
    if (disposed || run.status !== 'reviewing') return
    const review = run.review
    const timeoutMs = review?.timeoutMs ?? defaultReviewTimeoutMs
    run.status = 'review_error'
    run.error = '独立审核超时：超过 ' + formatDuration(timeoutMs) + ' 未给出结论'
    if (review !== undefined && review !== null) {
      review.error = run.error
      review.finishedAt = Date.now()
    }
    clearReviewTimer(run)
    const cancelError = cancelAgent(review?.handle, '小宝：独立审核超时')
    if (cancelError !== null) run.warnings.push('审核取消失败：' + cancelError)
    disposeReviewHandle(run)
    await cardComment(run, renderReviewErrorComment(run, run.error))
  }

  async function pollReview(run) {
    const review = run.review
    if (review === undefined || review === null) return
    const events = getEvents(review.sessionId)
    if (events.length === 0) return
    const turnEnds = events.filter((event) => event?.type === 'turn/end')
    if (turnEnds.length <= run.observedReviewTurnEnds) return
    run.observedReviewTurnEnds = turnEnds.length
    if (run.status !== 'reviewing') return
    await finishReview(run, events, turnEnds[turnEnds.length - 1])
  }

  async function finishReview(run, events, turnEndEvent) {
    clearReviewTimer(run)
    const review = run.review
    if (review === undefined || review === null) return
    const digest = digestTranscript(events)
    const reason = turnEndEvent?.data?.reason ?? { kind: 'completed' }
    review.text = digest.finalText
    review.finishedAt = Date.now()
    disposeReviewHandle(run)
    if (run.status !== 'reviewing') return
    const independent = typeof review.sessionId === 'string' && review.sessionId !== '' && review.sessionId !== run.sessionId
    if (!independent) {
      review.verdict = 'error'
      review.error = '审核会话与执行会话相同，不能作为独立审核结论'
      run.status = 'review_error'
      run.error = review.error
      await cardComment(run, renderReviewErrorComment(run, run.error))
      return
    }
    if ((reason?.kind ?? 'completed') !== 'completed') {
      review.verdict = 'error'
      review.error = '审核会话异常结束：' + describeTurnEnd(reason)
      run.status = 'review_error'
      run.error = review.error
      await cardComment(run, renderReviewErrorComment(run, run.error))
      return
    }
    const verdict = parseReviewVerdict(digest.finalText)
    if (verdict === 'pass') {
      review.verdict = 'pass'
      run.status = 'passed'
      run.error = null
      await cardComment(run, renderReviewComment(run, 'pass', digest.finalText))
      await cardMove(run, 'done')
    } else if (verdict === 'changes') {
      review.verdict = 'changes'
      run.status = 'changes_requested'
      run.error = null
      await cardComment(run, renderReviewComment(run, 'changes', digest.finalText))
      await cardMove(run, 'in_progress')
    } else {
      review.verdict = 'error'
      review.error = '审核会话没有给出明确的 REVIEW: PASS 或 REVIEW: CHANGES 结论'
      run.status = 'review_error'
      run.error = review.error
      await cardComment(run, renderReviewErrorComment(run, run.error))
    }
  }

  function activeWorkerCountForProject(projectId, exceptTaskId) {
    let count = 0
    for (const run of runs.values()) {
      if (run.projectId !== projectId) continue
      if (exceptTaskId !== undefined && run.taskId === exceptTaskId) continue
      if (ACTIVE_STATUSES.includes(run.status)) count += 1
    }
    return count
  }

  async function start(args) {
    requireSessionsService()
    const { task, project } = await resolveTask(args?.task)
    if (task.status === 'done' || task.status === 'canceled') {
      throw new Error('卡片 ' + (task.identifier ?? task.id) + ' 已经是 ' + task.status + '，不再启动子任务')
    }
    const mode = normalizeMode(args?.mode)
    const cwd = resolveCwd(args, project)
    const timeoutMs = resolveTimeoutMs(args, DEFAULT_TIMEOUT_MINUTES * 60 * 1000)
    const existing = latestRunForTask(task.id)
    if (existing !== null) {
      if (ACTIVE_STATUSES.includes(existing.status) || existing.status === 'reviewing') {
        throw new Error('这张卡已有进行中的子任务：' + existing.runId + '（status=' + existing.status + '）；先用 status/output 监管，必要时 pause 或 correct')
      }
      if (existing.status === 'passed' || existing.status === 'accepted') {
        throw new Error('这张卡的子任务已通过验收（' + existing.runId + '，status=' + existing.status + '）；如卡片被重新打开需返工，请先 reopen 卡片并确认后再用 rerun')
      }
      // 之前遗留 paused / timed_out / failed / changes_requested / review_error / awaiting_review：按重跑处理，带上历史上下文。
      return rerunRun(existing, args, { cwd, timeoutMs, mode })
    }
    const wipLimit = Math.max(1, Number(cfg?.wipLimit) || 2)
    if (activeWorkerCountForProject(task.projectId ?? project?.id ?? null, task.id) >= wipLimit) {
      throw new Error('项目「' + (project?.name ?? task.projectId ?? '未知') + '」已有 ' + wipLimit + ' 个在执行的标准模式子任务（wipLimit=' + wipLimit + '）；先等它们结束或暂停再启动')
    }
    const extra = String(args?.prompt ?? args?.instruction ?? '').trim()
    const run = newRunRecord({
      task,
      project,
      cwd,
      timeoutMs,
      attempt: 1,
      autoReview: args?.autoReview !== false && cfg?.subtaskAutoReview !== false,
    })
    run.preset = mode
    const prompt = buildWorkerPrompt({ task, project, cwd, runId: run.runId, attempt: run.attempt, extra, corrections: [], previous: null })
    try {
      await launchWorker(run, prompt)
    } catch (error) {
      // launchWorker 已把状态与评论写回；仍把错误抛给调用方。
      throw error
    }
    return { ok: true, action: 'start', run: summarize(run), summary: '已启动标准模式子任务 ' + run.runId + '（' + (task.identifier ?? task.id) + ' · attempt ' + run.attempt + ' · 超时 ' + formatDuration(timeoutMs) + '）' }
  }

  async function rerunRun(previous, args, overrides = {}) {
    requireSessionsService()
    if (!RERUNNABLE_STATUSES.includes(previous.status)) {
      throw new Error('当前状态「' + previous.status + '」不能重跑；可重跑状态：' + RERUNNABLE_STATUSES.join(' / '))
    }
    const { task, project } = await resolveTask(previous.taskId)
    if (task.status === 'done' || task.status === 'canceled') {
      throw new Error('卡片 ' + (task.identifier ?? task.id) + ' 当前是 ' + task.status + '，不能重跑')
    }
    const cwd = overrides.cwd ?? previous.cwd
    const timeoutMs = overrides.timeoutMs ?? resolveTimeoutMs(args, previous.timeoutMs)
    const mode = overrides.mode ?? previous.mode
    const wipLimit = Math.max(1, Number(cfg?.wipLimit) || 2)
    if (activeWorkerCountForProject(task.projectId ?? project?.id ?? null, task.id) >= wipLimit) {
      throw new Error('项目「' + (project?.name ?? task.projectId ?? '未知') + '」已有 ' + wipLimit + ' 个在执行的标准模式子任务（wipLimit=' + wipLimit + '）；先等它们结束或暂停再重跑')
    }
    const note = String(args?.note ?? args?.text ?? args?.correction ?? '').trim()
    if (note !== '') {
      previous.corrections.push({ at: Date.now(), text: note, delivered: 'queued-for-rerun' })
      await cardComment(previous, renderCorrectionComment(previous, note))
    }
    const attempt = (Number(previous.attempt) || 0) + 1
    const run = newRunRecord({
      task,
      project,
      cwd,
      timeoutMs,
      attempt,
      autoReview: args?.autoReview !== undefined ? args.autoReview !== false : previous.autoReview !== false && cfg?.subtaskAutoReview !== false,
    })
    run.mode = mode
    run.preset = mode
    run.previousRunId = previous.runId
    previous.supersededBy = run.runId
    const extra = String(args?.prompt ?? args?.instruction ?? '').trim()
    const prompt = buildWorkerPrompt({
      task,
      project,
      cwd,
      runId: run.runId,
      attempt: run.attempt,
      extra,
      corrections: previous.corrections,
      previous,
    })
    await launchWorker(run, prompt)
    return { ok: true, action: args?.action === 'start' ? 'start' : 'rerun', run: summarize(run), previousRunId: previous.runId, summary: '已重跑标准模式子任务 ' + run.runId + '（' + (task.identifier ?? task.id) + ' · attempt ' + run.attempt + ' · 超时 ' + formatDuration(timeoutMs) + '）' }
  }

  async function rerun(args) {
    const previous = findRun(args)
    return rerunRun(previous, args)
  }

  function status(args) {
    const runId = typeof args?.runId === 'string' ? args.runId.trim() : ''
    const taskRef = typeof args?.task === 'string' ? args.task.trim() : ''
    if (runId !== '' || taskRef !== '') {
      const run = findRun(args)
      return { ok: true, action: 'status', run: summarize(run) }
    }
    const list = Array.from(runs.values())
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, 30)
      .map((run) => summarize(run))
    return { ok: true, action: 'status', runs: list, summary: '当前共记录 ' + runs.size + ' 个子任务运行' }
  }

  function output(args) {
    const run = findRun(args)
    const tail = Math.min(50, Math.max(1, Number(args?.tail) || 8))
    const liveDigest = run.sessionId !== null ? digestTranscript(getEvents(run.sessionId)) : null
    const digest = liveDigest !== null && liveDigest.texts.length > 0
      ? mergeDigest(run.workerDigest, liveDigest)
      : (run.workerDigest ?? liveDigest ?? digestTranscript([]))
    const reviewText = run.review?.text ?? ''
    const reviewDigest = run.review?.sessionId ? digestTranscript(getEvents(run.review.sessionId)) : null
    return {
      ok: true,
      action: 'output',
      run: summarize(run),
      output: digest.finalText ?? run.output ?? '',
      recentTexts: (digest.texts ?? []).slice(-tail),
      toolCalls: (digest.toolCalls ?? []).slice(-tail),
      toolErrors: digest.toolErrors ?? [],
      files: digest.files ?? [],
      commands: digest.commands ?? [],
      turnEndReason: digest.turnEndReason ?? null,
      reviewText: reviewDigest?.finalText || reviewText,
    }
  }

  async function correct(args) {
    const run = findRun(args)
    const text = String(args?.text ?? args?.comment ?? args?.note ?? '').trim()
    if (text === '') throw new Error('纠正内容 text 为空：请写清跑偏在哪里、要改成什么')
    if (run.status === 'passed' || run.status === 'accepted') {
      throw new Error('该子任务已通过验收（' + run.status + '），不再追加纠正；如确需返工请先重开卡片')
    }
    let delivered = 'queued'
    if (run.status === 'running' && run.handle?.agent?.steer) {
      try {
        run.handle.agent.steer({
          id: randomUUID(),
          role: 'user',
          content: [{ type: 'text', text: '【小宝纠正】' + text }],
          source: { kind: 'user' },
        })
        delivered = 'steered'
      } catch (error) {
        run.warnings.push('实时纠正送达失败：' + errMsg(error))
        delivered = 'queued'
      }
    }
    addCorrection(run, text, delivered)
    const commented = await cardComment(run, renderCorrectionComment(run, text))
    const message = delivered === 'steered'
      ? '纠正已追加到卡片评论，并实时 steer 给正在运行的子任务'
      : '纠正已追加到卡片评论并记入队列（当前 status=' + run.status + '，重跑时会带入）'
    return { ok: true, action: 'correct', delivered, commented, run: summarize(run), summary: message }
  }

  async function pause(args) {
    const run = findRun(args)
    const reason = String(args?.reason ?? args?.text ?? '').trim()
    if (run.status === 'paused' || run.status === 'timed_out') {
      return { ok: true, action: 'pause', already: true, run: summarize(run), summary: '子任务已处于 ' + run.status + ' 状态' }
    }
    if (run.status !== 'running' && run.status !== 'reviewing' && run.status !== 'starting') {
      throw new Error('当前状态「' + run.status + '」不能暂停；只有执行中或审核中的子任务可暂停')
    }
    run.statusBeforePause = run.status
    const wasReviewing = run.status === 'reviewing'
    run.status = 'paused'
    run.endedAt = Date.now()
    run.error = reason !== '' ? '小宝暂停：' + reason : '小宝暂停了子任务'
    if (wasReviewing) {
      clearReviewTimer(run)
      if (run.review !== undefined && run.review !== null) {
        run.review.error = run.error
        run.review.finishedAt = Date.now()
      }
      const cancelError = cancelAgent(run.review?.handle, '小宝暂停审核：' + (reason || '手动暂停'))
      if (cancelError !== null) run.warnings.push('审核取消失败：' + cancelError)
      disposeReviewHandle(run)
      await cardComment(run, renderPauseComment(run, reason === '' ? '独立审核阶段被小宝暂停' : reason))
      return { ok: true, action: 'pause', run: summarize(run), summary: '已暂停独立审核会话（' + run.runId + '）' }
    }
    clearWorkerTimer(run)
    const cancelError = cancelAgent(run.handle, '小宝暂停子任务：' + (reason || '手动暂停'))
    if (cancelError !== null) run.warnings.push('取消失败：' + cancelError)
    const digest = digestTranscript(getEvents(run.sessionId))
    run.workerDigest = mergeDigest(run.workerDigest, digest)
    if (digest.finalText !== '') run.output = digest.finalText
    disposeWorkerHandle(run)
    await cardComment(run, renderPauseComment(run, reason))
    return { ok: true, action: 'pause', run: summarize(run), summary: '已暂停子任务 ' + run.runId + '（' + (run.taskIdentifier ?? run.taskId) + '）' }
  }

  async function review(args) {
    const run = findRun(args)
    let timeoutMs = defaultReviewTimeoutMs
    const rawSeconds = args?.reviewTimeoutSeconds
    if (rawSeconds !== undefined && rawSeconds !== null && String(rawSeconds).trim() !== '') {
      const seconds = Number(rawSeconds)
      if (!Number.isFinite(seconds) || seconds <= 0) throw new Error('reviewTimeoutSeconds 必须是正数')
      timeoutMs = Math.min(Math.round(seconds * 1000), MAX_REVIEW_TIMEOUT_MS)
    }
    await startReview(run, { auto: false, timeoutMs })
    return { ok: true, action: 'review', run: summarize(run), summary: '已由独立审核会话接管审核 ' + run.runId + '（review session ' + run.review?.sessionId + '）' }
  }

  async function accept(args) {
    const run = findRun(args)
    if (run.status === 'accepted') {
      return { ok: true, action: 'accept', already: true, run: summarize(run), summary: '该子任务此前已按用户授权完成交付验收' }
    }
    const authorized = args?.authorizedByUser === true
    const authorization = String(args?.authorization ?? '').trim()
    if (!authorized || authorization === '') {
      throw new Error('交付验收必须由独立审核会话判定通过；若要让小宝做交付验收，必须由用户明确授权：传 authorizedByUser=true，并在 authorization 中原样引用用户授权的话')
    }
    if (run.status === 'reviewing') {
      throw new Error('独立审核会话正在进行中（review session ' + (run.review?.sessionId ?? '') + '）；等审核给出结论后再处理')
    }
    if (!ACCEPTABLE_STATUSES.includes(run.status)) {
      throw new Error('当前状态「' + run.status + '」不能做交付验收：需要执行子任务已成功结束（awaiting_review / changes_requested / review_error / passed）')
    }
    const auth = {
      authorizedByUser: true,
      authorization,
      acceptedAt: Date.now(),
      statusBefore: run.status,
      reviewVerdictBefore: run.review?.verdict ?? null,
    }
    run.acceptance = auth
    run.status = 'accepted'
    run.error = null
    run.endedAt = run.endedAt ?? Date.now()
    await cardComment(run, renderAcceptComment(run, auth))
    await cardMove(run, 'done')
    return { ok: true, action: 'accept', run: summarize(run), summary: '已按用户明确授权完成交付验收，卡片 ' + (run.taskIdentifier ?? run.taskId) + ' 移入 done' }
  }

  async function action(args) {
    const kind = String(args?.action ?? '').trim().toLowerCase()
    try {
      switch (kind) {
        case 'start': return await start(args)
        case 'status': return await status(args)
        case 'output': return await output(args)
        case 'correct': return await correct(args)
        case 'pause': return await pause(args)
        case 'rerun': return await rerun(args)
        case 'review': return await review(args)
        case 'accept': return await accept(args)
        default:
          throw new Error('未知 action「' + String(args?.action ?? '') + '」；支持：start / status / output / correct / pause / rerun / review / accept')
      }
    } finally {
      if (!disposed) emitTransitions()
    }
  }

  async function dispose() {
    if (disposed) return persistChain
    disposed = true
    clearInterval(pollTimer)
    for (const run of runs.values()) {
      clearWorkerTimer(run)
      clearReviewTimer(run)
      if (run.handle !== null && run.handle !== undefined) {
        cancelAgent(run.handle, '小宝插件卸载/重载')
        disposeHandleOf(run.handle)
        run.handle = null
      }
      if (run.review?.handle !== null && run.review?.handle !== undefined) {
        cancelAgent(run.review.handle, '小宝插件卸载/重载')
        disposeHandleOf(run.review.handle)
        run.review.handle = null
      }
      run.deadlineAt = null
      if (run.status === 'running' || run.status === 'reviewing') run.status = 'paused'
    }
    // 等待已在途的落盘完成；注意这里不调用 emitTransitions，避免把「卸载暂停」当成需要推送的提醒。
    await persistChain
  }

  return { action, dispose, summarize, _runs: runs }
}

/** 供工具渲染：把一次 action 的结果转成可读文本。 */
export function renderSubtaskResult(result) {
  if (result === null || typeof result !== 'object') return String(result ?? '')
  const lines = []
  if (result.action === 'status' && Array.isArray(result.runs) && result.run === undefined) {
    lines.push('## 小宝 · 子任务运行列表')
    if (result.runs.length === 0) lines.push('（还没有子任务运行记录）')
    for (const run of result.runs) {
      lines.push('- ' + run.runId + ' · ' + (run.taskIdentifier ?? run.taskId) + ' · ' + run.taskTitle)
      lines.push('  状态：' + run.status + ' · attempt ' + run.attempt + ' · 模式 ' + run.mode + ' · 卡片 ' + (run.cardStatus ?? '?') + (run.error ? ' · ' + run.error : ''))
    }
    return lines.join('\n')
  }
  const run = result.run
  if (result.action === 'output' && run !== undefined) {
    lines.push('## 子任务输出 · ' + run.runId + '（' + (run.taskIdentifier ?? run.taskId) + ' · ' + run.status + '）')
    lines.push('- 执行会话：' + (run.sessionId ?? '') + ' · 工作目录：' + run.cwd + ' · 超时 ' + formatDuration(run.timeoutMs))
    lines.push('')
    lines.push('### 最新汇报')
    lines.push(String(result.output ?? '').trim() === '' ? '（暂无最终文本输出）' : String(result.output))
    if ((result.recentTexts ?? []).length > 1) {
      lines.push('')
      lines.push('### 最近文本片段（' + result.recentTexts.length + ' 条）')
      for (const text of result.recentTexts) lines.push('- ' + truncate(String(text).replace(/\s+/g, ' '), 300))
    }
    if ((result.toolCalls ?? []).length > 0) {
      lines.push('')
      lines.push('### 最近工具调用')
      for (const call of result.toolCalls) lines.push('- ' + call.name + ' ' + call.summary)
    }
    if ((result.toolErrors ?? []).length > 0) {
      lines.push('')
      lines.push('### 工具失败')
      for (const item of result.toolErrors.slice(-5)) lines.push('- ' + item.tool + '：' + truncate(item.message.replace(/\s+/g, ' '), 200))
    }
    if (run.review !== null && run.review !== undefined) {
      lines.push('')
      lines.push('### 审核会话（' + run.review.sessionId + ' · ' + (run.review.verdict ?? 'pending') + '）')
      const text = String(result.reviewText ?? '').trim()
      lines.push(text === '' ? '（暂无审核输出）' : truncate(text, 4000))
    }
    lines.push('')
    lines.push('提示：status 看状态/截止时间/卡片状态；correct 追加纠正；pause 暂停；rerun 重跑；review 发起独立审核；accept 仅限用户明确授权。')
    return lines.join('\n')
  }
  if (run !== undefined) {
    lines.push(result.summary ?? ('子任务 ' + run.runId + '：' + run.status))
    lines.push('')
    lines.push('- 卡：' + (run.taskIdentifier ?? run.taskId) + ' · ' + run.taskTitle)
    lines.push('- 运行：' + run.runId + ' · attempt ' + run.attempt + ' · status=' + run.status + '（phase=' + run.phase + '）')
    lines.push('- 模式：' + run.mode + '（标准模式，可写） · 工作目录：' + run.cwd)
    lines.push('- 超时：' + formatDuration(run.timeoutMs) + (run.deadlineAt ? ' · 截止：' + run.deadlineAt : ''))
    lines.push('- 卡片状态：' + (run.cardStatus ?? '未知') + ' · 执行会话：' + (run.sessionId ?? '未创建'))
    if (run.review !== null && run.review !== undefined) {
      lines.push('- 审核：预设 ' + run.review.preset + ' · 会话 ' + run.review.sessionId + ' · 结论 ' + (run.review.verdict ?? '等待中') + (run.review.verdict === 'pass' || run.review.verdict === 'changes' ? '' : (run.review.error ? '（' + run.review.error + '）' : '')))
      if (run.review.textExcerpt) lines.push('  审核意见：' + truncate(run.review.textExcerpt.replace(/\s+/g, ' '), 300))
    }
    if (run.error) lines.push('- 最近错误：' + run.error)
    if (run.corrections > 0) lines.push('- 已追加纠正：' + run.corrections + ' 条')
    if (run.warnings?.length > 0) lines.push('- 注意：' + run.warnings.join('；'))
    if (run.outputExcerpt) {
      lines.push('')
      lines.push('### 最新输出节选')
      lines.push(run.outputExcerpt)
    }
    return lines.join('\n')
  }
  return result.summary ?? JSON.stringify(result)
}

export const __test__ = {
  MARKER,
  renderResultComment,
  renderPauseComment,
  renderTimeoutComment,
  renderCorrectionComment,
  renderReviewComment,
  renderReviewErrorComment,
  renderAcceptComment,
  buildWorkerPrompt,
  buildReviewerPrompt,
  resolveTimeoutMs,
  normalizeMode,
  RERUNNABLE_STATUSES,
  ACCEPTABLE_STATUSES,
}
