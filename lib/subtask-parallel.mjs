/**
 * 小宝 · 真子智能体编排（v0.21）
 *
 * 纯函数：只从宿主 session 事件流里还原「执行者派生了哪些子智能体、还在不在跑」，
 * 不调用宿主 API、不读文件、不改状态。供状态机（lib/subtask.mjs）与渲染层（lib/subtask-render.mjs）共用。
 *
 * 实测宿主语义（dsh-subagent）：
 *  - `subagent` / `subagent_fork` 工具调用成功 → tool/result 返回 { kind: 'activation', name }；
 *  - 子智能体结束（成功/失败/中断）→ 宿主追加一条 user/message 事件，
 *    source.kind === 'subagent-settled'，带 summary / stopReason / senderSessionId；
 *  - 用 send_message 给已结算的子智能体发消息会把它重新激活，之后还会再来一条结算通知；
 *  - 父回合可以在子智能体仍活跃时结束（yield 等结果），结束时并无「任务完成」语义。
 * 因此必须在回合结束之外单独判断「子智能体是否还在跑 / 结算通知是否已被处理」。
 */

const SUBAGENT_TOOLS = new Set(['subagent', 'subagent_fork'])
const SETTLED_KIND = 'subagent-settled'

function messageText(message) {
  if (message === null || message === undefined) return ''
  const content = message.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => (block && block.type === 'text' && typeof block.text === 'string' ? block.text : ''))
    .filter((text) => text !== '')
    .join('\n')
}

function trimName(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** 从 subagent 工具结果里解析子智能体名字（结构化 JSON 优先，兼容渲染后的文本）。 */
export function parseActivationName(resultText, callArgs) {
  const text = String(resultText ?? '').trim()
  const candidates = [text]
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start >= 0 && end > start) candidates.push(text.slice(start, end + 1))
  for (const candidate of candidates) {
    if (candidate === '') continue
    try {
      const parsed = JSON.parse(candidate)
      if (parsed !== null && typeof parsed === 'object') {
        if (typeof parsed.name === 'string' && parsed.name.trim() !== '') {
          // 只认激活/启动类结构，避免把普通 JSON 里的 name 误当子智能体。
          if (parsed.kind === undefined || parsed.kind === 'activation' || parsed.kind === 'started') return parsed.name.trim()
        }
      }
    } catch {
      // 不是 JSON，继续下面的文本解析。
    }
  }
  const started = text.match(/started\s+subagent\s+[`"'“]?([A-Za-z0-9_.-]+)/i)
  if (started !== null) return started[1]
  const named = text.match(/"name"\s*:\s*"([A-Za-z0-9_.-]+)"/)
  if (named !== null) return named[1]
  if (callArgs !== null && typeof callArgs === 'object' && typeof callArgs.name === 'string' && callArgs.name.trim() !== '') {
    return callArgs.name.trim()
  }
  return ''
}

function parseArgs(raw) {
  if (raw !== null && typeof raw === 'object') return raw
  if (typeof raw !== 'string') return {}
  try {
    const parsed = JSON.parse(raw)
    return parsed !== null && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function noticeTextOf(event) {
  const data = event?.data ?? {}
  const message = data.message ?? {}
  const text = messageText(message)
  if (text !== '') return text
  if (typeof data.content === 'string') return data.content
  const source = data.source ?? message.source ?? event?.source
  if (typeof source?.summary === 'string') return source.summary
  return ''
}

/** 依据结算文案识别是哪个子智能体；优先在已知活跃子智能体里按名字匹配。 */
function identifySettledChild(text, activeNames, children) {
  const haystack = String(text ?? '')
  if (haystack === '') return ''
  const known = Array.from(children.keys())
  const matches = known
    .filter((name) => haystack.includes(name))
    .sort((a, b) => b.length - a.length)
  if (matches.length > 0) return matches[0]
  const regex = haystack.match(/subagent\s+[`"'“]?([A-Za-z0-9_.-]+)/i)
  if (regex !== null) {
    const name = regex[1]
    if (children.has(name)) return name
  }
  if (activeNames.length === 1) return activeNames[0]
  return ''
}

/**
 * 还原子智能体活动状态。返回的 active 为当前仍活跃的子智能体名字（按激活顺序），
 * lastTurnEndIndex / lastSettlementIndex 用于判断「最后一条结算通知是否已被父回合处理」。
 */
export function analyzeSubagents(events) {
  const list = Array.isArray(events) ? events : []
  const calls = new Map()
  const children = new Map()
  let activeNames = []
  let started = 0
  let settled = 0
  let failed = 0
  let resumed = 0
  let lastTurnEndIndex = -1
  let lastSettlementIndex = -1
  let lastNotice = ''
  let unmatchedSettlements = 0

  function childOf(name) {
    let child = children.get(name)
    if (child === undefined) {
      child = { name, status: 'active', stopReason: '', summary: '', activations: 0, settlements: 0 }
      children.set(name, child)
    }
    return child
  }

  for (let index = 0; index < list.length; index += 1) {
    const event = list[index]
    if (event === null || typeof event !== 'object') continue
    if (event.type === 'assistant/message') {
      const content = event.data?.message?.content
      if (!Array.isArray(content)) continue
      for (const block of content) {
        if (block === null || typeof block !== 'object') continue
        if (block.type !== 'tool-call' || block.id === undefined || block.id === null) continue
        const name = String(block.name ?? '')
        if (SUBAGENT_TOOLS.has(name) || name === 'send_message') {
          calls.set(block.id, { tool: name, args: parseArgs(block.arguments) })
        }
      }
    } else if (event.type === 'tool/result') {
      const message = event.data?.message
      if (message === null || typeof message !== 'object') continue
      const call = calls.get(message.toolCallId)
      if (call === undefined) continue
      const isError = message.isError === true
      if (SUBAGENT_TOOLS.has(call.tool)) {
        if (isError) continue
        const name = parseActivationName(messageText(message), call.args)
        if (name === '') continue
        const child = childOf(name)
        if (child.status !== 'active') child.status = 'active'
        if (!activeNames.includes(name)) activeNames.push(name)
        child.activations += 1
        started += 1
        // 每次激活都重置本次结算信息，避免把上一次的失败原因带给新一轮。
        child.stopReason = ''
        child.summary = ''
      } else if (call.tool === 'send_message') {
        if (isError) continue
        const agentName = trimName(call.args?.agent)
        if (agentName === '' || !children.has(agentName)) continue
        const child = children.get(agentName)
        if (child.status !== 'active') {
          child.status = 'active'
          child.stopReason = ''
          child.summary = ''
          if (!activeNames.includes(agentName)) activeNames.push(agentName)
          resumed += 1
        }
      }
    } else if (event.type === 'user/message') {
      const data = event.data ?? {}
      const message = data.message ?? {}
      const source = data.source ?? message.source ?? event.source
      if (source === null || typeof source !== 'object' || source.kind !== SETTLED_KIND) continue
      const text = noticeTextOf(event)
      lastSettlementIndex = index
      lastNotice = text
      const name = identifySettledChild(text, activeNames, children)
      if (name === '' || !children.has(name)) {
        unmatchedSettlements += 1
        continue
      }
      const child = children.get(name)
      child.status = 'settled'
      child.stopReason = trimName(source.stopReason)
      child.summary = text
      child.settlements += 1
      activeNames = activeNames.filter((item) => item !== name)
      settled += 1
      if (child.stopReason !== '' && child.stopReason !== 'completed') failed += 1
      else if (child.stopReason === '' && /\b(failed|error|interrupted|aborted)\b/i.test(text)) failed += 1
    } else if (event.type === 'turn/end') {
      lastTurnEndIndex = index
    }
  }

  const waitingForSubagents = activeNames.length > 0 || lastSettlementIndex > lastTurnEndIndex
  return {
    started,
    settled,
    failed,
    resumed,
    active: [...activeNames],
    children: Array.from(children.values()).map((child) => ({ ...child })),
    lastTurnEndIndex,
    lastSettlementIndex,
    lastNotice,
    unmatchedSettlements,
    waitingForSubagents,
  }
}

/** 写入 digest / 进度的紧凑快照（可 JSON 落盘）。 */
export function subagentSummaryOf(activity) {
  if (activity === null || typeof activity !== 'object') return null
  return {
    started: Number(activity.started) || 0,
    settled: Number(activity.settled) || 0,
    failed: Number(activity.failed) || 0,
    active: Array.isArray(activity.active) ? [...activity.active] : [],
    children: (Array.isArray(activity.children) ? activity.children : []).map((child) => ({
      name: child.name,
      status: child.status,
      stopReason: child.stopReason || '',
      summary: child.summary || '',
      activations: Number(child.activations) || 0,
    })),
    waitingForSubagents: activity.waitingForSubagents === true,
  }
}

/** 证据行：给执行结果评论 / 独立审核提示词看的事实。 */
export function formatSubagentEvidenceLines(subagents) {
  if (subagents === null || subagents === undefined || typeof subagents !== 'object') return []
  const started = Number(subagents.started) || 0
  const settled = Number(subagents.settled) || 0
  const failed = Number(subagents.failed) || 0
  const active = Array.isArray(subagents.active) ? subagents.active : []
  if (started === 0 && settled === 0 && active.length === 0 && (subagents.children?.length ?? 0) === 0) {
    return ['- 子智能体：未观察到派生子智能体（仅主执行者串行执行）']
  }
  const lines = []
  lines.push('- 子智能体（实测事件）：启动 ' + started + ' 次 · 已结算 ' + settled + ' 个' + (failed > 0 ? '（其中异常/失败 ' + failed + ' 个）' : '') + ' · ' + (active.length > 0 ? '仍在运行：' + active.map((name) => '`' + name + '`').join('、') : '当前无运行中'))
  for (const child of (Array.isArray(subagents.children) ? subagents.children : []).slice(0, 12)) {
    const state = child.status === 'settled'
      ? '已结算' + (child.stopReason ? '（' + child.stopReason + '）' : '')
      : '运行中'
    const note = child.status === 'settled' && child.summary ? '：' + String(child.summary).replace(/\s+/g, ' ').slice(0, 160) : ''
    lines.push('  - `' + child.name + '`：' + state + note)
  }
  return lines
}
