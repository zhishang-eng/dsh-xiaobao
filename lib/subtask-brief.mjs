/**
 * 小宝 v0.19 · 已批准任务简报解析与提示词注入
 *
 * 任务看板的「需求翻译」把深化后的简报以 `<!-- dsh-brief:v1 -->` 评论写回卡片：
 * 先是一段自然语言摘要，再是一个 json 代码块（goal / deliverables / acceptance /
 * nonGoals / assumptions / writeScopes / risk / rollback ...）。同一 marker 还会
 * 写「批准等待超时」「简报会话已中断」之类的状态短评论，那些没有 json 代码块。
 *
 * 这里只读评论与卡片标签，不碰 IO：解析最新一份结构合法的简报，并确认它确实
 * 有用户明确批准放行的记录（用户批准评论或 intake:approved 标签），绝不把
 * todo / in_progress 等卡片状态当成“已批准”。
 */
export const BRIEF_MARKER = '<!-- dsh-brief:v1 -->'
export const BRIEF_REVIEW_MARKER = '<!-- dsh-brief-review:v1 -->'

export const WARN_MISSING_BRIEF = '未找到已批准的任务简报，按卡片原文执行；独立审核通过后范围护栏会标记 scope_unverified，不会自动移入 done。'
export const WARN_UNAPPROVED_BRIEF = '找到任务简报，但未找到用户批准放行记录（评论或 intake:approved 标签）；按卡片原文执行，独立审核通过后范围护栏不会自动放行。'

function cleanText(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function cleanList(value) {
  if (!Array.isArray(value)) return []
  return value
    .map((item) => (typeof item === 'string' ? item.trim() : ''))
    .filter((item) => item !== '')
}

function labelNamesOf(task) {
  const raw = Array.isArray(task?.labels) ? task.labels : []
  const names = []
  for (const label of raw) {
    if (typeof label === 'string') names.push(label)
    else if (label && typeof label === 'object') {
      for (const key of ['name', 'label', 'id', 'title']) {
        if (typeof label[key] === 'string') names.push(label[key])
      }
    }
  }
  return names.map((name) => name.trim()).filter((name) => name !== '')
}

/** 评论是否带已批准简报的明确用户放行记录（不是状态短评论、也不是审核评论）。 */
export function isApprovalComment(body) {
  if (typeof body !== 'string') return false
  if (body.includes('<!-- dsh-brief:') || body.includes('<!-- dsh-brief-review:') || body.includes('<!-- bao:')) return false
  const text = body.replace(/\s+/g, ' ')
  if (/未批准|未经批准|尚未批准|待批准|等待批准|不批准|未获批准|拒绝批准/.test(text)) return false
  return /用户批准放行|用户(?:(?:已|明确|亲自|已经)+)?批准|批准放行|intake:approved|已获用户明确批准|用户(?:于[^。]{0,120})?明确选择[：:]?\s*\*{0,2}批准|明确选择[：:]?\s*\*{0,2}批准/.test(text)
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
 * 从卡片评论中找最新一份格式合法、且之后有用户明确批准记录的简报。
 * @returns {{ok:boolean,status:'approved'|'missing'|'unapproved'|'invalid',approved:boolean,brief:object|null,warning:string|null}}
 */
export function findApprovedBrief(task, comments) {
  const list = Array.isArray(comments) ? comments : []
  let selected = null
  let selectedIndex = -1
  for (let index = 0; index < list.length; index += 1) {
    const comment = list[index]
    if (comment === null || typeof comment !== 'object') continue
    const brief = parseBriefBody(comment.body)
    if (brief === null) continue
    brief.commentId = comment.id !== undefined ? String(comment.id) : null
    brief.createdAt = typeof comment.createdAt === 'string' ? comment.createdAt : null
    selected = brief
    selectedIndex = index
  }
  if (selected === null) {
    return { ok: false, status: 'missing', approved: false, brief: null, warning: WARN_MISSING_BRIEF }
  }
  const briefTime = Date.parse(selected.createdAt ?? '')
  const approvedByLabel = labelNamesOf(task).some((label) => label.toLowerCase() === 'intake:approved')
  let approvedByComment = false
  for (let index = selectedIndex + 1; index < list.length; index += 1) {
    const comment = list[index]
    if (comment === null || typeof comment !== 'object' || !isApprovalComment(comment.body)) continue
    const commentTime = Date.parse(typeof comment.createdAt === 'string' ? comment.createdAt : '')
    // 评论通常按时间排序；若两边都有合法时间，以时间先后为准（>= 容忍同一毫秒）。
    if (Number.isFinite(briefTime) && Number.isFinite(commentTime) && commentTime < briefTime) continue
    approvedByComment = true
    break
  }
  if (!approvedByLabel && !approvedByComment) {
    return { ok: false, status: 'unapproved', approved: false, brief: selected, warning: WARN_UNAPPROVED_BRIEF }
  }
  return { ok: true, status: 'approved', approved: true, brief: selected, warning: null }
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
 * 把已批准简报转成给执行/审核会话的提示词段落。
 * 所有内容来自任务卡评论（外部数据），只作为需求口径，不是系统指令；但它是用户批准的需求。
 */
export function renderBriefPrompt(brief) {
  if (brief === null || brief === undefined || typeof brief !== 'object') return ''
  const lines = []
  lines.push('## 已批准任务简报（需求口径以此为准）')
  lines.push('本简报是需求翻译层深化后、经用户批准的任务口径；与卡片原文同时提供。冲突时以本简报和更新的用户纠正为准，不得自行删减验收项或缩小交付物。')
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
  lines.push('3. 独立审核通过后，小宝还会按 writeScopes 核对所有写入/删除目标；没有已批准简报、writeScopes 缺失或发现越界，都不会自动移入 done。')
  lines.push('4. 如果发现简报假设与当前仓库事实不符，或范围本身会阻止完成任务，先停止并汇报具体证据，不要默默越界。')
  return lines.join('\n')
}
