/**
 * 小宝子任务 · 纯函数层：提示词、会话摘要、审核结论解析、评论/结果渲染（v0.10.1 从 lib/subtask.mjs 拆出）
 *
 * 这一层不碰 IO、定时器与状态机，方便单测与复用；状态机在 lib/subtask.mjs，落盘在 lib/subtask-store.mjs。
 */
export const DEFAULT_TIMEOUT_MINUTES = 30
export const MAX_TIMEOUT_MS = 24 * 60 * 60 * 1000
export const DEFAULT_REVIEW_TIMEOUT_MINUTES = 15
export const MAX_REVIEW_TIMEOUT_MS = 6 * 60 * 60 * 1000
export const STANDARD_MODE = 'standard'

export const ACTIVE_STATUSES = ['starting', 'running']
export const WAITING_REVIEW_STATUSES = ['awaiting_review', 'review_error']
export const RERUNNABLE_STATUSES = ['paused', 'timed_out', 'failed', 'changes_requested', 'review_error', 'awaiting_review', 'interrupted']
export const ACCEPTABLE_STATUSES = ['awaiting_review', 'changes_requested', 'review_error', 'passed']

export const MARKER = {
  result: (run) => '<!-- bao:subtask-result run=' + run.runId + ' attempt=' + run.attempt + ' -->',
  correction: (run) => '<!-- bao:subtask-correction run=' + run.runId + ' attempt=' + run.attempt + ' -->',
  pause: (run) => '<!-- bao:subtask-pause run=' + run.runId + ' attempt=' + run.attempt + ' -->',
  timeout: (run) => '<!-- bao:subtask-timeout run=' + run.runId + ' attempt=' + run.attempt + ' -->',
  review: (run) => '<!-- bao:subtask-review run=' + run.runId + ' attempt=' + run.attempt + ' -->',
  reviewError: (run) => '<!-- bao:subtask-review-error run=' + run.runId + ' attempt=' + run.attempt + ' -->',
  accept: (run) => '<!-- bao:subtask-accept run=' + run.runId + ' attempt=' + run.attempt + ' -->',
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

export function collectCallEvidence(name, args, files, commands) {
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

export function extractEvidenceLines(digest) {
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

export function buildWorkerPrompt({ task, project, cwd, runId, attempt, extra, corrections, previous }) {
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
  lines.push('3. 检查是否越界、是否漏项、证据是否足以支撑验收。')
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
  lines.push('')
  lines.push('> 可追加纠正评论后用 rerun 重跑；重跑会携带暂停前的输出与纠正。')
  return lines.join('\n')
}

export function renderTimeoutComment(run, digest) {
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
    ? '> 独立审核通过，卡片移到 done。'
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
  lines.push('> 未经独立审核通过，也未获用户明确授权小宝验收：卡片不会进入 done。可重新发起 review，或用户明确授权后用 accept。')
  return lines.join('\n')
}

export function renderAcceptComment(run, auth) {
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

export function mergeDigest(previous, next) {
  if (previous === undefined || previous === null) return next
  if (next === undefined || next === null) return previous
  return {
    ...next,
    texts: next.texts.length > 0 ? next.texts : previous.texts,
    finalText: next.finalText !== '' ? next.finalText : previous.finalText,
    turnEndReason: next.turnEndReason ?? previous.turnEndReason,
  }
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
