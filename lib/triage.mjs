/**
 * 分诊纯逻辑：输入看板数据，输出"此刻该管什么"。
 * 不依赖网络、文件、时间源（now 可注入），便于单测。
 */

// backlog 也是「还没结束、需要被看见」的卡：只落原话、还没排期的需求不能从分诊里消失。
const OPEN_STATUSES = new Set(['backlog', 'todo', 'in_progress', 'in_review', 'blocked'])
const ENDED_STATUSES = new Set(['done', 'canceled'])
const PRIORITY_WEIGHT = { urgent: 30, high: 20, medium: 10, low: 5, none: 0 }
const HOUR = 3600 * 1000
const DAY = 24 * HOUR

export function parseTime(value) {
  if (typeof value !== 'string' || value === '') return undefined
  const t = Date.parse(value)
  return Number.isFinite(t) ? t : undefined
}

export function ageHoursOf(task, now) {
  const t = parseTime(task?.updatedAt) ?? parseTime(task?.createdAt) ?? now
  return Math.max(0, (now - t) / HOUR)
}

export function ageTextOf(hours) {
  if (hours < 1) return '刚刚'
  if (hours < 24) return Math.floor(hours) + ' 小时前'
  const days = Math.floor(hours / 24)
  return days === 1 ? '昨天' : days + ' 天前'
}

function labelsOf(task) {
  return (Array.isArray(task?.labels) ? task.labels : []).map((label) => String(label).toLowerCase())
}

export function isWaitingUser(task) {
  const labels = labelsOf(task)
  const asked = labels.some((label) => label === 'intake:prepared' || label === 'intake:clarify' || label === 'review:requested')
  // 改完待验收 = 在等人确认。不能因为没 post 审核标签就让 in_review 的卡淡出。
  if (task?.status === 'in_review') return true
  // backlog 只是尚未安排：只有看板真的挂上了「等你批准/回答/审核」标签才算等待。
  // 旧卡标题里残留的 [需用户] 不能让已搁置的 backlog 永久回来抢注意力。
  if (task?.status === 'backlog') return asked
  if (asked) return true
  if (labels.includes('需用户') || labels.includes('等待用户')) return true
  const title = String(task?.title ?? '')
  return title.includes('[需用户]') || title.startsWith('需用户') || title.includes('等你拍板') || title.includes('需要你确认')
}

/** 有效静音记录：未到期的才生效；兼容 {until:number|ISO} 和纯数字时间戳。 */
export function activeSnooze(snoozes, taskId, now) {
  const record = snoozes?.[taskId]
  if (record === undefined || record === null) return undefined
  const raw = typeof record === 'number' ? record : record.until
  const until = typeof raw === 'number' ? raw : parseTime(raw)
  if (until === undefined || !Number.isFinite(until) || until <= now) return undefined
  return { ...(typeof record === 'object' ? record : {}), until }
}

export function isRunning(task) {
  if (task?.status === 'in_progress') return true
  // 看板上真实的运行中标签：intake:running / worker:running（`dispatch:ready` 是待领取，不算运行中）。
  return labelsOf(task).some((label) => label === 'intake:running' || label === 'worker:running')
}

function waitingReason(task) {
  const labels = labelsOf(task)
  if (task?.status === 'in_review') return '改完待验收，等你确认'
  if (labels.includes('intake:prepared')) return '等你批准需求翻译稿'
  if (labels.includes('intake:clarify')) return '等你回答澄清问题'
  if (labels.includes('review:requested')) return '等你审核交付'
  return '等你做决定 / 给信息'
}

function priorityWeight(task) {
  return PRIORITY_WEIGHT[String(task?.priority ?? 'none')] ?? 0
}

/** 一张卡的真实活跃时间：字段时间与最近评论时间取最大。 */
export function lastActivityOf(task, activity) {
  const times = [
    parseTime(task?.updatedAt),
    parseTime(task?.createdAt),
    parseTime(activity?.[task?.id]),
  ].filter((t) => t !== undefined)
  return times.length === 0 ? undefined : Math.max(...times)
}

/** 项目名模糊匹配：id 精确 > 名称精确 > 名称包含 */
export function findProject(projects, hint) {
  const text = String(hint ?? '').trim()
  if (text === '') return undefined
  const lower = text.toLowerCase()
  const byId = projects.find((p) => p.id === text)
  if (byId !== undefined) return byId
  const byName = projects.find((p) => String(p.name ?? '').toLowerCase() === lower)
  if (byName !== undefined) return byName
  return projects.find((p) => String(p.name ?? '').toLowerCase().includes(lower))
}

function normalizePath(value) {
  return String(value ?? '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

/**
 * 解析目标项目：显式提示优先；否则按工作目录匹配 workspacePath（最长匹配）；
 * 再回退「全局」，最后回退第一个项目。
 */
export function resolveProject(projects, hint, cwd) {
  if (Array.isArray(projects) === false || projects.length === 0) {
    throw new Error('看板里没有任何项目')
  }
  if (hint !== undefined && hint !== null && String(hint).trim() !== '') {
    const found = findProject(projects, hint)
    if (found === undefined) {
      throw new Error('没找到项目「' + String(hint) + '」；可选：' + projects.map((p) => p.name).join('、'))
    }
    return { project: found, reason: '按名称匹配' }
  }
  const here = normalizePath(cwd)
  if (here !== '') {
    let best
    for (const project of projects) {
      const wp = normalizePath(project.workspacePath)
      if (wp === '') continue
      if (here === wp || here.startsWith(wp + '/')) {
        if (best === undefined || wp.length > normalizePath(best.workspacePath).length) best = project
      }
    }
    if (best !== undefined) return { project: best, reason: '按当前工作目录匹配' }
  }
  const global = projects.find((p) => p.id === 'local') ?? projects.find((p) => String(p.name ?? '') === '全局')
  if (global !== undefined) return { project: global, reason: '回退到「全局」' }
  return { project: projects[0], reason: '回退到第一个项目' }
}

/**
 * @param {{projects: any[], tasks: any[]}} board
 * @param {{now?: number, wipLimit?: number, staleHours?: number, focusLimit?: number, idleDays?: number, waitingStaleHours?: number, snoozes?: Record<string, any>, activity?: Record<string, string>, projectHint?: string}} options
 */
export function buildTriage(board, options = {}) {
  const now = options.now ?? Date.now()
  const wipLimit = options.wipLimit ?? 2
  const staleHours = options.staleHours ?? 24
  const focusLimit = options.focusLimit ?? 3
  const idleDays = options.idleDays ?? 7
  const waitingStaleHours = options.waitingStaleHours ?? 72
  const snoozes = options.snoozes !== null && typeof options.snoozes === 'object' ? options.snoozes : {}
  const activity = options.activity ?? {}

  const allProjects = Array.isArray(board?.projects) ? board.projects : []
  const allTasks = Array.isArray(board?.tasks) ? board.tasks : []
  // 项目过滤必须发生在一切统计与截断之前：否则 attention/focus 已被别的项目
  // 占满，counts/summary/risks 也仍是全局口径。
  let projects = allProjects
  let tasks = allTasks
  let scopedName
  const hint = String(options.projectHint ?? '').trim()
  if (hint !== '') {
    const selected = findProject(allProjects, hint)
    if (selected === undefined) {
      throw new Error('没找到项目「' + hint + '」；可选：' + allProjects.map((p) => p.name).join('、'))
    }
    projects = [selected]
    tasks = allTasks.filter((task) => task.projectId === selected.id)
    scopedName = selected.name
  }
  const projectsById = new Map(projects.map((p) => [p.id, p]))
  const projectName = (task) => projectsById.get(task.projectId)?.name ?? '（未知项目）'

  // 「等你拍板」不是可执行的在途状态：需求翻译稿批准前卡片会停在 backlog，
  // 但人已经被问了问题/需要批准。等待项必须从全部未结束卡片里找，
  // 不能只从 OPEN_STATUSES 里找，否则最需要人介入的卡反而静默消失。
  const activeTasks = tasks.filter((task) => ENDED_STATUSES.has(task.status) === false && !task.archivedAt)
  const openTasks = activeTasks.filter((task) => OPEN_STATUSES.has(task.status))
  const running = openTasks.filter((task) => isRunning(task) && task.status !== 'blocked')
  const blocked = openTasks.filter((task) => task.status === 'blocked')
  const blockedAge = (task) => {
    const last = lastActivityOf(task, activity) ?? now
    return Math.max(0, (now - last) / HOUR)
  }
  // 每个等待项先确认是否被静音、等了多久；静音中的既不算等待也不进注意力和待办。
  // 等待时长按「最近活动」算，活干完但卡没更新时不会因为标题就报成陈旧等待。
  const waitingInfo = new Map()
  for (const task of activeTasks.filter(isWaitingUser)) {
    const hours = blockedAge(task)
    const snooze = activeSnooze(snoozes, task.id, now)
    waitingInfo.set(task.id, { hours, snooze, aged: snooze === undefined && hours >= waitingStaleHours })
  }
  const waiting = activeTasks.filter((task) => waitingInfo.has(task.id) && waitingInfo.get(task.id).snooze === undefined)
  const snoozed = activeTasks
    .filter((task) => waitingInfo.get(task.id)?.snooze !== undefined)
    .map((task) => {
      const info = waitingInfo.get(task.id)
      return {
        taskId: task.id,
        identifier: task.identifier,
        title: task.title,
        projectId: task.projectId,
        projectName: projectName(task),
        priority: task.priority ?? 'none',
        status: task.status,
        until: new Date(info.snooze.until).toISOString(),
        note: String(info.snooze.reason ?? ''),
      }
    })
  const staleBlocked = blocked.filter((task) => blockedAge(task) >= staleHours)
  const overdue = openTasks.filter((task) => {
    const due = parseTime(task.dueDate)
    return due !== undefined && due < now
  })

  const attention = []
  const seen = new Set()
  function push(item) {
    if (seen.has(item.taskId)) {
      const existing = attention.find((entry) => entry.taskId === item.taskId)
      if (existing !== undefined && item.score > existing.score) Object.assign(existing, item)
      return
    }
    seen.add(item.taskId)
    attention.push(item)
  }

  for (const task of waiting) {
    const info = waitingInfo.get(task.id)
    const hours = info.hours
    const prepared = labelsOf(task).includes('intake:prepared') ? 15 : 0
    const aged = info.aged
    push({
      kind: 'waiting',
      taskId: task.id,
      identifier: task.identifier,
      title: task.title,
      projectId: task.projectId,
      projectName: projectName(task),
      priority: task.priority ?? 'none',
      status: task.status,
      ageHours: hours,
      ageText: ageTextOf(hours),
      reason: waitingReason(task),
      aged,
      // 新鲜等待排最前；等了超过阈值仍留在列表里，但降权，不长期占住焦点。
      score: aged ? 35 + priorityWeight(task) + Math.min(hours / 24, 20) : 100 + priorityWeight(task) + Math.min(hours / 24, 10) + prepared,
    })
  }

  // blocked 只进「卡住」与「风险」两处：卡住不是「建议先做」，绝不混进焦点抢注意力。
  for (const task of overdue) {
    if (seen.has(task.id)) continue
    if (task.status === 'blocked') continue
    const hours = ageHoursOf(task, now)
    push({
      kind: 'overdue',
      taskId: task.id,
      identifier: task.identifier,
      title: task.title,
      projectId: task.projectId,
      projectName: projectName(task),
      priority: task.priority ?? 'none',
      status: task.status,
      ageHours: hours,
      ageText: ageTextOf(hours),
      reason: '已过截止日期',
      score: 80 + priorityWeight(task),
    })
  }

  // P0：普通待办与 backlog 都要被看见（不抢急事，但绝不静默）。
  // 高优 backlog（没人手排期）尤其要浮上来，否则「一句话交办」只建卡的卡会沉底。
  const todoTasks = openTasks
    .filter((task) => (task.status === 'todo' || task.status === 'backlog') && !isWaitingUser(task) && !seen.has(task.id))
    .sort((a, b) => {
      const da = parseTime(a.dueDate) ?? Number.MAX_SAFE_INTEGER
      const db = parseTime(b.dueDate) ?? Number.MAX_SAFE_INTEGER
      return da - db || priorityWeight(b) - priorityWeight(a) || ageHoursOf(b, now) - ageHoursOf(a, now)
    })
  const todos = []
  for (const task of todoTasks) {
    const hours = ageHoursOf(task, now)
    const item = {
      kind: 'todo',
      taskId: task.id,
      identifier: task.identifier,
      title: task.title,
      projectId: task.projectId,
      projectName: projectName(task),
      priority: task.priority ?? 'none',
      status: task.status,
      dueDate: task.dueDate ?? null,
      ageHours: hours,
      ageText: ageTextOf(hours),
      reason: task.status === 'backlog'
        ? (task.dueDate !== undefined && task.dueDate !== null ? '待排期（还没开始），截止 ' + task.dueDate : '待排期（还没开始），先决定要不要做')
        : (task.dueDate !== undefined && task.dueDate !== null ? '待开始，截止 ' + task.dueDate : '待开始，轮到你或派单'),
      score: 25 + priorityWeight(task) + Math.min(hours / 24, 8),
    }
    todos.push(item)
    push(item)
  }

  if (attention.length === 0) {
    for (const task of running.filter((t) => t.status === 'in_progress')) {
      const hours = ageHoursOf(task, now)
      push({
        kind: 'running-check',
        taskId: task.id,
        identifier: task.identifier,
        title: task.title,
        projectId: task.projectId,
        projectName: projectName(task),
        priority: task.priority ?? 'none',
        status: task.status,
        ageHours: hours,
        ageText: ageTextOf(hours),
        reason: '在推进，可以问一句进度',
        score: 20 + priorityWeight(task) + Math.min(hours / 24, 5),
      })
    }
  }

  if (attention.length === 0) {
    const candidates = openTasks
      .filter((task) => task.status === 'todo' || task.status === 'backlog')
      .sort((a, b) => priorityWeight(b) - priorityWeight(a) || ageHoursOf(b, now) - ageHoursOf(a, now))
    const next = candidates[0]
    if (next !== undefined) {
      const hours = ageHoursOf(next, now)
      push({
        kind: 'start',
        taskId: next.id,
        identifier: next.identifier,
        title: next.title,
        projectId: next.projectId,
        projectName: projectName(next),
        priority: next.priority ?? 'none',
        status: next.status,
        ageHours: hours,
        ageText: ageTextOf(hours),
        reason: '没有更急的事，可以把这张卡开起来',
        score: 10 + priorityWeight(next),
      })
    }
  }

  attention.sort((a, b) => b.score - a.score)
  const focus = attention.slice(0, Math.max(1, focusLimit))

  const byProject = projects.map((project) => {
    const own = openTasks.filter((task) => task.projectId === project.id)
    const ownActive = activeTasks.filter((task) => task.projectId === project.id)
    const inProgress = own.filter((task) => task.status === 'in_progress').length
    const lastActivity = own.reduce((max, task) => {
      const t = parseTime(task.updatedAt) ?? parseTime(task.createdAt) ?? 0
      return Math.max(max, t)
    }, 0)
    return {
      id: project.id,
      name: project.name,
      workspacePath: project.workspacePath ?? null,
      open: own.length,
      running: inProgress,
      waitingUser: ownActive.filter((task) => waitingInfo.has(task.id) && waitingInfo.get(task.id).snooze === undefined).length,
      waitingAged: ownActive.filter((task) => waitingInfo.get(task.id)?.aged === true).length,
      snoozed: ownActive.filter((task) => waitingInfo.get(task.id)?.snooze !== undefined).length,
      blocked: own.filter((task) => task.status === 'blocked').length,
      backlog: own.filter((task) => task.status === 'backlog').length,
      todo: own.filter((task) => task.status === 'todo').length,
      review: ownActive.filter((task) => task.status === 'in_review' && waitingInfo.get(task.id)?.snooze === undefined).length,
      wipOver: inProgress > wipLimit,
      lastActivityAt: lastActivity === 0 ? null : new Date(lastActivity).toISOString(),
    }
  })

  const risks = []
  for (const task of staleBlocked) {
    risks.push({
      kind: 'stale-blocked',
      taskId: task.id,
      identifier: task.identifier,
      title: task.title,
      projectName: projectName(task),
      detail: 'blocked ' + Math.floor(blockedAge(task) / 24) + ' 天（按最近活动算），超过阈值 ' + staleHours + 'h',
    })
  }
  for (const entry of byProject) {
    if (entry.wipOver) {
      risks.push({
        kind: 'wip',
        projectId: entry.id,
        projectName: entry.name,
        detail: '在推进 ' + entry.running + ' 张，超过上限 ' + wipLimit,
      })
    }
  }
  for (const entry of byProject) {
    if (entry.open === 0 || entry.lastActivityAt === null) continue
    const last = parseTime(entry.lastActivityAt) ?? now
    if (now - last >= idleDays * DAY) {
      risks.push({
        kind: 'idle',
        projectId: entry.id,
        projectName: entry.name,
        detail: '有 ' + entry.open + ' 张未完成卡，但已 ' + Math.floor((now - last) / DAY) + ' 天没动',
      })
    }
  }
  for (const task of overdue) {
    risks.push({
      kind: 'overdue',
      taskId: task.id,
      identifier: task.identifier,
      title: task.title,
      projectName: projectName(task),
      detail: '已过截止日期 ' + (task.dueDate ?? ''),
    })
  }

  // 卡住清单：所有 blocked 都列出（不按是否陈旧筛选），陈旧与否只影响 stale 标记与风险。
  const blockedItems = blocked
    .map((task) => {
      const hours = blockedAge(task)
      return {
        taskId: task.id,
        identifier: task.identifier,
        title: task.title,
        projectId: task.projectId,
        projectName: projectName(task),
        priority: task.priority ?? 'none',
        status: task.status,
        ageHours: hours,
        ageText: ageTextOf(hours),
        stale: hours >= staleHours,
        reason: '卡住未解 · 最近活动 ' + ageTextOf(hours) + (hours >= staleHours ? '（超过 ' + staleHours + 'h 阈值）' : ''),
      }
    })
    .sort((a, b) => b.ageHours - a.ageHours)

  const counts = {
    projects: projects.length,
    open: openTasks.length,
    waitingUser: waiting.length,
    waitingAged: waiting.filter((task) => waitingInfo.get(task.id)?.aged === true).length,
    review: waiting.filter((task) => task.status === 'in_review').length,
    snoozed: snoozed.length,
    running: running.filter((task) => task.status === 'in_progress').length,
    blocked: blocked.length,
    staleBlocked: staleBlocked.length,
    overdue: overdue.length,
    todos: todos.length,
    risks: risks.length,
    backlog: openTasks.filter((task) => task.status === 'backlog').length,
    todo: openTasks.filter((task) => task.status === 'todo').length,
  }

  let summary = '等你拍板 ' + counts.waitingUser + ' 件（其中待验收 ' + counts.review + ' 件） · 该做 ' + counts.todos + ' 件 · 在推进 ' + counts.running
    + ' 件 · 卡住 ' + counts.blocked + ' 张 · 风险 ' + counts.risks + ' 条'
  if (counts.waitingAged > 0) summary += '（其中陈旧等待 ' + counts.waitingAged + ' 件）'
  if (counts.snoozed > 0) summary += ' · 已静音 ' + counts.snoozed + ' 件'
  if (scopedName !== undefined) summary = '项目：' + scopedName + ' · ' + summary

  return {
    generatedAt: new Date(now).toISOString(),
    summary,
    counts,
    focus,
    attention,
    todos,
    byProject,
    risks,
    blocked: blockedItems,
    snoozed,
    projects: projects.map((project) => ({
      id: project.id,
      name: project.name,
      workspacePath: project.workspacePath ?? null,
    })),
  }
}

/** 把分诊结果渲染成给模型/终端看的 Markdown 简报。 */
export function renderTriage(triage) {
  const lines = []
  lines.push('## 小宝 · 项目注意力（' + new Date(triage.generatedAt).toLocaleString('zh-CN', { hour12: false }) + '）')
  lines.push('')
  lines.push(triage.summary)
  if (triage.notice) lines.push(triage.notice)
  if (triage.error) lines.push('⚠ 看板连接异常：' + triage.error)
  lines.push('')
  const allWaiting = (Array.isArray(triage.attention) ? triage.attention : []).filter((item) => item.kind === 'waiting')
  const reviewWaiting = allWaiting.filter((item) => item.status === 'in_review')
  const freshWaiting = allWaiting.filter((item) => item.status !== 'in_review' && !item.aged)
  const agedWaiting = allWaiting.filter((item) => item.status !== 'in_review' && item.aged)

  // 改完待验收的卡单独成段且始终完整列出：不因等待时长久而淡出。
  lines.push('### 待验收（' + reviewWaiting.length + '）')
  if (reviewWaiting.length === 0) lines.push('- 无')
  for (const item of reviewWaiting) {
    lines.push('- [' + item.projectName + '] ' + item.title + '（' + item.identifier + ' · ' + item.reason + ' · ' + item.ageText + '）')
  }
  lines.push('')
  lines.push('### 等你拍板（' + triage.counts.waitingUser + '）')
  if (freshWaiting.length === 0) lines.push(triage.counts.waitingUser > reviewWaiting.length ? '- 无（其余等待项偏陈旧，已降权，见下方）' : '- 无')
  for (const item of freshWaiting) lines.push('- [' + item.projectName + '] ' + item.title + '（' + item.identifier + ' · ' + item.reason + ' · ' + item.ageText + '）')
  if (agedWaiting.length > 0) {
    lines.push('')
    lines.push('### 陈旧等待（' + agedWaiting.length + '，已降权不占焦点）')
    for (const item of agedWaiting.slice(0, 6)) {
      lines.push('- [' + item.projectName + '] ' + item.title + '（' + item.identifier + ' · ' + item.reason + ' · 已等 ' + item.ageText + '）')
    }
  }
  const snoozedItems = Array.isArray(triage.snoozed) ? triage.snoozed : []
  if (snoozedItems.length > 0) {
    lines.push('')
    lines.push('### 已静音（' + snoozedItems.length + '）')
    for (const item of snoozedItems.slice(0, 6)) {
      const until = new Date(item.until).toLocaleString('zh-CN', { hour12: false })
      lines.push('- [' + item.projectName + '] ' + item.title + '（' + item.identifier + ' · 静音至 ' + until + (item.note === '' ? '' : ' · ' + item.note) + '）')
    }
  }
  lines.push('')
  lines.push('### 在推进（' + triage.counts.running + '）')
  const running = triage.byProject.filter((p) => p.running > 0)
  if (running.length === 0) lines.push('- 无')
  for (const project of running) lines.push('- [' + project.name + '] ' + project.running + ' 张在推进' + (project.wipOver ? '（超 WIP 上限）' : ''))
  lines.push('')
  // 卡住不是待办：单独成段，只报事实与时长，绝不给「先做它」的建议。
  const blockedItems = Array.isArray(triage.blocked) ? triage.blocked : []
  lines.push('### 卡住（blocked）（' + blockedItems.length + '）')
  if (blockedItems.length === 0) lines.push('- 无')
  for (const item of blockedItems.slice(0, 8)) {
    lines.push('- [' + item.projectName + '] ' + item.title + '（' + item.identifier + ' · ' + item.priority + ' · ' + item.reason + '）')
  }
  if (blockedItems.length > 8) lines.push('- …还有 ' + (blockedItems.length - 8) + ' 张')
  lines.push('')
  lines.push('### 风险（' + triage.risks.length + '）')
  if (triage.risks.length === 0) lines.push('- 无')
  for (const risk of triage.risks.slice(0, 8)) {
    const where = risk.projectName ?? ''
    const what = risk.identifier !== undefined ? risk.identifier + ' ' + risk.title : ''
    lines.push('- [' + where + '] ' + (what === '' ? '' : what + ' · ') + risk.detail)
  }
  lines.push('')
  lines.push('### 该做清单（' + triage.counts.todos + '）')
  const todos = Array.isArray(triage.todos) ? triage.todos : []
  if (todos.length === 0) lines.push('- 无')
  for (const item of todos.slice(0, 10)) {
    const stage = item.status === 'backlog' ? '待排期' : '待开始'
    lines.push('- [' + item.projectName + '] ' + item.title + '（' + item.identifier + ' · ' + item.priority + ' · ' + stage + ' · ' + item.ageText + '）')
  }
  if (todos.length > 10) lines.push('- …还有 ' + (todos.length - 10) + ' 张')
  lines.push('')
  const first = triage.focus[0]
  lines.push('### 建议先做')
  lines.push(first === undefined || first.kind === 'running-check'
    ? (first === undefined ? '此刻没有需要你介入的事。' : '没有紧急等待或待排的卡；在推进中的卡可问一句进度：[' + first.projectName + '] ' + first.title)
    : '[' + first.projectName + '] ' + first.title + ' —— ' + first.reason + '（' + first.identifier + '）')
  return lines.join('\n')
}
