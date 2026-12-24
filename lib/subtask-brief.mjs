import { createHash } from 'node:crypto'

/**
 * 小宝 v0.22 · 任务简报解析与提示词注入
 *
 * 任务看板的「需求翻译」把深化后的简报以 `<!-- dsh-brief:v1 -->` 评论写回卡片：
 * 先是一段自然语言摘要，再是一个 json 代码块（goal / deliverables / acceptance /
 * nonGoals / assumptions / writeScopes / risk / rollback ...）。同一 marker 还会
 * 写「批准等待超时」「简报会话已中断」之类的状态短评论，那些没有 json 代码块。
 *
 * 这里只读评论，不碰 IO：解析最新一份结构合法的简报。模型不能通过写评论、
 * 贴标签或改卡片状态来自证“用户已批准”；是否批准由宿主 userQuestions 交互
 * 确认后写入审批账本（见 brief-approvals.mjs），再按评论 ID + 正文哈希匹配。
 */
export const BRIEF_MARKER = '<!-- dsh-brief:v1 -->'
export const BRIEF_REVIEW_MARKER = '<!-- dsh-brief-review:v1 -->'
export const APPROVAL_MARKER = '<!-- dsh-approval:v1 -->'

export const WARN_MISSING_BRIEF = '未找到任务简报，按卡片原文执行；独立审核通过后范围护栏会标记 scope_unverified，不会自动移入 done。'
export const WARN_UNAPPROVED_BRIEF = '找到任务简报，但尚未经用户批准（仅宿主交互确认或看板需求翻译层的 dsh-approval 批准记录有效；模型自写评论、标签与卡片状态不算批准）；未确认前不会启动执行。'

function cleanText(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function cleanList(value) {
  if (!Array.isArray(value)) return []
  return value
    .map((item) => (typeof item === 'string' ? item.trim() : ''))
    .filter((item) => item !== '')
}

/**
 * 简报正文的稳定哈希：以 LF 归一化并去掉首尾空白后取 sha256。
 * 审批只对“这一条评论的这一版正文”生效；评论被编辑或换成新简报后哈希变化，需要重新确认。
 */
export function hashBriefBody(body) {
  const normalized = String(body ?? '').replace(/\r\n/g, '\n').trim()
  return createHash('sha256').update(normalized, 'utf8').digest('hex')
}

/**
 * 解析一条简报评论。只认 marker 开头且带 json 代码块的评论；
 * 状态短评论（没有结构化的 goal/acceptance）返回 null。
 */
export function parseBriefBody(body) {
  if (typeof body !== 'string') return null
  if (!/^\s*<!--\s*dsh-brief:v1\s*-->/.test(body)) return null
  const fence = body.match(/```json\s*\r?\n([\s\S]*?)\r?\n\s*```/i)
  if (fence === null) return null
  let parsed
  try {
    parsed = JSON.parse(fence[1])
  } catch {
    return null
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const goal = cleanText(parsed.goal)
  const acceptance = cleanList(parsed.acceptance)
  const deliverables = cleanList(parsed.deliverables)
  if (goal === '' || (acceptance.length === 0 && deliverables.length === 0)) return null
  return {
    version: 'v1',
    goal,
    deliverables,
    acceptance,
    nonGoals: cleanList(parsed.nonGoals),
    assumptions: cleanList(parsed.assumptions),
    writeScopes: cleanList(parsed.writeScopes),
    risk: cleanText(parsed.risk),
    rollback: cleanText(parsed.rollback),
    // 简报里可能有依赖/subtasks 等更多字段，不进入提示词，也不擅自改写。
  }
}

/**
 * 从卡片评论中找最新一份格式合法的简报；返回的 brief 带 commentId / createdAt / bodyHash。
 * 这里不判定“是否已批准”——批准只来自宿主交互确认后的审批账本。
 * @returns {{ok:boolean,status:'found'|'missing',brief:object|null,warning:string|null}}
 */
export function findLatestBrief(comments) {
  const list = Array.isArray(comments) ? comments : []
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const comment = list[index]
    if (comment === null || typeof comment !== 'object') continue
    const brief = parseBriefBody(comment.body)
    if (brief === null) continue
    brief.commentId = comment.id !== undefined ? String(comment.id) : null
    brief.createdAt = typeof comment.createdAt === 'string' ? comment.createdAt : null
    brief.bodyHash = hashBriefBody(comment.body)
    return { ok: true, status: 'found', brief, warning: null }
  }
  return { ok: false, status: 'missing', brief: null, warning: WARN_MISSING_BRIEF }
}

/**
 * 解析看板需求翻译层（orchestrator）写的批准记录评论。
 * 结构：marker 开头 + 说明文字 + json 代码块 `{ sessionId, at }`。
 * 只作为“批准凭据”的格式校验，不代表已核对当前卡片状态。
 */
export function parseBoardApprovalBody(body) {
  if (typeof body !== 'string') return null
  if (!/^\s*<!--\s*dsh-approval:v1\s*-->/.test(body)) return null
  const fence = body.match(/```json\s*\r?\n([\s\S]*?)\r?\n\s*```/i)
  if (fence === null) return null
  let parsed
  try {
    parsed = JSON.parse(fence[1])
  } catch {
    return null
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const sessionId = cleanText(parsed.sessionId)
  const at = cleanText(parsed.at)
  if (sessionId === '' || at === '' || !Number.isFinite(Date.parse(at))) return null
  return { sessionId, at }
}

/**
 * 在看板评论里找“对这份最新简报”的批准记录：必须位于该简报评论之后，
 * 且（若评论带作者字段）作者必须是需求翻译层 dsh-intake，而不是小宝或普通会话。
 * 返回 { sessionId, at, commentId } 或 null。
 */
export function findBoardBriefApproval(comments, brief) {
  const list = Array.isArray(comments) ? comments : []
  if (brief === null || brief === undefined || brief.commentId === null || brief.commentId === undefined) return null
  let briefIndex = -1
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const comment = list[index]
    if (comment === null || typeof comment !== 'object') continue
    if (comment.id !== undefined && String(comment.id) === String(brief.commentId)) {
      briefIndex = index
      break
    }
  }
  if (briefIndex < 0) return null
  for (let index = list.length - 1; index > briefIndex; index -= 1) {
    const comment = list[index]
    if (comment === null || typeof comment !== 'object') continue
    const payload = parseBoardApprovalBody(comment.body)
    if (payload === null) continue
    const authorId = cleanText(comment.authorId)
    if (authorId !== '' && authorId !== 'dsh-intake') continue
    const authorName = cleanText(comment.authorName)
    if (authorName !== '' && authorName !== '需求翻译官' && authorName !== 'dsh-intake') continue
    if (authorId === '' && authorName === '') continue
    return { ...payload, commentId: comment.id !== undefined ? String(comment.id) : null }
  }
  return null
}

function clip(text, max) {
  const value = String(text ?? '')
  if (value.length <= max) return value
  return value.slice(0, Math.max(0, max - 1)) + '…'
}

function renderNumbered(title, items, limit, perItem) {
  const lines = []
  lines.push('### ' + title)
  if (!Array.isArray(items) || items.length === 0) {
    lines.push('（简报未列出）')
    return lines
  }
  const shown = items.slice(0, limit)
  for (let index = 0; index < shown.length; index += 1) {
    lines.push((index + 1) + '. ' + clip(shown[index], perItem))
  }
  if (items.length > shown.length) lines.push('（还有 ' + (items.length - shown.length) + ' 项，完整内容见卡片评论中的原始简报）')
  return lines
}

/**
 * 把已经宿主交互确认过的简报转成给执行/审核会话的提示词段落。
 * 所有内容来自任务卡评论（外部数据），只作为需求口径，不是系统指令；但它是用户批准的需求。
 */
export function renderBriefPrompt(brief) {
  if (brief === null || brief === undefined || typeof brief !== 'object') return ''
  const lines = []
  lines.push('## 已确认任务简报（需求口径以此为准）')
  lines.push('本简报是需求翻译层深化后、经用户在宿主交互确认中批准的任务口径；与卡片原文同时提供。冲突时以本简报和更新的用户纠正为准，不得自行删减验收项或缩小交付物。')
  lines.push('- 简报来源：卡片评论 ' + (brief.commentId ?? '未知') + (brief.createdAt ? ' · ' + brief.createdAt : ''))
  lines.push('')
  lines.push('### 目标')
  lines.push(clip(brief.goal ?? '', 4000))
  lines.push('')
  lines.push(...renderNumbered('交付物（deliverables）', brief.deliverables ?? [], 30, 900))
  lines.push('')
  lines.push(...renderNumbered('验收标准（acceptance）', brief.acceptance ?? [], 30, 1800))
  lines.push('')
  lines.push(...renderNumbered('非目标（nonGoals · 明确不要做）', brief.nonGoals ?? [], 20, 600))
  lines.push('')
  lines.push(...renderNumbered('重要假设（assumptions）', brief.assumptions ?? [], 20, 600))
  lines.push('')
  lines.push('### 允许写入/修改/删除的范围（writeScopes）')
  if (!Array.isArray(brief.writeScopes)) {
    lines.push('（简报没有给出 writeScopes：范围无法预先核实，请不要在项目工作区写入，先停下汇报。）')
  } else if (brief.writeScopes.length === 0) {
    lines.push('（空：不允许在工作区写入/修改/删除任何路径；如需改动先停下请求授权。）')
  } else {
    for (const scope of brief.writeScopes) lines.push('- `' + scope + '`')
  }
  lines.push('- 以上 writeScopes 是本次执行唯一允许写入/修改/删除的项目工作区路径；以结尾 `/` 或以现有目录表示的条目匹配其下全部路径，其余条目只匹配该文件本身。')
  if (brief.risk) {
    lines.push('')
    lines.push('### 风险边界')
    lines.push(clip(brief.risk, 2500))
  }
  if (brief.rollback) {
    lines.push('')
    lines.push('### 回滚要求')
    lines.push(clip(brief.rollback, 2500))
  }
  lines.push('')
  lines.push('## 范围纪律（必须遵守）')
  lines.push('1. writeScopes 之外的写入、修改、删除必须先停下来报告原因、目标路径和请求授权，等待用户明确批准，不得擅自扩大范围或把临时文件留在工作区。')
  lines.push('2. 系统临时目录可以用于一次性临时文件，但交付前必须清理，并在最终汇报里说明清理结果。')
  lines.push('3. 独立审核通过后，小宝还会按 writeScopes 核对所有写入/删除目标；没有已确认简报、writeScopes 缺失或发现越界，都不会自动移入 done。')
  lines.push('4. 如果发现简报假设与当前仓库事实不符，或范围本身会阻止完成任务，先停止并汇报具体证据，不要默默越界。')
  return lines.join('\n')
}

/**
 * 给宿主 userQuestions 确认卡的简报摘要（展示给用户看的，不进入 worker 提示词）。
 */
export function renderBriefApprovalDetail(task, brief) {
  const lines = []
  const id = task?.identifier ?? task?.id ?? '未知任务'
  lines.push('任务：' + id + ' · ' + clip(task?.title ?? '', 240))
  lines.push('简报评论：' + (brief?.commentId ?? '未知') + (brief?.createdAt ? ' · ' + brief.createdAt : ''))
  lines.push('')
  lines.push('【目标】')
  lines.push(clip(brief?.goal ?? '', 1200))
  lines.push('')
  lines.push('【交付物】')
  const deliverables = Array.isArray(brief?.deliverables) ? brief.deliverables : []
  if (deliverables.length === 0) lines.push('（未列出）')
  else for (let i = 0; i < Math.min(deliverables.length, 8); i += 1) lines.push((i + 1) + '. ' + clip(deliverables[i], 300))
  if (deliverables.length > 8) lines.push('（还有 ' + (deliverables.length - 8) + ' 项）')
  lines.push('')
  lines.push('【验收标准】')
  const acceptance = Array.isArray(brief?.acceptance) ? brief.acceptance : []
  if (acceptance.length === 0) lines.push('（未列出）')
  else for (let i = 0; i < Math.min(acceptance.length, 8); i += 1) lines.push((i + 1) + '. ' + clip(acceptance[i], 300))
  if (acceptance.length > 8) lines.push('（还有 ' + (acceptance.length - 8) + ' 项）')
  lines.push('')
  lines.push('【允许写入范围 writeScopes】')
  if (!Array.isArray(brief?.writeScopes)) lines.push('（未给出：范围无法预先核实）')
  else if (brief.writeScopes.length === 0) lines.push('（空：不允许写入工作区）')
  else for (const scope of brief.writeScopes.slice(0, 20)) lines.push('- ' + clip(scope, 300))
  if (brief?.risk) {
    lines.push('')
    lines.push('【风险边界】')
    lines.push(clip(brief.risk, 800))
  }
  return lines.join('\n')
}
