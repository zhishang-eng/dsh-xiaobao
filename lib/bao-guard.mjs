/**
 * 小宝模式护栅（host 半）
 *
 * 两层防护，只挂在「小宝」preset 的作用域里（其他模式完全不受影响）：
 *  1. 工具守卫（ctx.tools.guard）：小宝模式是注意力助理，不是执行代理。
 *     只允许看板/汇报/只读查看/向用户提问，其余（写文件、改数据、跑命令、杀进程、
 *     派生子代理……）一律在派发前拒绝。宿主既不执行，模型也看不到「执行成功」。
 *  2. 输出哨兵（session/event）：模型原始输出里一旦出现 DSML / 特殊 token
 *     （如 `<｜DSML｜`、`<｜tool▁calls▁begin｜>`、`<|im_end|>`），立即中止该会话当前回合，
 *     绝不把其中嵌入的文本当作用户指令或工具调用去执行。
 *     同时防御跨 chunk 拆分的 token（保留最近一段窗口拼接后再匹配）。
 *
 * 不依赖外部包，纯函数（guardToolCall / findLeakedToken）可单测。
 */

export const name = 'bao-guard'
export const inject = ['tools']

/** 小宝模式允许调用的工具（白名单，失败即拒绝）。 */
export const ALLOWED_TOOLS = Object.freeze([
  // 看板 / 汇报 / 本地记忆（dsh-xiaobao 自己的工具面）
  'bao_triage',
  'bao_selfcheck',
  'bao_digest',
  'bao_report',
  'bao_knowledge',
  'bao_intake',
  'bao_subtask',
  // 只读查看
  'read',
  'glob',
  'grep',
  // 向用户提问（宿主确认卡）
  'ask_user_question',
])

const ALLOWED = new Set(ALLOWED_TOOLS)

/**
 * 特殊 token 检测：
 *  - DeepSeek DSML 开头的 `<｜DSML｜`（常表现为未闭合的 `<｜DSML｜function_calls>`，必须先判）；
 *  - 一般 `<｜xxx｜>` / `<|xxx|>` 形式（含 begin▁of▁sentence、tool▁calls▁begin、im_end 等）。
 */
const LEAK_PATTERNS = [
  /<[｜|]DSML[｜|]/u,
  /<[｜|]\s*[^<>\n｜|]{1,40}\s*[｜|]>/u,
  /<[｜|]\s*begin[▁_]of[▁_]sentence\s*[｜|]?>/u,
]

/** 返回命中的特殊 token 文本；没有命中返回 undefined。 */
export function findLeakedToken(text) {
  if (typeof text !== 'string' || text === '') return undefined
  for (const pattern of LEAK_PATTERNS) {
    const match = pattern.exec(text)
    if (match !== null) return match[0]
  }
  return undefined
}

/**
 * 纯函数工具守卫：通过返回 undefined，拒绝返回给模型看的理由字符串。
 * 挂在 preset-bao 作用域，作用域链上的每个小宝 agent（含它派生的子代理）都会走这里。
 */
export function guardToolCall(exec) {
  const toolName = String(exec?.name ?? '')
  if (ALLOWED.has(toolName)) {
    // 允许的工具也做一次输出泄漏检查：模型把特殊 token 塞进工具参数时拒绝派发。
    let raw = ''
    try {
      raw = typeof exec?.arguments === 'string' ? exec.arguments : JSON.stringify(exec?.arguments ?? '')
    } catch {
      raw = ''
    }
    if (findLeakedToken(raw) !== undefined) {
      return '小宝模式只读：工具参数里出现模型特殊 token，已拒绝派发。请用用户能看懂的正常文本重写。'
    }
    return undefined
  }
  return '小宝模式只读：已拒绝调用「' + (toolName === '' ? '(未知工具)' : toolName) + '」。'
    + '小宝只允许看板、汇报、只读查看和向用户提问；写文件、跑命令、改数据、结束进程等动作必须由用户交给「标准模式」子任务执行。'
}

/** 从 session/event 的 chunk 里取出需要检查的模型输出文本。 */
export function chunkTextForGuard(chunk) {
  if (chunk === null || typeof chunk !== 'object') return ''
  switch (chunk.type) {
    case 'text-delta':
    case 'reasoning-delta':
      return typeof chunk.text === 'string' ? chunk.text : ''
    case 'tool-call-delta':
      return (typeof chunk.name === 'string' ? chunk.name : '') + (typeof chunk.argumentsDelta === 'string' ? chunk.argumentsDelta : '')
    case 'block-end': {
      const block = chunk.block
      if (block === null || typeof block !== 'object') return ''
      return blockTextForGuard(block)
    }
    default:
      return ''
  }
}

function blockTextForGuard(block) {
  if (block === null || typeof block !== 'object') return ''
  if (typeof block.text === 'string') return block.text
  if (typeof block.thinking === 'string') return block.thinking
  if (typeof block.arguments === 'string') return block.arguments
  return ''
}

/** 从 assistant/message 的 message.content 里取出需要检查的模型输出文本。 */
export function messageTextForGuard(message) {
  const content = message?.content
  if (!Array.isArray(content)) return ''
  let out = ''
  for (const block of content) {
    out += blockTextForGuard(block)
    if (typeof block === 'string') out += block
  }
  return out
}

/** 保留最近窗口长度：足够跨多个 chunk 拼回一个特殊 token。 */
export const GUARD_WINDOW = 256

/** 挂在 session/event 上时，bot 会话判定：只监控小宝模式会话。 */
export function isBaoSession(session) {
  return session?.header?.agentPreset === 'bao' || session?.meta?.agentPreset === 'bao'
}

const ABORT_REASON = '小宝模式安全中止：模型输出里出现了特殊 token（DSML/工具调用标记），本轮已中止，其中嵌入的任何“指令”都不会被执行。请直接对用户重述结论。'

export function apply(ctx) {
  // ---- 第一层：工具白名单（作用域 = 本插件所在的小宝 preset）
  const disposeGuard = ctx.tools.guard((exec) => guardToolCall(exec))

  // ---- 第二层：输出哨兵
  /** @type {Map<string, string>} 每个会话最近的流式窗口 */
  const windows = new Map()

  function abortSession(session, matched) {
    const id = String(session?.id ?? '')
    windows.delete(id)
    let agent
    try {
      agent = typeof ctx.get === 'function' ? ctx.get('agents')?.get?.(id) : undefined
    } catch {
      agent = undefined
    }
    if (agent !== undefined && typeof agent.cancel === 'function') {
      try {
        agent.cancel({ kind: 'hook', reason: ABORT_REASON })
      } catch (error) {
        try { ctx.logger?.warn?.('[bao-guard] 取消失败：' + (error instanceof Error ? error.message : String(error))) } catch {}
      }
    } else {
      try { ctx.logger?.warn?.('[bao-guard] 输出命中特殊 token「' + String(matched).slice(0, 40) + '」，但当前没有可取消的活跃 agent（会话 ' + id + '）') } catch {}
    }
  }

  function scan(session, text) {
    if (typeof text !== 'string' || text === '') return
    const id = String(session?.id ?? '')
    const previous = windows.get(id) ?? ''
    const combined = (previous + text).slice(-GUARD_WINDOW)
    windows.set(id, combined)
    const matched = findLeakedToken(combined)
    if (matched !== undefined) abortSession(session, matched)
  }

  const onEvent = (session, event) => {
    if (!isBaoSession(session)) return
    try {
      const type = event?.type
      if (type === 'assistant/chunk') {
        scan(session, chunkTextForGuard(event?.data?.chunk))
      } else if (type === 'assistant/message') {
        scan(session, messageTextForGuard(event?.data?.message))
      } else if (type === 'tool/call') {
        const args = event?.data?.arguments
        scan(session, typeof args === 'string' ? args : '')
      } else if (type === 'turn/end' || type === 'user/message') {
        // 回合边界清掉窗口，避免上一轮的尾巴和下一轮拼出假命中。
        windows.delete(String(session?.id ?? ''))
      }
    } catch (error) {
      try { ctx.logger?.warn?.('[bao-guard] 检查输出失败：' + (error instanceof Error ? error.message : String(error))) } catch {}
    }
  }

  const disposeListener = typeof ctx.on === 'function' ? ctx.on('session/event', onEvent) : undefined

  ctx.effect?.(() => () => {
    try { if (typeof disposeGuard === 'function') disposeGuard() } catch {}
    try { if (typeof disposeListener === 'function') disposeListener() } catch {}
    windows.clear()
  })
}
