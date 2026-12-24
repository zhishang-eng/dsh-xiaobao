/**
 * 小宝子任务 · 纯函数层：提示词、会话摘要、审核结论解析、评论/结果渲染（v0.10.1 从 lib/subtask.mjs 拆出）
 *
 * 这一层不碰 IO、定时器与状态机，方便单测与复用；状态机在 lib/subtask.mjs，落盘在 lib/subtask-store.mjs。
 */
import { renderBriefPrompt } from './subtask-brief.mjs'
import { analyzeSubagents, subagentSummaryOf, formatSubagentEvidenceLines } from './subtask-parallel.mjs'
import {
  collectShellWriteTargets,
  collectStructuredWriteTargets,
  dedupeWriteTargets,
  isShellToolName,
} from './subtask-scope.mjs'

export const DEFAULT_TIMEOUT_MINUTES = 20
// 单次执行硬上限收紧为 2 小时：超时自动续跑 + 失败自动续跑都有界，避免一张卡靠自动循环拖很久。
export const MAX_TIMEOUT_MS = 2 * 60 * 60 * 1000
// 超时自动续跑最多 2 次（配置写更大也会被夹到 2），默认只续 1 次。
export const MAX_AUTO_CONTINUATIONS = 2
export const DEFAULT_REVIEW_TIMEOUT_MINUTES = 15
export const MAX_REVIEW_TIMEOUT_MS = 6 * 60 * 60 * 1000
export const STANDARD_MODE = 'standard'

export const ACTIVE_STATUSES = ['starting', 'running']
export const WAITING_REVIEW_STATUSES = ['awaiting_review', 'review_error', 'scope_unverified']
export const RERUNNABLE_STATUSES = ['paused', 'timed_out', 'failed', 'changes_requested', 'review_error', 'scope_unverified', 'awaiting_review', 'interrupted']
export const ACCEPTABLE_STATUSES = ['awaiting_review', 'changes_requested', 'review_error', 'scope_unverified', 'passed']

export const MARKER = {
  result: (run) => '<!-- bao:subtask-result run=' + run.runId + ' attempt=' + run.attempt + ' -->',
  correction: (run) => '<!-- bao:subtask-correction run=' + run.runId + ' attempt=' + run.attempt + ' -->',
  pause: (run) => '<!-- bao:subtask-pause run=' + run.runId + ' attempt=' + run.attempt + ' -->',
  timeout: (run) => '<!-- bao:subtask-timeout run=' + run.runId + ' attempt=' + run.attempt + ' -->',
  review: (run) => '<!-- bao:subtask-review run=' + run.runId + ' attempt=' + run.attempt + ' -->',
  reviewError: (run) => '<!-- bao:subtask-review-error run=' + run.runId + ' attempt=' + run.attempt + ' -->',
  accept: (run) => '<!-- bao:subtask-accept run=' + run.runId + ' attempt=' + run.attempt + ' -->',
  progress: (run) => '<!-- bao:subtask-progress run=' + run.runId + ' attempt=' + run.attempt + ' -->',
  scope: (run) => '<!-- bao:subtask-scope run=' + run.runId + ' attempt=' + run.attempt + ' -->',
}

export function errMsg(error) {
  return error instanceof Error ? error.message : String(error)
}

export function truncate(text, max) {
  const value = String(text ?? '')
  if (value.length <= max) return value
  return value.slice(0, Math.max(0, max - 1)) + '…'
}

export function formatDuration(ms) {
  const total = Math.max(0, Math.round(Number(ms) / 1000))
  if (total < 60) return total + ' 秒'
  const minutes = Math.floor(total / 60)
  const seconds = total % 60
  if (minutes < 60) return seconds === 0 ? minutes + ' 分钟' : minutes + ' 分 ' + seconds + ' 秒'
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return rest === 0 ? hours + ' 小时' : hours + ' 小时 ' + rest + ' 分'
}

export function iso(ms) {
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null
}

export function parseMaybeJson(value) {
  if (typeof value !== 'string') return value
  try {
    return JSON.parse(value)
  } catch {
    return value
  }
}

export function summarizeArgs(args) {
  if (typeof args === 'string') return truncate(args.replace(/\s+/g, ' '), 200)
  try {
    return truncate(JSON.stringify(args ?? {}), 200)
  } catch {
    return truncate(String(args), 200)
  }
}

export function extractMessageText(message) {
  const content = message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => (block && block.type === 'text' && typeof block.text === 'string' ? block.text : ''))
    .filter((text) => text !== '')
    .join('\n')
}

export function dedupe(list) {
  return Array.from(new Set(list.filter((item) => typeof item === 'string' && item.trim() !== '')))
}

export function collectCallEvidence(name, args, files, commands, writeTargets) {
  if (typeof args === 'string') {
    if (isShellToolName(name)) {
      const command = args.trim()
      if (command !== '') {
        commands.push(truncate(command, 300))
        if (Array.isArray(writeTargets)) writeTargets.push(...collectShellWriteTargets(command, name))
      }
    }
    return
  }
  if (args === null || typeof args !== 'object') return
  if (isShellToolName(name)) {
    const command = args.command ?? args.cmd ?? args.script
    if (typeof command === 'string' && command.trim() !== '') {
      const trimmed = command.trim()
      commands.push(truncate(trimmed, 300))
      if (Array.isArray(writeTargets)) writeTargets.push(...collectShellWriteTargets(trimmed, name))
    }
  }
  const structured = collectStructuredWriteTargets(name, args)
  if (Array.isArray(writeTargets)) writeTargets.push(...structured)
  if (structured.length > 0) {
    for (const target of structured) files.push(target.path)
  } else if (/(write|edit|patch|apply|create|delete|move|rename|mkdir|save)/.test(String(name ?? '').toLowerCase())) {
    for (const key of ['file_path', 'filePath', 'path', 'file', 'filename', 'target']) {
      const value = args[key]
      if (typeof value === 'string' && value.trim() !== '') files.push(value.trim())
    }
  }
}

/**
 * 从会话事件日志提取汇报与证据。只依赖事件结构，不依赖模型自述：
 *   assistant/message → 文本块（最新一条非空文本即最终汇报）+ tool-call 块（name/arguments）
 *   纯文本助手消息（不含任何 tool-call 块）才视为可公开的阶段性回复 replyText；
 *   与 tool-call 同处一条消息的 text 是调用前的旁白/草稿，只进 texts 不进进度。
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
  const writeTargets = []
  const callNames = new Map()
  let toolResultCount = 0
  let lastAssistantText = ''
  let lastReplyText = ''
  let lastTurnEnd = null

  for (const event of list) {
    if (event === null || typeof event !== 'object') continue
    if (event.type === 'assistant/message') {
      const content = event.data?.message?.content
      if (!Array.isArray(content)) continue
      const textParts = []
      let hasToolCall = false
      for (const block of content) {
        if (block === null || typeof block !== 'object') continue
        if (block.type === 'text' && typeof block.text === 'string') {
          textParts.push(block.text)
        } else if (block.type === 'tool-call') {
          hasToolCall = true
          const name = String(block.name ?? 'unknown')
          const args = parseMaybeJson(block.arguments)
          toolCalls.push({ id: block.id ?? null, name, args })
          if (block.id !== undefined) callNames.set(block.id, name)
          tools[name] = (Number(tools[name]) || 0) + 1
          collectCallEvidence(name, args, files, commands, writeTargets)
        }
      }
      const joined = textParts.join('\n').trim()
      if (joined !== '') {
        texts.push(joined)
        lastAssistantText = joined
        if (!hasToolCall) lastReplyText = joined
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
    replyText: lastReplyText,
    toolCalls: toolCalls.map((call) => ({ id: call.id, name: call.name, summary: summarizeArgs(call.args) })),
    toolErrors,
    toolResultCount,
    tools,
    files: dedupe(files),
    commands: dedupe(commands),
    writeTargets: dedupeWriteTargets(writeTargets),
    turnEndReason: lastTurnEnd,
    // 真子智能体活动快照（纯事件推导；父回合结束 ≠ 任务完成）。
    subagents: subagentSummaryOf(analyzeSubagents(list)),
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
 * 解析独立审核会话的结论。只认「最后一行非空文本」且该行必须是独立的
 * `REVIEW: PASS` 或 `REVIEW: CHANGES`（允许首尾粗体/行内代码/列表符号/句末标点）；
 * 正文中间引用的结论一律不算，没有明确末行结论返回 null（绝不默认通过）。
 */
export function parseReviewVerdict(text) {
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n')
  let last = ''
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index].trim()
    if (line !== '') {
      last = line
      break
    }
  }
  if (last === '') return null
  let cleaned = last.replace(/^(?:[-*+>]\s+)/, '').trim()
  for (let round = 0; round < 3; round += 1) {
    const before = cleaned
    cleaned = cleaned.replace(/^(?:\*\*|__|`+)/, '').replace(/(?:\*\*|__|`+)$/, '').trim()
    cleaned = cleaned.replace(/[。.;；,，!！]+$/u, '').trim()
    if (cleaned === before) break
  }
  const match = cleaned.match(/^REVIEW\s*[:：]\s*(PASS|CHANGES)$/i)
  if (match === null) return null
  return match[1].toUpperCase() === 'PASS' ? 'pass' : 'changes'
}

export function runningWorkerLabelsOf(task) {
  return (Array.isArray(task?.labels) ? task.labels : [])
    .map((label) => String(label ?? '').trim().toLowerCase())
    // 真实看板/orchestrator 的运行中标签只有这两个；不存在 `dispatch:running`
    //（派单待领取是 `dispatch:ready`，领取后转为 `worker:running`）。
    .filter((label) => label === 'intake:running' || label === 'worker:running')
}

export function phaseOf(status) {
  if (ACTIVE_STATUSES.includes(status)) return 'worker'
  if (status === 'reviewing') return 'review'
  if (WAITING_REVIEW_STATUSES.includes(status)) return 'review'
  if (status === 'passed' || status === 'accepted') return 'done'
  return 'idle'
}

/**
 * 从事件流与 digest 得到可持久化、可评论的实时进度快照（纯函数）。
 * 回合数/助手消息数取历史最大值，避免会话重启后退化；文件/命令只留最近几条。
 */
export function deriveLiveProgress(digest, events, previous = null, now = Date.now()) {
  const list = Array.isArray(events) ? events : []
  const prev = previous !== null && typeof previous === 'object' ? previous : {}
  let completedTurns = 0
  let assistantTurns = 0
  for (const event of list) {
    if (event === null || typeof event !== 'object') continue
    if (event.type === 'turn/end') completedTurns += 1
    else if (event.type === 'assistant/message') assistantTurns += 1
  }
  const d = digest !== null && typeof digest === 'object' ? digest : {}
  // 只公开纯文本助手消息；工具调用前的旁白/草稿不算可读进展。
  const latestText = String(d.replyText ?? '').trim()
  const newFiles = (Array.isArray(d.writeTargets) ? d.writeTargets : []).map((target) => target.path)
  const files = dedupe([...(Array.isArray(prev.files) ? prev.files : []), ...(Array.isArray(d.files) ? d.files : []), ...newFiles]).slice(-12)
  const commands = dedupe([
    ...(Array.isArray(prev.commands) ? prev.commands : []),
    ...(Array.isArray(d.commands) ? d.commands : []).map((command) => truncate(String(command).replace(/\s+/g, ' '), 160)),
  ]).slice(-5)
  const errors = Array.isArray(d.toolErrors) ? d.toolErrors : []
  const lastError = errors.length > 0
    ? truncate(String(errors[errors.length - 1]?.tool ?? 'tool') + '：' + String(errors[errors.length - 1]?.message ?? '').replace(/\s+/g, ' '), 300)
    : (prev.lastError ?? null)
  const toolCalls = Array.isArray(d.toolCalls) ? d.toolCalls : []
  const lastCall = toolCalls.length > 0 ? toolCalls[toolCalls.length - 1] : null
  const lastTool = lastCall !== null && typeof lastCall.name === 'string' && lastCall.name.trim() !== ''
    ? lastCall.name.trim()
    : (prev.lastTool ?? null)
  const subagents = hasSubagentFacts(d.subagents) ? d.subagents : (hasSubagentFacts(prev.subagents) ? prev.subagents : null)
  return {
    turnsCompleted: Math.max(Number(prev.turnsCompleted) || 0, completedTurns),
    assistantTurns: Math.max(Number(prev.assistantTurns) || 0, assistantTurns),
    latestText: latestText === '' ? String(prev.latestText ?? '') : truncate(latestText, 800),
    toolCalls: Math.max(Number(prev.toolCalls) || 0, toolCalls.length),
    toolErrors: Math.max(Number(prev.toolErrors) || 0, errors.length),
    files,
    commands,
    lastTool,
    updatedAt: now,
    lastError,
    subagents,
  }
}

function hasSubagentFacts(subagents) {
  if (subagents === null || subagents === undefined || typeof subagents !== 'object') return false
  return (Number(subagents.started) || 0) > 0
    || (Number(subagents.settled) || 0) > 0
    || (Array.isArray(subagents.active) && subagents.active.length > 0)
    || (Array.isArray(subagents.children) && subagents.children.length > 0)
}

/** 用于节流/去重：进度内容签名，不含时间戳与评论节流记账字段。 */
export function progressSignature(progress) {
  const p = progress !== null && typeof progress === 'object' ? progress : {}
  return JSON.stringify([
    p.turnsCompleted ?? 0, p.assistantTurns ?? 0, p.latestText ?? '',
    p.toolCalls ?? 0, p.toolErrors ?? 0, Array.isArray(p.files) ? p.files : [],
    Array.isArray(p.commands) ? p.commands : [], p.lastError ?? null,
    p.lastTool ?? null,
    subagentSignatureOf(p.subagents),
  ])
}

function subagentSignatureOf(subagents) {
  if (subagents === null || subagents === undefined || typeof subagents !== 'object') return null
  return [
    Number(subagents.started) || 0, Number(subagents.settled) || 0, Number(subagents.failed) || 0,
    Array.isArray(subagents.active) ? subagents.active : [],
    (Array.isArray(subagents.children) ? subagents.children : []).map((child) => [child.name, child.status, child.stopReason ?? '']),
  ]
}

/**
 * 实时进度评论的语义里程碑签名：只有可读进展真正变化才追加评论。
 * 助手消息数/工具调用数/完成回合数每轮都涨，命令窗口每次可能看到不同的最后一条，
 * 这些不能单独触发评论，否则同一份「还在跑」快照会每 20 秒刷屏一次。
 * 纳入：归一化后的纯文本助手回复、写入目标集合变化、新的最后工具错误、子智能体活动。
 * 同一句文本即使又完成了一个回合也不触发；空白归一化后相同的文本视为同文。
 */
export function progressMilestoneKey(progress) {
  const p = progress !== null && typeof progress === 'object' ? progress : {}
  return JSON.stringify([
    String(p.latestText ?? '').replace(/\s+/g, ' ').trim(),
    Array.isArray(p.files) ? p.files : [],
    String(p.lastError ?? '').replace(/\s+/g, ' ').trim(),
    subagentSignatureOf(p.subagents),
  ])
}

/** 没有助手文本时，用最近工具动作拼一句可读的执行摘要（不贴整段命令）。 */
export function describeProgressActivity(progress) {
  const p = progress !== null && typeof progress === 'object' ? progress : {}
  const parts = []
  if (typeof p.lastTool === 'string' && p.lastTool !== '') parts.push('最近调用工具：`' + p.lastTool + '`')
  if (Array.isArray(p.files) && p.files.length > 0) parts.push('最近改动文件：`' + p.files[p.files.length - 1] + '`')
  if (Array.isArray(p.commands) && p.commands.length > 0) {
    const command = String(p.commands[p.commands.length - 1]).replace(/\s+/g, ' ')
    parts.push('最近命令：`' + truncate(command, 120) + '`')
  }
  if (parts.length === 0) return '尚无助手文本输出，尚未完成回合'
  return '尚无助手文本输出；' + parts.join('；')
}

function progressLinesOf(run) {
  const p = run?.liveProgress
  if (p === null || p === undefined || typeof p !== 'object') return []
  const lines = []
  lines.push('')
  lines.push('### 执行进度')
  lines.push('- 已完成回合：' + (p.turnsCompleted ?? 0) + ' · 助手消息：' + (p.assistantTurns ?? 0) + ' · 工具调用 ' + (p.toolCalls ?? 0) + ' 次（失败 ' + (p.toolErrors ?? 0) + ' 条）')
  if (String(p.latestText ?? '').trim() !== '') lines.push('- 最近进度：' + truncate(String(p.latestText).replace(/\s+/g, ' '), 600))
  if (Array.isArray(p.files) && p.files.length > 0) lines.push('- 已识别写入/改动：' + p.files.slice(-5).map((file) => '`' + file + '`').join('、'))
  if (p.lastError) lines.push('- 最近工具失败：' + truncate(String(p.lastError).replace(/\s+/g, ' '), 300))
  lines.push(...subagentProgressLines(p.subagents))
  return lines
}

function subagentProgressLines(subagents) {
  if (!hasSubagentFacts(subagents)) return []
  const active = Array.isArray(subagents.active) ? subagents.active : []
  return ['- 子智能体：启动 ' + (Number(subagents.started) || 0) + ' 次 · 已结算 ' + (Number(subagents.settled) || 0) + ' 个' + (Number(subagents.failed) > 0 ? ' · 异常 ' + Number(subagents.failed) + ' 个' : '') + ' · ' + (active.length > 0 ? '运行中：' + active.map((name) => '`' + name + '`').join('、') : '无运行中')]
}

export function renderProgressComment(run, digest) {
  const p = run?.liveProgress ?? {}
  const lines = []
  lines.push(MARKER.progress(run))
  lines.push('## 小宝 · 子任务实时进度（attempt ' + run.attempt + '）')
  lines.push('')
  lines.push('- 卡片：' + (run.taskIdentifier ?? run.taskId) + ' · 运行：' + run.runId)
  lines.push('- 进度时间：' + new Date(Number(p.updatedAt) || Date.now()).toISOString())
  lines.push('- 已完成回合：' + (p.turnsCompleted ?? 0) + ' · 助手消息：' + (p.assistantTurns ?? 0) + ' · 工具调用 ' + (p.toolCalls ?? 0) + ' 次（失败 ' + (p.toolErrors ?? 0) + ' 条）')
  lines.push(...subagentProgressLines(p.subagents))
  lines.push('')
  lines.push('### 最新进度')
  const text = String(p.latestText ?? '').trim()
  lines.push(text === '' ? describeProgressActivity(p) : truncate(text, 1200))
  if (Array.isArray(p.files) && p.files.length > 0) {
    lines.push('')
    lines.push('### 最近涉及文件')
    for (const file of p.files.slice(-8)) lines.push('- `' + file + '`')
  }
  if (Array.isArray(p.commands) && p.commands.length > 0) {
    lines.push('')
    lines.push('### 最近命令（节选）')
    for (const command of p.commands.slice(-5)) lines.push('- `' + truncate(String(command).replace(/\s+/g, ' '), 180) + '`')
  }
  if (p.lastError) {
    lines.push('')
    lines.push('- 最近工具失败：' + truncate(String(p.lastError).replace(/\s+/g, ' '), 300))
  }
  lines.push('')
  lines.push('> 这是执行中的节流进度快照，不是最终结果，也不代表审核通过；最终结论以运行结束后的结果与独立审核评论为准。')
  return lines.join('\n')
}

function scopeStatusText(scope) {
  if (scope === null || scope === undefined) return '未核对（尚无已确认简报）'
  if (scope.ok) return '通过（写入/删除目标均在已确认 writeScopes 内）'
  if (scope.status === 'unverified') return '未核实（scope_unverified，保留在 in_review，不自动放行）'
  return '越界拦截（review_error，保留在 in_review，不自动放行）'
}

export function renderScopeGuardComment(run) {
  const scope = run?.scope !== null && typeof run?.scope === 'object' ? run.scope : null
  const lines = []
  lines.push(MARKER.scope(run))
  lines.push('## 小宝 · 范围护栏未通过（' + (scope?.status === 'unverified' ? '范围未核实' : '检测到越界') + '）')
  lines.push('')
  lines.push('- 卡片：' + (run.taskIdentifier ?? run.taskId) + ' · 运行：' + run.runId + ' · attempt ' + run.attempt)
  lines.push('- 时间：' + new Date().toISOString())
  lines.push('- 任务简报：' + (run.brief ? '已确认评论 ' + (run.brief.commentId ?? '未知') : '未找到已确认简报'))
  lines.push('- 核对目标：' + (scope?.targets ?? 0) + ' 项 · 静态可核对 ' + (scope?.checked ?? 0) + ' 项' + ((scope?.ignoredTemp ?? []).length > 0 ? ' · 系统临时目录目标 ' + scope.ignoredTemp.length + ' 项（单独豁免记录）' : ''))
  lines.push('- 原因：' + String(scope?.message ?? '范围无法核实'))
  if (scope !== null && Array.isArray(scope.unresolved) && scope.unresolved.length > 0) {
    lines.push('')
    lines.push('### 无法静态核实的目标（请人工确认）')
    for (const item of scope.unresolved.slice(0, 20)) lines.push('- `' + item.path + '`（' + item.tool + '：' + item.op + '，' + (item.reason === 'dynamic_target' ? '动态变量拼成' : item.reason) + '）')
  }
  if (scope !== null && Array.isArray(scope.violations) && scope.violations.length > 0) {
    lines.push('')
    lines.push('### 越界写入/删除目标')
    for (const item of scope.violations.slice(0, 30)) {
      lines.push('- `' + item.path + '`（' + item.tool + '：' + item.op + '）' + (item.relativePath ? ' · 工作区相对路径 `' + item.relativePath + '`' : ' · 项目工作区之外'))
      if (item.resolvedPath) lines.push('  - 解析为：`' + item.resolvedPath + '`')
    }
    if (scope.violations.length > 30) lines.push('- …还有 ' + (scope.violations.length - 30) + ' 项')
  }
  if (scope !== null && Array.isArray(scope.invalidScopes) && scope.invalidScopes.length > 0) {
    lines.push('')
    lines.push('### 无法采用的 writeScopes 条目')
    for (const item of scope.invalidScopes) lines.push('- `' + item + '`')
  }
  lines.push('')
  lines.push('> 独立审核 PASS 不等于自动验收。范围护栏未通过时卡片保留在 in_review，不会自动移入 done。请修正已确认简报的 writeScopes 后重新发起 review；如确认越界，可 correct 后 rerun；只有用户在宿主确认卡里确认验收后才能用 accept。')
  return lines.join('\n')
}

export function extractEvidenceLines(digest) {
  const lines = []
  const toolNames = Object.entries(digest?.tools ?? {}).map(([name, count]) => name + '×' + count).join('、')
  lines.push('- 工具调用：' + (digest?.toolCalls?.length ?? 0) + ' 次' + (toolNames === '' ? '' : '（' + toolNames + '）'))
  lines.push('- 工具结果：' + (digest?.toolResultCount ?? 0) + ' 条，失败 ' + (digest?.toolErrors?.length ?? 0) + ' 条')
  if (digest?.subagents !== undefined && digest?.subagents !== null) {
    lines.push(...formatSubagentEvidenceLines(digest.subagents))
  }
  if ((digest?.files ?? []).length > 0) {
    lines.push('- 涉及写入/改动的文件：')
    for (const file of digest.files.slice(0, 15)) lines.push('  - `' + file + '`')
  } else {
    lines.push('- 涉及写入/改动的文件：未从工具调用参数中识别到（请以最终汇报和会话日志为准）')
  }
  const structuredTargets = Array.isArray(digest?.writeTargets) ? digest.writeTargets : []
  const extraTargets = structuredTargets
    .filter((target) => !(digest?.files ?? []).includes(target.path))
    .slice(0, 20)
  if (extraTargets.length > 0) {
    lines.push('- 写入/删除目标（结构化提取，供范围核对）：')
    for (const target of extraTargets) lines.push('  - [' + target.op + '] `' + target.path + '`（' + target.tool + '）')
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

export function normalizeMode(mode) {
  const raw = String(mode ?? STANDARD_MODE).trim().toLowerCase()
  if (raw === STANDARD_MODE || raw === 'writable' || raw === '可写' || raw === '标准') return STANDARD_MODE
  throw new Error('mode 仅支持 standard（标准模式，可写）；收到：' + String(mode))
}

export function resolveTimeoutMs(args, fallbackMs) {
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

export function buildWorkerPrompt({ task, project, cwd, runId, attempt, extra, corrections, previous, brief, timeoutContinuation, timeoutMs }) {
  const lines = []
  lines.push('你是「小宝」按任务卡启动的标准模式（standard，可写）执行子任务。')
  lines.push('')
  lines.push('## 任务卡')
  lines.push('- 卡号：' + (task.identifier ?? task.id) + '（卡片 id：' + task.id + '）')
  lines.push('- 标题：' + String(task.title ?? ''))
  lines.push('- 项目：' + (project?.name ?? task.projectId ?? ''))
  lines.push('- 工作目录：' + cwd)
  lines.push('- 运行：' + runId + ' · 第 ' + attempt + ' 次尝试')
  if (Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0) {
    lines.push('- 超时预算：' + formatDuration(Number(timeoutMs)) + '（到点自动暂停；按时间盒拆分阶段，先完成并汇报可验证的成果，不要把半成品留在不可恢复的中间态）')
  }
  lines.push('')
  lines.push('### 卡片内容 / 验收标准')
  const description = String(task.description ?? '').trim()
  lines.push(description === '' ? '（卡片没有描述；请按标题完成，并在最终回复里给出可核对的验证证据。）' : truncate(description, 10000))
  const briefPrompt = renderBriefPrompt(brief)
  if (briefPrompt !== '') {
    lines.push('')
    lines.push(briefPrompt)
  }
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
    if (previous.status === 'timed_out') {
      lines.push('')
      lines.push('## 超时续跑（从断点继续，不要从头重做）')
      if (timeoutContinuation !== undefined && timeoutContinuation !== null && Number(timeoutContinuation.number) > 0) {
        lines.push('- 本次是第 ' + timeoutContinuation.number + ' 次自动续跑（自动续跑上限 ' + timeoutContinuation.max + ' 次）。')
      }
      lines.push('- 上一次运行因超时被暂停，不是任务失败：先核验工作目录里的实际改动和已有验证结果，分清「已完成 / 未完成 / 下一步」，只补未完成的部分。')
      lines.push('- 不要重复已经完成的工作，也不要重跑已经通过的验证；如上次改到一半，先把它收口到可验证状态再继续。')
      lines.push('- 把余下工作切成更小的阶段，优先在当前超时窗口内完成一个可验证阶段；若时间不够，收口当前阶段，并在最终回复里写清阶段小结与下一步（未完成不得声称完成）。')
    }
  }
  lines.push('')
  lines.push('## 并行拆解与子智能体编排（硬要求）')
  lines.push('1. **先拆工作流（DAG）再动手**：动手前用几行列出工作流清单——每个独立交付物由谁做（主执行者或某个子智能体）、写入范围、依赖、验收标准。只把互不依赖且写入范围不重叠的工作流并行化；有依赖或会争用同一文件的步骤留在主执行者串行处理。')
  lines.push('2. **能并行的独立工作流必须真的派给子智能体，不要全部自己串行做**：在**同一条助手消息里同时发出多个** `subagent`（需要继承当前上下文时用 `subagent_fork`）工具调用，让它们真实并发执行。`subagent` 是全新上下文，提示词必须自包含；`subagent_fork` 只写增量补充。规模很小的单点任务（一个文件的一次编辑、明确串行）可以不强拆；一般拆成 2–4 个边界清楚的工作流即可，不要超过系统并发上限。')
  lines.push('3. **每个子智能体提示词必须写清**：①目标与交付物；②要读的上下文/文件；③允许写入的文件或目录（只给已批准 writeScopes 的子集，明确「禁止写入此范围之外」）；④验收标准与要运行的验证命令；⑤汇报格式（改动文件、验证命令与输出、未完成项）。不同子智能体不得同时写同一文件；不要把无法验证或超出范围的工作派出去。')
  lines.push('4. **子智能体是真实后台会话**：发起后不要空转轮询，也不要重复启动同一个子智能体；父回合可以结束以等待系统通知，子智能体结算后系统会唤醒你。父会话护栏在子智能体仍活跃、或结算通知尚未被下一回合处理时会保持运行，不会误判完成。默认委派深度上限为 1：子智能体只能完成直接任务，不要再要求它们往下层委派；全树并发默认上限为 8，到上限时不要继续派，先做别的或等已启动的回来。')
  lines.push('5. **父执行者负责集成与核验**：收到结算通知后读取每个子工作流的真实产出与验证证据，检查是否越界写入、是否真的跑过验收；失败或未完成的工作流必须重派、自己补做，或在最终汇报里明确列为未完成。不要声称自己没做或未核验的部分已完成。')
  lines.push('6. **分阶段推进与收口**：每个阶段收口时用「阶段小结」写清：主执行者与各子智能体的工作流状态（进行中/已结算/失败/异常原因）、已完成什么、改了哪些文件、跑过什么验证、下一步。每完成一个可验证小步立即验证并记录证据；时间或上下文紧张时优先把当前阶段收口到可继续的断点，不要把工作留在不可恢复的中间态。')
  lines.push('7. 并行拆分与阶段切分不改变验收标准，也不放宽范围护栏；最终汇报仍须覆盖整张卡的全部验收项，未完成的要明说。')
  lines.push('')
  lines.push('## 执行纪律')
  lines.push('1. 只在以上工作目录内完成这张卡；writeScopes 之外的写入/修改/删除一律先停下汇报原因、目标路径并等待用户明确批准，不要越界处理其他任务，也不要把临时文件留在工作区。')
  lines.push('2. 看板卡片由小宝回写：不要修改卡片状态，不要自行判定通过，也不要把卡标 done。')
  lines.push('3. 完成后用最终回复汇报：做了什么改动、执行过的验证命令与结果、可核对的证据（文件路径 / 输出摘要）、遗留问题。证据必须真实，不得编造。')
  lines.push('4. 如遇无法继续的阻塞，直接说明原因和所需信息，不要假装完成。')
  return lines.join('\n')
}

export function buildReviewerPrompt(run) {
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
  const briefPrompt = renderBriefPrompt(run.brief)
  if (briefPrompt !== '') {
    lines.push('')
    lines.push(briefPrompt)
  }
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
  lines.push('2. 独立核对：对照上面卡片的验收标准，亲自查看工作目录里的实际改动 / 产物，并核对会话证据（命令、输出摘要）；不要只听执行者自述。')
  lines.push('3. 检查是否越界、是否漏项、证据是否足以支撑验收；范围以已确认简报的 writeScopes 为准，并核对自动提取的写入/删除目标。')
  lines.push('4. 最后一行必须单独给出明确结论，二选一：`REVIEW: PASS` 或 `REVIEW: CHANGES`；这一行只写结论本身，不要加任何其他文字，程序只认最后一行（引用执行者原文时不要把自己的结论放在中间行）。')
  lines.push('5. 如果是 CHANGES，在结论前用条目列出必须修正的问题；不要给出含糊结论。')
  lines.push('6. 只读限制：你的预设没有 shell，不能亲自复跑验收命令；若关键验收只能靠执行命令确认而现有证据不足，不要臆断通过——给 `REVIEW: CHANGES` 并写明缺少哪条验证证据。')
  return lines.join('\n')
}

export function renderResultComment(run, digest, outcome) {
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
  lines.push(...progressLinesOf(run))
  if (run.scope !== null && run.scope !== undefined) {
    lines.push('')
    lines.push('### 范围护栏（writeScopes 核对）')
    lines.push('- 结论：' + (run.scope.ok ? '通过（写入/删除目标均在已确认 writeScopes 内）' : (run.scope.status === 'unverified' ? '未核实（scope_unverified，保留在 in_review，不自动放行）' : '越界拦截（review_error，保留在 in_review，不自动放行）')))
    lines.push('- 核对目标：' + (run.scope.targets ?? 0) + ' 项 · 静态可核对 ' + (run.scope.checked ?? 0) + ' 项')
    if (run.scope.message) lines.push('- 说明：' + run.scope.message)
    if ((run.scope.violations ?? []).length > 0) {
      for (const item of run.scope.violations.slice(0, 10)) lines.push('  - 越界 `' + item.path + '`（' + item.op + '，' + item.tool + '）')
      if (run.scope.violations.length > 10) lines.push('  - …共 ' + run.scope.violations.length + ' 项，见范围护栏评论')
    }
    if ((run.scope.unresolved ?? []).length > 0) lines.push('  - 未能静态核实的动态目标 ' + run.scope.unresolved.length + ' 项，见范围护栏评论')
  }
  if ((run.warnings ?? []).length > 0) {
    lines.push('')
    lines.push('### 小宝提示')
    for (const warning of run.warnings.slice(-5)) lines.push('- ' + warning)
  }
  lines.push('')
  lines.push(outcome === 'completed'
    ? '> 执行者不自行判定通过。审核闭环：由独立审核会话判定（REVIEW: PASS / CHANGES），或由用户在宿主确认卡中确认交付验收。'
    : '> 本次未成功结束。可直接 correct（纠正后 rerun）或 pause。')
  return lines.join('\n')
}

export function renderPauseComment(run, reason) {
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
  lines.push(...progressLinesOf(run))
  lines.push('')
  lines.push('> 可追加纠正评论后用 rerun 重跑；重跑会携带暂停前的输出与纠正。')
  return lines.join('\n')
}

export function renderTimeoutComment(run, digest, continuation) {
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
  lines.push(...progressLinesOf(run))
  lines.push('')
  lines.push('### 自动续跑')
  if (continuation !== undefined && continuation !== null && continuation.scheduled === true) {
    lines.push('- 计划：将在 ' + formatDuration(continuation.delayMs ?? 0) + ' 后自动从断点续跑（第 ' + ((Number(continuation.used) || 0) + 1) + '/' + continuation.max + ' 次自动续跑）')
    lines.push('- 自动续跑会新建一次运行（attempt 递增），携带本次输出、证据和已有纠正，从断点继续；到达上限后不再自动续跑。')
    lines.push('- 如不需要续跑：对本次运行调用 pause 可取消等待中的自动续跑。')
  } else if (continuation !== undefined && continuation !== null && continuation.enabled === false) {
    lines.push('- 未自动续跑：配置 subtaskTimeoutAutoContinue=false，保持暂停；可人工 correct 后 rerun。')
  } else if (continuation !== undefined && continuation !== null) {
    lines.push('- 未自动续跑：已达自动续跑上限（已用 ' + (Number(continuation.used) || 0) + '/' + continuation.max + ' 次），保持暂停；可人工 correct 后 rerun。')
  }
  lines.push('')
  lines.push(continuation?.scheduled === true
    ? '> 等待自动续跑期间保持 timed_out；从断点继续，优先在当前超时窗口内完成一个可验证阶段。'
    : '> 纠正建议：请收敛范围、先跑最小验证并汇报证据，然后在超时上限内重跑。可直接 correct 后 rerun。')
  return lines.join('\n')
}

export function renderCorrectionComment(run, text) {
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

export function renderReviewComment(run, verdict, text) {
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
    ? (run.scope === null || run.scope === undefined || run.scope.ok
      ? '> 独立审核通过，卡片移到 done。'
      : '> 独立审核通过，但范围护栏未通过或未核实，卡片保留在 in_review，不会自动移入 done；请修正 writeScopes 后重新 review，或由用户在宿主确认卡中确认验收（accept）。')
    : '> 独立审核退回，卡片回到 in_progress；可补充纠正后用 rerun 重跑。')
  return lines.join('\n')
}

export function renderReviewErrorComment(run, error) {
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
  lines.push('> 未经独立审核通过，也未获用户在宿主确认卡中确认验收：卡片不会进入 done。可重新发起 review，或由用户在宿主确认卡中确认验收（accept）。')
  return lines.join('\n')
}

export function renderAcceptComment(run, auth) {
  const lines = []
  lines.push(MARKER.accept(run))
  lines.push('## 小宝 · 交付验收（用户在宿主确认卡中确认）')
  lines.push('')
  lines.push('- 卡片：' + (run.taskIdentifier ?? run.taskId) + ' · 运行：' + run.runId + ' · attempt ' + run.attempt)
  lines.push('- 验收方式：宿主 userQuestions 确认卡，用户明确选择「确认验收」')
  lines.push('- 确认来源：' + (auth.confirmedBy ?? 'host-userQuestions') + (auth.sessionId ? ' · 会话 ' + auth.sessionId : ''))
  lines.push('- 验收前状态：' + auth.statusBefore + ' · 此前独立审核结论：' + (auth.reviewVerdictBefore ?? '无'))
  lines.push('- 验收时间：' + (auth.confirmedAt ? new Date(auth.confirmedAt).toISOString() : new Date().toISOString()))
  lines.push('')
  lines.push('### 执行者汇报')
  lines.push(truncate(String(run.workerDigest?.finalText ?? run.output ?? '').trim() || '（无）', 6000))
  lines.push('')
  lines.push('### 证据（自动从会话日志提取）')
  lines.push(...extractEvidenceLines(run.workerDigest ?? {}))
  lines.push(...progressLinesOf(run))
  if (run.scope !== null && run.scope !== undefined) {
    lines.push('')
    lines.push('### 范围护栏记录')
    lines.push('- 状态：' + (run.scope.ok ? '通过' : (run.scope.status === 'unverified' ? '未核实' : '越界拦截')))
    if (run.scope.message) lines.push('- 说明：' + run.scope.message)
  }
  lines.push('')
  lines.push('> 本次验收由用户在宿主确认卡中确认，已将卡片移到 done。')
  return lines.join('\n')
}

export function mergeDigest(previous, next) {
  if (previous === undefined || previous === null) return next
  if (next === undefined || next === null) return previous
  const prevTargets = Array.isArray(previous.writeTargets) ? previous.writeTargets : []
  const nextTargets = Array.isArray(next.writeTargets) ? next.writeTargets : []
  const seen = new Set()
  const writeTargets = []
  for (const target of [...prevTargets, ...nextTargets]) {
    const key = String(target?.path ?? '') + '\u0000' + String(target?.op ?? '') + '\u0000' + String(target?.tool ?? '')
    if (seen.has(key)) continue
    seen.add(key)
    writeTargets.push(target)
  }
  return {
    ...next,
    texts: next.texts.length > 0 ? next.texts : previous.texts,
    finalText: next.finalText !== '' ? next.finalText : previous.finalText,
    files: dedupe([...(Array.isArray(previous.files) ? previous.files : []), ...(Array.isArray(next.files) ? next.files : [])]).slice(0, 300),
    commands: dedupe([...(Array.isArray(previous.commands) ? previous.commands : []), ...(Array.isArray(next.commands) ? next.commands : [])]).slice(-80),
    writeTargets: writeTargets.slice(0, 500),
    turnEndReason: next.turnEndReason ?? previous.turnEndReason,
  }
}


/** 供工具渲染：把一次 action 的结果转成可读文本。 */
function briefSummaryLines(run) {
  const status = run?.briefStatus
  if (status === undefined || status === null) return []
  if (status === 'approved') {
    const scopes = Array.isArray(run.writeScopes) ? run.writeScopes : []
    return ['- 任务简报：已确认' + (run.briefCommentId ? '（评论 ' + run.briefCommentId + '）' : '') +
      (scopes.length > 0 ? ' · writeScopes：' + scopes.slice(0, 6).map((scope) => '`' + scope + '`').join('、') + (scopes.length > 6 ? ' 等 ' + scopes.length + ' 项' : '') : '')]
  }
  const reason = status === 'unapproved'
    ? '有简报但未获用户在宿主确认卡中批准（按卡片原文执行）'
    : status === 'error' ? '读取简报失败（按卡片原文执行）' : '未找到任务简报（按卡片原文执行）'
  return ['- 任务简报：' + reason]
}

function scopeSummaryLines(run) {
  const scope = run?.scope
  if (scope === null || scope === undefined || typeof scope !== 'object') return []
  const lines = ['- 范围护栏：' + scopeStatusText(scope)]
  if (String(scope.message ?? '').trim() !== '') lines.push('- 范围说明：' + truncate(String(scope.message).replace(/\s+/g, ' '), 300))
  return lines
}

function archiveSummaryLines(result) {
  const archive = result?.archive
  if (archive === null || archive === undefined || typeof archive !== 'object') return []
  const count = Number(archive.count) || 0
  if (count <= 0) return ['- 归档：暂无已归档运行记录']
  return ['- 归档：已归档 ' + count + ' 条' + (archive.lastArchivedAt ? '（最近 ' + archive.lastArchivedAt + '）' : '')]
}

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
    lines.push('', ...archiveSummaryLines(result))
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
    lines.push(...progressLinesOf({ liveProgress: result.liveProgress ?? run.liveProgress }))
    lines.push(...briefSummaryLines(run))
    lines.push(...scopeSummaryLines({ scope: result.scope ?? run.scope }))
    if (run.review !== null && run.review !== undefined) {
      lines.push('')
      lines.push('### 审核会话（' + run.review.sessionId + ' · ' + (run.review.verdict ?? 'pending') + '）')
      const text = String(result.reviewText ?? '').trim()
      lines.push(text === '' ? '（暂无审核输出）' : truncate(text, 4000))
    }
    lines.push('')
    lines.push('提示：status 看状态/截止时间/卡片状态；correct 追加纠正；pause 暂停；delete 删除非执行中的记录（仅记录，不改卡片）；rerun 重跑；review 发起独立审核；accept 会发宿主确认卡请真实用户确认验收。')
    lines.push(...archiveSummaryLines(result))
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
    lines.push(...briefSummaryLines(run))
    lines.push(...scopeSummaryLines(run))
    lines.push(...progressLinesOf(run))
    if (run.outputExcerpt) {
      lines.push('')
      lines.push('### 最新输出节选')
      lines.push(run.outputExcerpt)
    }
    lines.push(...archiveSummaryLines(result))
    return lines.join('\n')
  }
  return result.summary ?? JSON.stringify(result)
}
