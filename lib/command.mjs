/**
 * 企微消息 → 小宝指令（纯解析，无副作用，可单测）。
 *
 * 既认命令行，也认人话：
 *   看板 / 现在怎么样 / 今天有什么
 *   开始 1 / 开工第1件 / 把第1件开了 / 推进 工单管道
 *   状态 2 / 看看第2件 / 工单管道卡在哪
 *   交办 项目：一句话 [验收：…] / 记一下：一句话
 *   帮助
 */

export const HELP_TEXT = [
  '小宝 · 企微指令（说人话也认）',
  '· 看板 / 现在怎么样：等你拍板 / 该做 / 在推进 / 风险',
  '· 开工第1件 / 开始 1 / 把第1件开了：推进 in_progress，看板自动派单',
  '· 第2件怎么样 / 状态 2 / 工单管道卡在哪：看一张卡',
  '· 交办 项目：一句话 [验收：…] / 记一下：…：建卡 + 本地六段稿',
  '· 帮助：这份菜单',
].join('\n')

const CN_NUM = {
  一: '1',
  二: '2',
  两: '2',
  三: '3',
  四: '4',
  五: '5',
  六: '6',
  七: '7',
  八: '8',
  九: '9',
  十: '10',
}

function clean(value) {
  return String(value ?? '')
    .trim()
    .replace(/^[「『“‘"']+/, '')
    .replace(/[」』”’"']+$/, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/** 把「第 2 件」「2 号」「第二件」归一成序号字符串；不是序号返回 ''。 */
function ordinalOf(text) {
  const match = text.match(/(?:第\s*)?([0-9]+|[一二两三四五六七八九十])\s*(?:件|个|条|张|号)?/)
  if (match === null) return ''
  const raw = match[1]
  return CN_NUM[raw] ?? raw
}

/** 从「开始 工单管道」这类句子取目标：序号 / 卡号 / 标题片段。 */
function targetOf(text) {
  const trimmed = text.trim()
  if (trimmed === '') return ''
  const ordinal = ordinalOf(trimmed)
  if (ordinal !== '' && trimmed.length <= 12 && /^(?:第\s*)?[0-9一二两三四五六七八九十]+\s*(?:件|个|条|张|号)?$/.test(trimmed)) {
    return ordinal
  }
  return trimmed
}

const START_VERBS = /^(?:开始|开工|启动|推进|开跑|跑起来|开了|动工)\s*[:：]?\s*/
const STATUS_VERBS = /^(?:状态|进度|详情|看看|看一下|看下|查一下|查)\s*/
const INTAKE_VERBS = /^(?:交办|安排任务|安排|记一下|帮我记|记个|新建任务|加个任务|新任务)\s*[:：]?\s*/

export function parseCommand(input) {
  const text = clean(input)
  if (text === '') return { kind: 'help' }
  if (/^(帮助|help|命令|菜单|怎么用|你会什么|你能干什么|\?|？)$/i.test(text)) return { kind: 'help' }

  // 交办优先：「交办 查询系统：把 X」里可能含「开工」等词
  const intakeMatch = text.match(INTAKE_VERBS)
  if (intakeMatch !== null && intakeMatch[0].length < text.length) {
    const body = clean(text.slice(intakeMatch[0].length))
    if (body === '') return { kind: 'help' }
    let request = body
    let project = ''
    let acceptance = ''
    const projectMatch = body.match(/^([^：:]{1,24})[：:]([\s\S]+)$/)
    if (projectMatch !== null) {
      project = clean(projectMatch[1])
      request = clean(projectMatch[2])
    }
    const acceptanceMatch = request.match(/^(.*?)\s*[，,]?\s*验收\s*[:：]\s*([\s\S]+)$/)
    if (acceptanceMatch !== null) {
      request = clean(acceptanceMatch[1])
      acceptance = clean(acceptanceMatch[2])
    }
    if (request === '') return { kind: 'help' }
    return { kind: 'intake', project, request, acceptance }
  }

  // 「把第1件开了」「第1件开工」：动词在后
  const suffixStart = text.match(/^(?:把)?\s*((?:第\s*)?[0-9一二两三四五六七八九十]+\s*(?:件|个|条|张|号)?)\s*(?:开|开工|干|跑|推进|启动)/)
  if (suffixStart !== null) return { kind: 'start', id: ordinalOf(suffixStart[1]) || suffixStart[1] }

  const start = text.match(START_VERBS)
  if (start !== null) {
    const target = clean(text.slice(start[0].length))
    if (target === '') return { kind: 'triage' }
    return { kind: 'start', id: targetOf(target) }
  }

  const status = text.match(STATUS_VERBS)
  if (status !== null) {
    const target = clean(text.slice(status[0].length))
    if (target === '') return { kind: 'triage' }
    if (/^(现在|今天|整体|全局|所有|全部|啥情况)/.test(target)) return { kind: 'triage' }
    return { kind: 'status', id: targetOf(target) }
  }

  // 「第2件怎么样」「工单管道卡在哪」：动词在尾
  const suffixStatus = text.match(/^([\s\S]{1,40}?)\s*(?:卡在哪|到哪了|进展如何|怎么样了|怎样了|怎么样|状态)$/)
  if (suffixStatus !== null) {
    const target = clean(suffixStatus[1])
    if (/^(现在|今天|整体|全局|所有|全部|看板)/.test(target)) return { kind: 'triage' }
    if (target !== '') return { kind: 'status', id: targetOf(target) }
  }

  if (/^(看板|简报|分诊|triage|现在怎么样|现在|怎么样|今天有什么|有什么|待办|全貌)/i.test(text)) {
    return { kind: 'triage' }
  }

  return { kind: 'unknown' }
}
