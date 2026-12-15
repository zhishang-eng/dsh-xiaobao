/**
 * 小宝 · 每日简报（纯函数，无 IO，便于单测）
 *
 * 汇报网关的第一块：把分诊结果压成一条 30 行以内的 IM 消息，
 * 每天固定时刻推一次，让「结果主动来找你」，而不是你去翻看板。
 *
 * 约定：
 *  - 完成数按「任务状态 done 且完成时间在窗口内」算，窗口默认 24 小时；
 *  - 文案只放结论和卡号，不放整张卡，手机上一屏能看完；
 *  - 空看板要明确说「今天不用排队」，不要推一条空白消息。
 */

const DAY = 24 * 60 * 60 * 1000
const WEEK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
const CLOSE_STATUS = new Set(['done', 'canceled'])

/** 'HH:MM' → { hour, minute, minutes }；非法返回 null。 */
export function parseClock(value) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(value ?? '').trim())
  if (match === null) return null
  const hour = Number(match[1])
  const minute = Number(match[2])
  if (!Number.isInteger(hour) || !Number.isInteger(minute)) return null
  if (hour > 23 || minute > 59) return null
  return { hour, minute, minutes: hour * 60 + minute }
}

/** 本地日期的稳定键，用来做「今天是否已推过」的去重。 */
export function dateKey(date) {
  const d = new Date(date)
  const month = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return d.getFullYear() + '-' + month + '-' + day
}

/**
 * 到点了吗：本地时间已过设定时刻、且今天还没推过。
 * 用「已过」而不是「正好等于」，是为了让笔记本合盖/休眠错过后能在开机时补推一次，
 * 但绝不会在同一天推第二条。
 */
export function digestDue(now, time, lastDate) {
  const clock = parseClock(time)
  if (clock === null) return false
  const d = new Date(now)
  const minutes = d.getHours() * 60 + d.getMinutes()
  if (minutes < clock.minutes) return false
  return lastDate !== dateKey(d)
}

function timeOf(task) {
  for (const key of ['completedAt', 'updatedAt', 'createdAt']) {
    const t = Date.parse(task?.[key] ?? '')
    if (Number.isFinite(t)) return t
  }
  return 0
}

function clip(text, limit = 48) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim()
  return value.length <= limit ? value : value.slice(0, limit - 1) + '…'
}

function lineOf(item) {
  const who = item.projectName !== undefined ? '[' + item.projectName + '] ' : ''
  const id = item.identifier !== undefined ? '（' + item.identifier + '）' : ''
  return '• ' + who + clip(item.title) + id
}

/**
 * 生成简报。
 * @param {{ tasks?: Array, projects?: Array }} board 看板原始数据（要含 done 卡，才能算完成数）
 * @param {object} triage buildTriage 的结果
 * @param {{ now?: number, windowHours?: number }} options
 * @returns {{ text: string, counts: object }}
 */
export function buildDigest(board, triage, options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now()
  const windowMs = Math.max(1, Number(options.windowHours) || 24) * 60 * 60 * 1000
  const tasks = Array.isArray(board?.tasks) ? board.tasks : []

  const doneInWindow = tasks
    .filter((task) => task?.status === 'done')
    .filter((task) => {
      const t = timeOf(task)
      return t > 0 && now - t <= windowMs && now - t >= 0
    })
    .sort((a, b) => timeOf(b) - timeOf(a))

  const running = Array.isArray(triage?.byProject)
    ? triage.byProject.filter((entry) => (entry.running ?? 0) > 0)
    : []
  const waiting = (Array.isArray(triage?.attention) ? triage.attention : [])
    .filter((item) => item.kind === 'waiting')
  const risks = Array.isArray(triage?.risks) ? triage.risks : []
  const focus = Array.isArray(triage?.focus) ? triage.focus : []

  const counts = {
    done: doneInWindow.length,
    running: triage?.counts?.running ?? 0,
    waiting: triage?.counts?.waitingUser ?? waiting.length,
    risks: triage?.counts?.risks ?? risks.length,
    open: triage?.counts?.open ?? 0,
  }

  const d = new Date(now)
  const head = '小宝 · 每日简报（' + (d.getMonth() + 1) + '月' + d.getDate() + '日 ' + WEEK[d.getDay()] +
    ' ' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0') + '）'
  const stats = '近 ' + Math.round(windowMs / (60 * 60 * 1000)) + ' 小时完成 ' + counts.done + ' 张 · 在推进 ' + counts.running +
    ' 张 · 等你拍板 ' + counts.waiting + ' 件 · 风险 ' + counts.risks + ' 条'

  const lines = [head, '', stats]
  if (counts.open === 0 && doneInWindow.length === 0) {
    lines.push('', '看板没有未完成卡：今天不用排队。')
    return { text: lines.join('\n'), counts }
  }

  lines.push('', '一、先做这个')
  if (focus.length === 0) {
    lines.push('• 没有更急的事，可以从「该做」里挑一张开起来')
  } else {
    for (const item of focus.slice(0, 3)) lines.push(lineOf(item))
  }

  if (waiting.length > 0) {
    lines.push('', '二、在等你（' + waiting.length + '）')
    for (const item of waiting.slice(0, 3)) lines.push(lineOf(item) + ' · ' + clip(item.reason, 24))
    if (waiting.length > 3) lines.push('• …还有 ' + (waiting.length - 3) + ' 件')
  }

  if (risks.length > 0) {
    lines.push('', '三、卡住 / 风险（' + risks.length + '）')
    for (const risk of risks.slice(0, 3)) {
      const who = risk.projectName !== undefined ? '[' + risk.projectName + '] ' : ''
      const what = risk.identifier !== undefined ? risk.identifier + ' ' + clip(risk.title, 30) + ' · ' : ''
      lines.push('• ' + who + what + clip(risk.detail, 60))
    }
    if (risks.length > 3) lines.push('• …还有 ' + (risks.length - 3) + ' 条')
  } else if (waiting.length === 0) {
    lines.push('', '二、在等你（0）', '• 没有需要你拍板的事')
  }

  if (running.length > 0) {
    lines.push('', '四、项目在推')
    for (const entry of running.slice(0, 4)) lines.push('• [' + entry.name + '] ' + entry.running + ' 张在推进')
    if (running.length > 4) lines.push('• …还有 ' + (running.length - 4) + ' 个项目')
  }

  if (doneInWindow.length > 0) {
    lines.push('', '五、刚完成（' + doneInWindow.length + '）')
    for (const task of doneInWindow.slice(0, 3)) {
      const who = task.projectName !== undefined ? '[' + task.projectName + '] ' : ''
      lines.push('• ' + who + (task.identifier !== undefined ? task.identifier + ' ' : '') + clip(task.title))
    }
    if (doneInWindow.length > 3) lines.push('• …还有 ' + (doneInWindow.length - 3) + ' 张')
  }

  lines.push('', '回复机器人不会操作看板；要处理请打开 DSH 的「小宝」面板。')
  return { text: lines.join('\n'), counts }
}
