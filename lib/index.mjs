/**
 * 小宝 · 项目注意力助理（host 半）
 *
 * 只做四件事：
 *  1. 读任务看板，算「此刻该管什么」（分诊）；
 *  2. 把一句话交办落成任务卡（保留原话、去重、自动选项目）；
 *  3. 给会话一个 5 行守则（何时看分诊、何时建卡）；
 *  4. 给面板提供 loopback 只读/建卡接口。
 *
 * 翻译、派单、审核仍由 dsh-taskboard-orchestrator 负责，本插件不重复实现。
 */

import { appendFile, mkdir, rename, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { resolveBackend } from './backend.mjs'
import { localStorageStatus } from './backends/local.mjs'
import { HELP_TEXT, parseCommand } from './command.mjs'
import { deepenRequest } from './deepen.mjs'
import { deepenModeOf, deepenWithModel, resolveDeepenSelection, resolveDeepenTimeoutMs } from './deepen-ai.mjs'
import { buildDigest, dateKey, digestDue } from './digest.mjs'
import { scanWorkspace } from './scan.mjs'
import { buildTriage, findProject, isWaitingUser, renderTriage, resolveProject } from './triage.mjs'
import { createWecomBridge } from './wecom.mjs'
import { formatWecomAuditLine, isWecomUserAllowed, resolveWecomActivation } from './wecom-guard.mjs'
import { createSubtaskManager, renderSubtaskResult } from './subtask.mjs'
import { createTimelineReportManager } from './timeline-reports.mjs'
import { createKnowledgeBase } from './knowledge-base.mjs'
import { createFailureRecoveryManager } from './failure-recovery.mjs'
import { createJsonStore } from './json-store.mjs'
import { exportData, listStorage } from './storage-control.mjs'

export const name = 'bao'
export const inject = ['tools', 'systemPrompt', 'webServer', 'sessions']

const DEFAULTS = {
  backend: 'auto',
  apiBase: 'http://127.0.0.1:47825',
  pollMinutes: 5,
  staleHours: 24,
  wipLimit: 2,
  focusLimit: 3,
  waitingStaleHours: 72,
  imWebhook: '',
  digestEnabled: true,
  digestTime: '08:30',
  notifyOnDone: true,
  notifyOnSubtask: true,
  subtaskAutoReview: true,
  reviewPreset: 'bao',
  subtaskReviewTimeoutMinutes: 15,
  subtaskTimeoutMinutes: 20,
  subtaskTimeoutAutoContinue: true,
  subtaskTimeoutMaxContinuations: 1,
  subtaskTimeoutContinueDelayMs: 1500,
  deepenMode: 'auto',
  deepenProvider: '',
  deepenModel: '',
  deepenTimeoutSeconds: 45,
  wecomBotId: '',
  wecomBotSecret: '',
  wecomAllowUsers: '',
  wecomUrl: '',
  // 兼容旧开关：只有用户显式把旧开关设为 false 时，初始实时跟进才是关。
  timelineReportsEnabled: true,
  timelineReportAuto: true,
  timelineRealtimeEnabled: true,
  timelineRealtimeMode: 'rules',
  timelineRealtimeDebounceMs: 800,
  timelineReportMode: 'auto',
  timelineReportProvider: '',
  timelineReportModel: '',
  timelineReportTimeoutSeconds: 25,
  timelineMaxReports: 100,
  knowledgeAutoCapture: true,
  knowledgeMaxNotes: 500,
  // 失败自动续跑：只处理临时模型/流错误；人工消息优先接管，重启不补发旧计时器。
  failureRecoveryEnabled: true,
  failureRecoveryMaxAttempts: 3,
  failureRecoveryDelaySeconds: 15,
  failureRecoveryMaxDelaySeconds: 120,
}

const STORAGE_DIR = join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'storages', 'dsh-bao')
/** 凭据落在本机存储目录，配置只留非敏感项；文件不存在时静默降级。 */
const SECRETS_FILE = join(STORAGE_DIR, 'secrets.json')

function loadSecrets() {
  if (process.env.DSH_BAO_NO_SECRETS === '1') return {}
  try {
    const parsed = JSON.parse(readFileSync(SECRETS_FILE, 'utf8'))
    return parsed !== null && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

const PROMPT_TEXT = [
  '## 小宝 · 注意力助理（本机）',
  '- 用户说「把这个做了 / 帮我安排 / 记一下」→ 先确认项目与验收标准（最多问一个问题），然后调用 bao_intake 建卡；不要在聊天里写长计划代替建卡。',
  '- 用户问「现在怎么样 / 先做哪个 / 有什么在等我」→ 调用 bao_triage，按「等你拍板 / 该做 / 在推进 / 风险」四段汇报，最后只给一个建议动作。等待项超过阈值会标「陈旧等待」并降权；某张卡只是暂时不想处理时可用 bao_triage action=snooze（task 传卡号，hours 默认 24，可带 reason）静音，到期自动恢复，action=unsnooze 可手动恢复；静音不等于完成，不要顺手改卡状态。',
  '- 用户问「小宝还准不准 / 自查一下」→ 调用 bao_selfcheck，把失败项与建议原样报出，不要只报「正常」。',
  '- 用户问「今天怎么样 / 给我一份日报 / 推一份简报」→ 调用 bao_digest；只有用户明确要推送时才带 send=true，不要擅自替用户发消息。',
  '- 汇报任务用「卡号 + 一句话标题 + 卡了多久」，不要粘贴整张卡；一次只抛一个需要用户决定的问题。',
  '- bao_intake 会同步产出六段深化稿（目标/现状/改动范围/涉及文件/验收/验证/风险）并写入卡内评论：默认用会话/配置的模型读少量候选文件润色，模型不可用或超时会自动回落本地规则稿；回报时给卡号 + 一句目标 + 待确认问题，不要粘贴整份稿。',
  '- C 类（迁移/生产/权限/数据/支付等高风险）仍会进入看板的需求翻译 gate；A 类已由小宝本地深化，不要再让用户等「翻译中」。',
  '- 同一件事不要重复建卡；卡已存在时说明卡号并停在原地。',
  '- 用户要按卡动手 / 执行任务 / 起一个标准模式子任务 → 调用 bao_subtask（action=start，传 task 卡号，cwd / timeoutMinutes / mode=standard 可选）；不要自己假装执行或只口头安排。',
  '- 监管子任务：用 bao_subtask action=status/output 读取状态与输出；跑偏或超时用 action=correct 追加纠正评论（执行中会实时 steer）；必要时 action=pause 暂停、action=rerun 带纠正重跑。执行提示要求分阶段推进并在阶段收口写「阶段小结」；超时默认自动从断点续跑（subtaskTimeoutAutoContinue / subtaskTimeoutMaxContinuations 可调），等待期间 pause 或手动 rerun 会取消等待中的自动续跑，次数用完保持 timed_out 等人工处理。',
  '- 审核闭环：子任务完成后由独立审核会话判定通过（REVIEW: PASS）才会进 done；若需小宝做交付验收，用 bao_subtask action=accept，由插件通过宿主 userQuestions 确认卡请真实用户明确选择「确认验收」——模型传任何授权参数都不算，用户未确认绝不能移入 done；绝不允许小宝自己开单自己判通过。',
  '- v0.22 子任务：start/rerun/审核会读取最新 dsh-brief:v1 简报；模型评论、标签与卡片状态都不算批准，必须由宿主 userQuestions 确认卡中用户明确选「批准」（或命中已记录的同一简报审批）才注入已确认简报（目标/交付物/验收/writeScopes）；缺少宿主交互上下文时不会启动有简报的任务。没有简报仍按卡片原文执行并告警，独立审核通过后范围护栏会标 scope_unverified 且不自动进 done；越界标 review_error 且同样留在 in_review。执行中会节流写「实时进度」评论；status/output 会带 liveProgress、scope、briefStatus 与 archive 归档统计。',
  '- 用户问「刚才做到哪 / 这个会话的进展 / 给我一份时间线报告 / 别的会话在做什么」→ 调用 bao_report：实时跟进开启时在回合最终答复或异常结束时自动生成报告（中间工具活动并入该回合小结）；action=generate 立即用当前或最近活跃会话的最新事件生成一份持久化摘要，action=list 看全部报告与会话，action=latest 看最近一份；无需用户再复述上下文。',
  '- 本地知识库（跨会话记住结论，不是聊天全文）：用户要你记住一件事/某个决策/偏好/踩过的坑 → 调用 bao_knowledge action=remember，带 kind（fact/decision/preference/progress/risk/todo）、project、title、content（写成可独立阅读的结论），同一结论更新用 supersedes 指向旧条 id；回答「以前定过什么 / 那个项目之前踩过什么坑」之前，先调用 bao_knowledge action=recall（query + 可选 project）再下结论，没查到就直说没记录；不要把你猜测的内容当记忆写入，不要把凭据写进去。每次时间线报告会自动把有效结论沉淀进该会话的最新进展（只取有效结论，跳过工具流水、报错和内部旁白，不随报告轮转丢失）；用户要求「把以前的报告整合进知识库 / 清掉旧报告里的噪声」→ 调用 bao_knowledge action=consolidate：有结论的历史报告（含清理备份）逐份写成独立进展，跳过工具流水/报错/旁白并按结论去重，不覆盖会话最新进展、不触碰显式记忆；compact 默认 true：再从报告库清理无结论稿，清理前自动留备份。',
  '- 记忆只信本地知识库的检索结果：recall 是关键词匹配，不保证语义召回；搜不到时换关键词再试一次，不要编造旧决策。',
].join('\n')

function isLoopbackAddress(address) {
  return address === '127.0.0.1'
    || address === '::1'
    || address === '::ffff:127.0.0.1'
    || /^127\./.test(address)
}

function isLoopbackRequest(req) {
  const socket = req.socket ?? req.connection
  const address = String(socket?.remoteAddress ?? '')
  if (!isLoopbackAddress(address)) return false
  const host = String(req.headers?.host ?? '')
  const hostname = host.replace(/:\d+$/, '')
  if (hostname !== '' && !['127.0.0.1', 'localhost', '::1', '[::1]'].includes(hostname)) return false
  if (String(req.headers?.['sec-fetch-site'] ?? '') === 'cross-site') return false
  const origin = req.headers?.origin
  if (typeof origin === 'string' && origin !== '') {
    try {
      const parsed = new URL(origin)
      if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(parsed.hostname)) return false
    } catch {
      return false
    }
  }
  return true
}

function writeJson(res, status, value) {
  const body = JSON.stringify(value)
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(body)
}

function readJsonBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error('body 超过 ' + limit + ' 字节'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (chunks.length === 0) return resolve({})
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch (error) {
        reject(new Error('body 不是合法 JSON：' + error.message))
      }
    })
    req.on('error', reject)
  })
}

/** 标题：取第一行，去掉列表/引用符号，最多 60 字。 */
export function deriveTitle(request) {
  const first = String(request ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line !== '') ?? ''
  return first
    .replace(/^[#>*\-\s]+/, '')
    .replace(/[。；;：:]+$/, '')
    .slice(0, 60)
}

/** 描述：原话逐行引用，验收缺失时明确要求先澄清。 */
export function buildDescription({ request, acceptance, source }) {
  const lines = []
  lines.push('## 原始诉求（用户原话，不要改写）')
  lines.push('')
  for (const line of String(request).split(/\r?\n/)) lines.push('> ' + line)
  lines.push('')
  lines.push('## 期望产物 / 验收')
  lines.push('')
  lines.push(String(acceptance ?? '').trim() === '' ? '未指定。需求翻译阶段请先澄清验收标准，再动手。' : String(acceptance).trim())
  lines.push('')
  lines.push('## 交办信息')
  lines.push('')
  lines.push('- 来源：' + source)
  lines.push('- 交办时间：' + new Date().toISOString())
  lines.push('')
  lines.push('<!-- bao:intake -->')
  return lines.join('\n')
}

export function findDuplicate(tasks, projectId, title) {
  const key = String(title).trim().toLowerCase()
  if (key === '') return undefined
  return (Array.isArray(tasks) ? tasks : []).find((task) => {
    if (task.projectId !== projectId) return false
    if (task.status === 'done' || task.status === 'canceled') return false
    return String(task.title ?? '').trim().toLowerCase() === key
  })
}

function summarizeTask(task, project) {
  return {
    id: task.id,
    identifier: task.identifier,
    projectId: project.id,
    projectName: project.name,
    title: task.title,
    status: task.status,
    priority: task.priority ?? 'none',
  }
}

function narrowTriage(triage, hint) {
  if (hint === undefined || hint === null || String(hint).trim() === '') return triage
  const project = findProject(triage.projects, hint)
  if (project === undefined) {
    throw new Error('没找到项目「' + String(hint) + '」；可选：' + triage.projects.map((p) => p.name).join('、'))
  }
  const keepTask = (item) => item.projectId === project.id || item.projectName === project.name
  const focus = triage.focus.filter(keepTask)
  const attention = triage.attention.filter(keepTask)
  const todos = (Array.isArray(triage.todos) ? triage.todos : []).filter(keepTask)
  const byProject = triage.byProject.filter((entry) => entry.id === project.id)
  const risks = triage.risks.filter((risk) => risk.projectId === project.id || risk.projectName === project.name)
  const snoozed = (Array.isArray(triage.snoozed) ? triage.snoozed : []).filter(keepTask)
  const sum = (key) => byProject.reduce((total, entry) => total + (Number(entry[key]) || 0), 0)
  const counts = {
    ...triage.counts,
    projects: byProject.length,
    open: sum('open'),
    waitingUser: sum('waitingUser'),
    waitingAged: sum('waitingAged'),
    snoozed: sum('snoozed'),
    running: sum('running'),
    blocked: sum('blocked'),
    staleBlocked: risks.filter((risk) => risk.kind === 'stale-blocked').length,
    overdue: risks.filter((risk) => risk.kind === 'overdue').length,
    todos: todos.length,
    risks: risks.length,
  }
  let summary = '项目：' + project.name + ' · 等你拍板 ' + counts.waitingUser + ' 件 · 该做 ' + counts.todos + ' 件 · 在推进 ' + counts.running + ' 件 · 风险 ' + counts.risks + ' 条'
  if (counts.waitingAged > 0) summary += '（其中陈旧等待 ' + counts.waitingAged + ' 件）'
  if (counts.snoozed > 0) summary += ' · 已静音 ' + counts.snoozed + ' 件'
  return {
    ...triage,
    summary,
    counts,
    focus,
    attention,
    todos,
    byProject,
    risks,
    snoozed,
    projects: triage.projects.filter((entry) => entry.id === project.id),
  }
}

export function apply(ctx, config) {
  const cfg = { ...DEFAULTS, ...(config ?? {}) }
  const secrets = loadSecrets()
  for (const key of ['imWebhook', 'wecomBotId', 'wecomBotSecret']) {
    if (typeof secrets[key] === 'string' && secrets[key] !== '') cfg[key] = secrets[key]
  }
  const state = {
    snapshot: null,
    fetchedAt: 0,
    // attemptAt 是「上次尝试读取的时刻」，与 fetchedAt（数据时刻）分开：
    // stale 时 fetchedAt 不前进，若拿它做节流，面板每次请求都会重新探测（失败要等 5s+）。
    attemptAt: 0,
    backend: 'taskboard',
    lastKind: null,
    stale: false,
    error: null,
    inflight: null,
    board: null,
    activity: {},
    notified: [],
    notifiedLoaded: false,
    seeded: false,
    doneSeeded: false,
    lastDigestDate: null,
    snoozes: {},
  }
  // 插件被卸载后，在途刷新/写入不得再落盘（否则测试与热重载会和清理进程抢文件）。
  let disposed = false
  let subtasks = null
  let timelineReports = null
  let knowledgeBase = null
  let failureRecovery = null
  const pendingWrites = new Set()
  /** 登记在途写盘，卸载时可等待它们全部落定，避免半截文件/目录复活。 */
  function trackWrite(promise) {
    const tracked = Promise.resolve(promise).catch(() => {}).finally(() => pendingWrites.delete(tracked))
    pendingWrites.add(tracked)
    return tracked
  }
  function shutdown() {
    disposed = true
    let subtaskDone = Promise.resolve()
    try {
      subtaskDone = Promise.resolve(subtasks?.dispose?.())
    } catch {
      // 卸载清理失败不阻塞其余资源释放。
    }
    let timelineDone = Promise.resolve()
    try {
      timelineDone = Promise.resolve(timelineReports?.dispose?.())
    } catch {
      // 卸载清理失败不阻塞其余资源释放。
    }
    let knowledgeDone = Promise.resolve()
    try {
      knowledgeDone = Promise.resolve(knowledgeBase?.dispose?.())
    } catch {
      // 卸载清理失败不阻塞其余资源释放。
    }
    let recoveryDone = Promise.resolve()
    try {
      recoveryDone = Promise.resolve(failureRecovery?.dispose?.())
    } catch {
      // 卸载清理失败不阻塞其余资源释放。
    }
    return Promise.allSettled([...pendingWrites, subtaskDone, timelineDone, knowledgeDone, recoveryDone]).then(() => {})
  }

  // v0.22 统一关键数据存储：静音表 / 简报日期 / IM 去重全部走 json-store，
  // 获得原子写、备份、损坏隔离/降级与并发冲突保护；最近一次写错误供 health/selfcheck 展示。
  const indexStoreErrors = new Map()
  function writeIndexStore(name, store, value, rethrow = true) {
    try {
      store.writeSync(value)
      indexStoreErrors.delete(name)
      return true
    } catch (error) {
      indexStoreErrors.set(name, error instanceof Error ? error.message : String(error))
      if (rethrow) throw error
      return false
    }
  }
  function indexStoreStatus(name, store) {
    const status = store.status()
    return {
      ...status,
      persistError: indexStoreErrors.get(name) ?? status.lastWriteError ?? null,
    }
  }

  // ------------------------------------------------------- 每日简报（P5）
  const digestFile = join(STORAGE_DIR, 'digest.json')
  const digestStore = createJsonStore({
    file: digestFile,
    initial: () => ({ lastDate: null }),
    parse: (raw) => {
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('简报日期存储格式无效（不是对象）')
      if (raw.lastDate !== undefined && raw.lastDate !== null && typeof raw.lastDate !== 'string') throw new Error('简报日期存储格式无效（lastDate）')
      return { lastDate: typeof raw.lastDate === 'string' ? raw.lastDate : null }
    },
  })

  function loadDigestDate() {
    try {
      const parsed = digestStore.loadSync()
      return typeof parsed?.lastDate === 'string' ? parsed.lastDate : null
    } catch {
      return null
    }
  }

  async function saveDigestDate() {
    if (disposed) return
    // 去重状态写失败最多导致明天多推一条；不阻塞简报本身，但错误会显示在健康检查里。
    writeIndexStore('digest', digestStore, { lastDate: state.lastDigestDate }, false)
  }

  state.lastDigestDate = loadDigestDate()

  // ------------------------------------------------------ 等待项静音（按卡）
  const snoozesFile = join(STORAGE_DIR, 'snoozes.json')
  const snoozeStore = createJsonStore({
    file: snoozesFile,
    initial: () => ({}),
    parse: (raw) => {
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('静音表格式无效（不是对象）')
      for (const [taskId, record] of Object.entries(raw)) {
        if (record === null || typeof record !== 'object' || Array.isArray(record)) throw new Error('静音表格式无效（' + taskId + ' 不是对象）')
        if (!Number.isFinite(Number(record.until))) throw new Error('静音表格式无效（' + taskId + ' 缺少 until）')
      }
      return raw
    },
  })

  function pruneSnoozes(parsed) {
    const now = Date.now()
    const result = {}
    for (const [taskId, record] of Object.entries(parsed ?? {})) {
      if (record === null || typeof record !== 'object') continue
      const until = Number(record.until)
      if (!Number.isFinite(until) || until <= now) continue
      result[taskId] = { until, createdAt: Number(record.createdAt) || 0, reason: String(record.reason ?? '') }
    }
    return result
  }

  function loadSnoozes() {
    try {
      return pruneSnoozes(snoozeStore.loadSync())
    } catch {
      return {}
    }
  }

  async function saveSnoozes(next = state.snoozes) {
    if (disposed) return
    // 先落盘再替换内存：写失败（降级/冲突/磁盘错误）时内存保持旧值，调用方得到明确错误。
    writeIndexStore('snoozes', snoozeStore, next, true)
    state.snoozes = next
  }

  state.snoozes = loadSnoozes()

  // ---------------------------------------------------------- IM 摘要（P4）
  const notifiedFile = join(STORAGE_DIR, 'notified.json')
  const notifiedStore = createJsonStore({
    file: notifiedFile,
    initial: () => [],
    parse: (raw) => {
      if (!Array.isArray(raw)) throw new Error('IM 去重表格式无效（不是数组）')
      return raw.map(String)
    },
  })

  async function loadNotified() {
    if (state.notifiedLoaded) return state.notified
    state.notifiedLoaded = true
    try {
      state.notified = notifiedStore.loadSync().slice(-300)
    } catch {
      state.notified = []
    }
    return state.notified
  }

  async function saveNotified() {
    if (disposed) return
    state.notified = state.notified.slice(-300)
    // 通知去重是尽力而为，失败不影响分诊；最近错误进健康检查。
    writeIndexStore('notified', notifiedStore, state.notified, false)
  }

  function webhookUrl() {
    return String(cfg.imWebhook ?? '').trim()
  }

  async function sendWebhook(text) {
    const url = webhookUrl()
    if (url === '') return { sent: false, reason: '未配置 imWebhook' }
    const payload = /feishu|larksuite/i.test(url)
      ? { msg_type: 'text', content: { text } }
      : /qyapi\.weixin\.qq\.com/i.test(url)
        ? { msgtype: 'text', text: { content: text } }
        : { text }
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(8000),
    })
    return { sent: res.ok, status: res.status }
  }

  function alertKeys(triage) {
    const keys = []
    for (const item of triage.attention ?? []) {
      if (item.kind === 'waiting' || item.kind === 'stale' || item.kind === 'overdue') keys.push(item.taskId)
    }
    return keys
  }

  /** 一次性播报多张完成卡，最多列 5 张，避免刷屏。 */
  async function sendDone(doneTasks) {
    const shown = doneTasks.slice(0, 5)
    const lines = ['小宝 · 完成（' + doneTasks.length + '）']
    for (const task of shown) {
      lines.push('• ' + (task.projectName !== undefined ? '[' + task.projectName + '] ' : '') +
        (task.identifier !== undefined ? task.identifier + ' ' : '') + String(task.title ?? ''))
    }
    if (doneTasks.length > shown.length) lines.push('• …还有 ' + (doneTasks.length - shown.length) + ' 张')
    lines.push('', '回复这个机器人不会操作看板；需要处理请打开 DSH 的「小宝」面板。')
    return sendWebhook(lines.join('\n'))
  }

  /**
   * IM 推送：两类信号。
   *  1. 待拍板 / 卡住（原有）—— 首次启动只播种；
   *  2. 新完成（P5）—— 同样先播种，避免把历史完成全推一遍。
   * 两类共用 notified.json，键前缀 'done:' 区分，顺序 await 保证不丢写。
   */
  async function notifyIm(triage, board) {
    if (webhookUrl() === '') return { sent: false, reason: '未配置 imWebhook' }
    const doneEnabled = cfg.notifyOnDone !== false
    const doneTasks = (Array.isArray(board?.tasks) ? board.tasks : []).filter((task) => task?.status === 'done')
    const doneKeys = doneTasks.map((task) => 'done:' + task.id)
    const keys = alertKeys(triage)
    const notified = await loadNotified()
    if (!state.seeded || (doneEnabled && !state.doneSeeded)) {
      state.seeded = true
      state.doneSeeded = true
      state.notified = Array.from(new Set([...notified, ...keys, ...doneKeys]))
      trackWrite(saveNotified())
      return { sent: false, reason: '首次启动只播种，不推送' }
    }
    const fresh = keys.filter((key) => !notified.includes(key))
    const freshDone = doneEnabled ? doneTasks.filter((task) => !notified.includes('done:' + task.id)) : []
    const results = []
    if (fresh.length > 0) {
      const focus = triage.focus.slice(0, 3)
      const lines = ['小宝 · 注意力', triage.summary, '']
      for (const item of focus) lines.push('• [' + item.projectName + '] ' + item.title + '（' + item.identifier + ' · ' + item.reason + '）')
      lines.push('', '回复这个机器人不会操作看板；需要处理请打开 DSH 的「小宝」面板。')
      const result = await sendWebhook(lines.join('\n'))
      results.push(result)
      if (result.sent) state.notified = Array.from(new Set([...state.notified, ...fresh]))
    }
    if (freshDone.length > 0) {
      const result = await sendDone(freshDone)
      results.push(result)
      if (result.sent) state.notified = Array.from(new Set([...state.notified, ...freshDone.map((task) => 'done:' + task.id)]))
    }
    if (results.length === 0) return { sent: false, reason: '没有新增信号' }
    trackWrite(saveNotified())
    return results.find((item) => item.sent === true) ?? results[0]
  }

  // ------------------------------------------------- 子任务状态变化 → IM（v0.9）
  function clipText(text, max) {
    const value = String(text ?? '').trim()
    return value.length <= max ? value : value.slice(0, Math.max(0, max - 1)) + '…'
  }

  /**
   * 子任务结束时人最需要知道「结果 + 下一步」：
   * 通过审核、被要求修改、审核没结论、失败、超时、或手动审核模式下待审核，各推一条。
   * 中间的 running / reviewing 不推，避免刷屏。
   */
  function subtaskNotice(change) {
    if (change === null || typeof change !== 'object') return null
    const who = (change.projectName ? '[' + change.projectName + '] ' : '') +
      (change.taskIdentifier ?? change.taskId ?? '') + ' ' + String(change.taskTitle ?? '').trim()
    const reason = typeof change.error === 'string' && change.error !== '' ? '原因：' + clipText(change.error, 300) : ''
    const reviewText = change.review?.textExcerpt ? clipText(change.review.textExcerpt, 400) : ''
    switch (change.status) {
      case 'passed':
        return ['✅ 小宝 · 子任务通过审核', who, '独立审核通过，卡片已移入 done。', '', '打开 DSH 的「小宝」面板查看审核意见。'].join('\n')
      case 'changes_requested':
        return ['⚠️ 小宝 · 审核要求修改', who, '独立审核退回，卡片已回到 in_progress；等你决定：打开面板追加纠正并重跑，或暂停。', ...(reviewText !== '' ? ['', '审核意见：' + reviewText] : []), '', '打开 DSH 的「小宝」面板处理。'].join('\n')
      case 'review_error':
        return ['❌ 小宝 · 审核未给出结论', who, reason === '' ? '独立审核没有给出明确结论。' : reason, '', '打开 DSH 的「小宝」面板处理：可重新发起审核，或追加纠正重跑。'].join('\n')
      case 'failed':
        return ['❌ 小宝 · 子任务失败', who, reason === '' ? '执行会话异常结束。' : reason, '', '打开 DSH 的「小宝」面板处理：查看输出、追加纠正重跑或暂停。'].join('\n')
      case 'timed_out':
        return ['⏱ 小宝 · 子任务超时', who, reason === '' ? '超过时限未结束，已自动暂停。' : reason, '', '打开 DSH 的「小宝」面板处理：查看证据、追加纠正重跑。'].join('\n')
      case 'awaiting_review':
        if (change.autoReview !== false) return null
        return ['📝 小宝 · 子任务完成，等待你发起审核', who, '执行会话已结束；这张卡没有自动发起独立审核。', '', '打开 DSH 的「小宝」面板，点「审核」发起独立审核。'].join('\n')
      default:
        return null
    }
  }

  let notifyChain = Promise.resolve()
  function onSubtaskChange(change) {
    if (cfg.notifyOnSubtask === false) return
    if (webhookUrl() === '') return
    const text = subtaskNotice(change)
    if (text === null) return
    // 串行发送，避免多条状态变化并发打网络导致乱序；失败只影响提醒，不影响状态机。
    notifyChain = notifyChain.then(async () => {
      try {
        await sendWebhook(text)
      } catch {
        // IM 推送失败不阻塞子任务状态机。
      }
    })
  }

  /** 生成简报；send=true 时同时推到 IM。面板「简报」按钮与 bao_digest 工具共用。 */
  async function digestNow(options = {}) {
    const triage = await refresh()
    const board = state.board ?? { tasks: [] }
    const digest = buildDigest(board, triage, { now: Date.now() })
    const text = state.stale
      ? digest.text.replace('\n\n回复机器人不会操作看板', '\n\n（数据源暂时不可达，以上是旧快照）\n回复机器人不会操作看板')
      : digest.text
    if (options.send !== true) return { ...digest, text, sent: false }
    const result = await sendWebhook(text)
    return { ...digest, text, ...result }
  }

  async function persist(triage) {
    if (disposed) return
    await mkdir(STORAGE_DIR, { recursive: true })
    const target = join(STORAGE_DIR, 'triage.json')
    const tmp = target + '.tmp-' + process.pid
    await writeFile(tmp, JSON.stringify({
      // fetchedAt 是「数据的时刻」，不是「这次写入的时刻」：stale 时它保持不变。
      fetchedAt: new Date(state.fetchedAt || Date.now()).toISOString(),
      backend: state.backend,
      stale: state.stale,
      triage,
    }, null, 2), 'utf8')
    await rename(tmp, target)
  }

  function refresh(force = false) {
    const now = Date.now()
    if (state.inflight !== null) return state.inflight
    // 节流看「上次尝试」而不是「上次成功」：stale 时也要挡住重复探测，
    // 否则面板每刷新一次就白等一轮探测超时（2.5s + 0.3s + 2.5s）。
    if (!force && state.snapshot !== null && now - state.attemptAt < 15000) return Promise.resolve(state.snapshot)
    state.attemptAt = now
    state.inflight = (async () => {
      try {
        const backend = await resolveBackend(cfg, { previousKind: state.lastKind })
        state.backend = backend.kind
        let board
        try {
          board = await backend.fetchBoard()
        } catch (error) {
          // 看板曾经可读 → 保留上次快照并标 stale，绝不静默切成空的本地清单。
          if (backend.kind === 'taskboard' && state.lastKind === 'taskboard' && state.board !== null) {
            state.stale = true
            state.error = '看板暂时不可达：' + (error instanceof Error ? error.message : String(error))
            if (state.snapshot !== null) return state.snapshot
          }
          throw error
        }
        // 卸载后到达的结果只用来兑现调用方的 Promise，不改状态、不写盘、不推送。
        if (disposed) {
          if (state.snapshot !== null) return state.snapshot
          return buildTriage(board, { wipLimit: cfg.wipLimit, staleHours: cfg.staleHours, focusLimit: cfg.focusLimit, waitingStaleHours: cfg.waitingStaleHours, snoozes: state.snoozes })
        }
        state.stale = false
        state.lastKind = backend.kind
        const blocked = (Array.isArray(board.tasks) ? board.tasks : [])
          .filter((task) => task.status === 'blocked')
          .slice(0, 15)
        const activity = {}
        await Promise.allSettled(blocked.map(async (task) => {
          try {
            const comments = await (await resolveBackend(cfg)).getComments( task.id, 5000)
            let latest = 0
            for (const comment of comments) {
              const t = Date.parse(comment?.createdAt)
              if (Number.isFinite(t) && t > latest) latest = t
            }
            if (latest > 0) activity[task.id] = new Date(latest).toISOString()
          } catch {
            // 单卡评论读取失败不阻塞分诊。
          }
        }))
        state.board = board
        state.activity = activity
        const triage = buildTriage(board, {
          wipLimit: cfg.wipLimit,
          staleHours: cfg.staleHours,
          focusLimit: cfg.focusLimit,
          waitingStaleHours: cfg.waitingStaleHours,
          snoozes: state.snoozes,
          activity,
        })
        state.snapshot = triage
        state.fetchedAt = Date.now()
        state.error = null
        trackWrite(persist(triage))
        if (!state.stale) notifyIm(triage, board).catch(() => {})
        return triage
      } catch (error) {
        state.error = error instanceof Error ? error.message : String(error)
        if (state.snapshot !== null) return state.snapshot
        const empty = buildTriage({ projects: [], tasks: [] }, {
          wipLimit: cfg.wipLimit,
          staleHours: cfg.staleHours,
          focusLimit: cfg.focusLimit,
          waitingStaleHours: cfg.waitingStaleHours,
          snoozes: state.snoozes,
        })
        empty.error = state.error
        return empty
      } finally {
        state.inflight = null
      }
    })()
    return state.inflight
  }

  async function triageFor(projectHint, force = false) {
    const triage = await refresh(force)
    const hint = projectHint === undefined || projectHint === null ? '' : String(projectHint).trim()
    if (hint === '') return { ...triage, backend: state.backend }
    // 有原始看板数据时从头按项目重算：先过滤再统计、排序、截断，
    // 这样焦点/待办/计数/风险/摘要全部是项目口径，而非全局结果的残片。
    if (state.board !== null) {
      const scoped = buildTriage(state.board, {
        wipLimit: cfg.wipLimit,
        staleHours: cfg.staleHours,
        focusLimit: cfg.focusLimit,
        waitingStaleHours: cfg.waitingStaleHours,
        snoozes: state.snoozes,
        activity: state.activity,
        projectHint: hint,
      })
      return { ...scoped, backend: state.backend }
    }
    const narrowed = narrowTriage(triage, hint)
    return { ...narrowed, backend: state.backend }
  }

  /** 可选宿主服务：mock ctx 可能没有 get()，取不到一律当没有。 */
  function hostService(serviceName) {
    try {
      return typeof ctx.get === 'function' ? ctx.get(serviceName) : undefined
    } catch {
      return undefined
    }
  }

  async function intake(args, source) {
    const request = String(args?.request ?? '').trim()
    if (request === '') throw new Error('request 为空：把用户原话完整放进 request')
    const backend = await resolveBackend(cfg)
    state.backend = backend.kind
    const board = await backend.fetchBoard()
    const resolved = resolveProject(board.projects, args?.project, process.cwd())
    const title = String(args?.title ?? '').trim() === '' ? deriveTitle(request) : String(args.title).trim()
    if (title === '') throw new Error('无法从 request 生成标题，请显式传 title')
    const duplicate = findDuplicate(board.tasks, resolved.project.id, title)
    if (duplicate !== undefined) {
      return {
        created: false,
        deduped: true,
        task: summarizeTask(duplicate, resolved.project),
        project: resolved.project,
        reason: '同项目已有同名未完成卡，未重复创建',
      }
    }
    const description = buildDescription({ request, acceptance: args?.acceptance, source })
    const created = await (await resolveBackend(cfg)).createTask( {
      projectId: resolved.project.id,
      title,
      description,
      status: 'todo',
    })
    // 同步深化：本地扫描 + 确定性六段稿；配置允许时让模型读少量候选文件润色，
    // 无模型、超时、输出不合规都回落规则稿。风险分级始终由规则判定。
    let brief = null
    try {
      const scan = await scanWorkspace(resolved.project.workspacePath)
      const rules = deepenRequest({ request, acceptance: args?.acceptance, project: resolved.project, scan })
      brief = rules
      if (deepenModeOf(cfg) !== 'rules') {
        const outcome = await deepenWithModel({
          request,
          acceptance: args?.acceptance,
          project: resolved.project,
          scan,
          base: rules,
          llm: hostService('llm'),
          selection: resolveDeepenSelection(cfg, hostService('agentDefaultModel')?.currentSelection?.() ?? null),
          timeoutMs: resolveDeepenTimeoutMs(cfg.deepenTimeoutSeconds),
        })
        brief = outcome.brief
      }
      await (await resolveBackend(cfg)).addComment( created.id, brief.briefText)
    } catch (error) {
      brief = { lane: 'unknown', goal: title, questions: [], briefText: '深化稿生成失败：' + (error instanceof Error ? error.message : String(error)) }
    }
    state.snapshot = null
    return {
      created: true,
      deduped: false,
      task: summarizeTask(created, resolved.project),
      project: resolved.project,
      reason: resolved.reason,
      brief,
    }
  }

  // ------------------------------------------------------- 企微入站指令
  const wecomState = { status: 'off' }

  function describeTask(task, projectName) {
    const name = projectName ?? task?.projectName ?? ''
    return [task?.identifier ?? task?.id, name, task?.status, task?.priority]
      .filter((part) => String(part ?? '').trim() !== '')
      .join(' · ')
  }

  async function runWecomCommand(text) {
    const command = parseCommand(text)
    if (command.kind === 'triage') {
      const triage = await refresh(true)
      const focus = (triage.focus ?? []).slice(0, 3).map((item, index) => {
        const why = item.reason ? '（' + item.reason + '）' : ''
        return (index + 1) + '. ' + (item.projectName ?? '') + ' ' + (item.identifier ?? '') + ' ' + (item.title ?? '') + why
      })
      return [
        triage.summary,
        '',
        focus.length > 0 ? focus.join('\n') : '此刻没有需要你介入的事。',
        '',
        '回复「开始 1」按序号开工；「交办 项目：一句话」建卡。',
      ].join('\n')
    }
    async function resolveRef(ref) {
      const key = String(ref ?? '').trim()
      if (key === '') return ''
      if (!/^\d+$/.test(key)) {
        if (/^[A-Za-z0-9][0-9A-Za-z_-]{5,}$/.test(key) && /\d/.test(key)) return key
        const triage = await refresh()
        const list = (triage.focus ?? []).filter((item) => item.taskId)
        const hit = list.find((item) => String(item.title ?? '').includes(key) || String(item.projectName ?? '') === key)
        return hit?.taskId ?? key
      }
      const triage = await refresh()
      const list = (triage.focus ?? []).filter((item) => item.taskId)
      const pick = list[Number(key) - 1]
      if (pick === undefined) return ''
      return pick.taskId
    }
    if (command.kind === 'start') {
      const taskId = await resolveRef(command.id)
      if (taskId === '') return '没有第 ' + command.id + ' 张卡；先发「看板」看列表。'
      try {
        const task = await (await resolveBackend(cfg)).getTask( taskId)
        if (task.status === 'done' || task.status === 'canceled') return '这张卡已经 ' + task.status + '，不重复开工。'
        if (task.status === 'in_progress') return '这张卡已经在推进：' + describeTask(task)
        const moved = await (await resolveBackend(cfg)).moveTask( task.id, task.version, 'in_progress')
        const next = moved.task ?? moved
        await (await resolveBackend(cfg)).addComment( task.id, '来自企业微信指令：开始。').catch(() => {})
        state.snapshot = null
        return '已开工：' + describeTask(next) + '\n看板会在 20 秒内派 worker 执行（dispatchEnabled=true）。'
      } catch (error) {
        return '没找到这张卡（' + (error instanceof Error ? error.message : String(error)) + '）；先发「看板」用序号或卡号。'
      }
    }
    if (command.kind === 'status') {
      const taskId = await resolveRef(command.id)
      if (taskId === '') return '没有第 ' + command.id + ' 张卡；先发「看板」看列表。'
      try {
        const task = await (await resolveBackend(cfg)).getTask( taskId)
        const lines = [
          describeTask(task),
          '标题：' + (task.title ?? ''),
          '更新：' + (task.updatedAt ?? '') + (task.dueDate ? ' · 到期：' + task.dueDate : ''),
        ]
        if (task.description) lines.push('', String(task.description).slice(0, 600))
        return lines.join('\n')
      } catch (error) {
        return '没找到这张卡（' + (error instanceof Error ? error.message : String(error)) + '）；先发「看板」用序号或卡号。'
      }
    }
    if (command.kind === 'intake') {
      const result = await intake({
        request: command.request,
        project: command.project === '' ? undefined : command.project,
        acceptance: command.acceptance === '' ? undefined : command.acceptance,
      }, '企业微信')
      const name = result.project?.name
      if (result.deduped) return '已有同类卡，未重复建：' + describeTask(result.task, name)
      const lines = [
        '已建卡：' + describeTask(result.task, name),
        '目标：' + String(result.brief?.goal ?? result.task?.title ?? ''),
      ]
      const questions = Array.isArray(result.brief?.questions) ? result.brief.questions.slice(0, 2) : []
      if (questions.length > 0) lines.push('待确认：' + questions.join('；'))
      return lines.join('\n')
    }
    return HELP_TEXT
  }

  // ------------------------------------------------------- P5 自审查
  const VERSION = '0.23.0'

  /**
   * v0.22 · 关键数据存储健康汇总：统一列出每个存储组件是否降级、最近写入错误、是否从备份恢复。
   * 只读汇总各组件状态；其中本地任务库会触发一次加载以核对磁盘，供 /health 与 bao_selfcheck 使用。
   */
  function storageHealth() {
    const components = {}
    const add = (name, status) => {
      if (status === null || status === undefined) return
      const effective = { ...status }
      const error = effective.persistError ?? effective.lastWriteError ?? null
      effective.persistError = error
      effective.ok = effective.status !== 'degraded' && effective.degraded !== true && error === null
      effective.warn = effective.ok && (effective.status === 'recovered'
        || (typeof effective.lastBackupWarning === 'string' && effective.lastBackupWarning !== ''))
      components[name] = effective
    }
    add('snoozes', indexStoreStatus('snoozes', snoozeStore))
    add('digest', indexStoreStatus('digest', digestStore))
    add('notified', indexStoreStatus('notified', notifiedStore))
    add('localTasks', localStorageStatus())
    add('subtasks', subtasks?.persistenceStatus?.() ?? null)
    add('approvals', subtasks?.approvalStorageStatus?.() ?? null)
    add('timelineReports', timelineReports?.persistenceStatus?.() ?? null)
    add('knowledge', knowledgeBase?.persistenceStatus?.() ?? null)
    add('failureRecovery', failureRecovery?.persistenceStatus?.() ?? null)
    const broken = Object.entries(components).filter(([, status]) => !status.ok).map(([name, status]) => ({ name, error: status.persistError ?? status.error ?? '存储降级' }))
    const warnings = Object.entries(components).filter(([, status]) => status.ok && status.warn).map(([name, status]) => ({ name, detail: status.status === 'recovered' ? ('已从备份恢复：' + (status.restoredFrom ?? '')) : ('备份提示：' + (status.lastBackupWarning ?? '')) }))
    const lastBackupAt = Object.values(components)
      .map((status) => typeof status.lastBackupAt === 'string' ? status.lastBackupAt : null)
      .filter((value) => value !== null)
      .sort()
      .pop() ?? null
    return { ok: broken.length === 0, components, broken, warnings, lastBackupAt }
  }

  async function selfcheck() {
    const triage = await refresh()
    const board = state.board ?? { projects: [], tasks: [] }
    const tasks = Array.isArray(board.tasks) ? board.tasks : []
    const checks = []
    const push = (check) => checks.push(check)

    push({
      id: 'board',
      ok: state.error === null || state.stale,
      warn: state.stale,
      detail: state.error === null
        ? '数据源读取正常（' + state.backend + '）'
        : (state.stale ? '看板暂时不可达，使用 ' + Math.round((Date.now() - state.fetchedAt) / 60000) + ' 分钟前快照' : '数据源读取失败：' + state.error),
    })
    const ageMinutes = state.fetchedAt === 0 ? null : Math.round((Date.now() - state.fetchedAt) / 60000)
    push({
      id: 'freshness',
      ok: ageMinutes !== null && ageMinutes <= 30,
      detail: ageMinutes === null ? '还没有成功快照' : '快照 ' + ageMinutes + ' 分钟前',
    })
    const byProjectOpen = (triage.byProject ?? []).reduce((sum, project) => sum + Number(project.open ?? 0), 0)
    push({
      id: 'counts',
      ok: byProjectOpen === Number(triage.counts?.open ?? -1),
      detail: '项目未完成合计 ' + byProjectOpen + ' / 分诊计数 ' + (triage.counts?.open ?? '无'),
    })
    push({
      id: 'todos',
      ok: Number(triage.counts?.todos ?? -1) === (triage.todos ?? []).length,
      detail: '该做 ' + (triage.todos ?? []).length + ' 张 / 计数 ' + (triage.counts?.todos ?? '无'),
    })
    const staleHours = Number(cfg.staleHours) || 24
    const blockedTasks = tasks.filter((task) => task.status === 'blocked' && !task.archivedAt)
    const staleRiskIds = new Set((triage.risks ?? []).filter((risk) => risk.kind === 'stale-blocked').map((risk) => risk.taskId))
    const unexplained = blockedTasks.filter((task) => {
      if (staleRiskIds.has(task.id)) return false
      const last = Date.parse(state.activity[task.id] ?? task.updatedAt ?? task.createdAt ?? '')
      if (!Number.isFinite(last)) return true
      return Date.now() - last >= staleHours * 3600 * 1000
    })
    push({
      id: 'blocked',
      ok: unexplained.length === 0,
      detail: unexplained.length === 0
        ? blockedTasks.length + ' 张 blocked 均有解释（风险或近期活动）'
        : unexplained.length + ' 张 blocked 既没进风险也没近期活动',
    })
    push({
      id: 'im',
      ok: true,
      warn: webhookUrl() === '',
      detail: webhookUrl() === '' ? '未配置 IM webhook，移动端摘要不可用' : 'IM webhook 已配置',
    })
    // 「小宝」模式是否已注册：preset-bao 随 bundle patch 在 DSH 启动时加载，
    // 没重启前 resolve('bao') 落空 —— 这就是「GUI 里选不到小宝 / 一键汇报 503」的原因。
    // 没有 agentPresets 服务的宿主（CLI / headless）只算提示，不算失败。
    let presetCheck
    try {
      const presets = ctx.get('agentPresets')
      if (presets === undefined || typeof presets.resolve !== 'function') {
        presetCheck = { ok: true, warn: true, detail: '当前宿主没有 agentPresets 服务（非 GUI 会话环境），「小宝」模式仅桌面端可用' }
      } else {
        const resolved = await presets.resolve('bao')
        const registered = resolved !== null && resolved !== undefined
        presetCheck = registered
          ? { ok: true, detail: '「小宝」模式已注册，可直接用面板一键开汇报会话' }
          : { ok: false, detail: '「小宝」模式未注册：重启 DSH 让 preset-bao 生效' }
      }
    } catch (error) {
      presetCheck = { ok: false, detail: '「小宝」模式解析失败：' + (error instanceof Error ? error.message : String(error)) }
    }
    push({ id: 'preset', ...presetCheck })
    const wecomConfigured = String(cfg.wecomBotId ?? '').trim() !== '' && String(cfg.wecomBotSecret ?? '').trim() !== ''
    const wecomOnline = ['online', 'connecting', 'reconnecting'].includes(wecomState.status)
    push({
      id: 'wecom',
      ok: true,
      warn: !wecomConfigured || wecomState.status === 'missing-allowlist' || !wecomOnline,
      detail: wecomState.status === 'missing-allowlist'
        ? '企微未启动：白名单为空（missing-allowlist），请先配置 wecomAllowUsers 再连接'
        : wecomConfigured
          ? (wecomOnline ? '企微长连接：' + wecomState.status : '企微长连接未建立，当前：' + wecomState.status)
          : '未配置企微 BotID/Secret，企微指令不可用',
    })
    push({
      id: 'focus',
      ok: true,
      warn: (triage.attention ?? []).length > 0 && (triage.focus ?? []).length === 0,
      detail: '焦点 ' + (triage.focus ?? []).length + ' 条 / 全部信号 ' + (triage.attention ?? []).length + ' 条',
    })
    const kb = knowledgeBase?.stats?.() ?? null
    push({
      id: 'knowledge',
      ok: kb !== null,
      warn: kb === null,
      detail: kb === null
        ? '本地知识库未初始化'
        : '本地知识库：有效 ' + kb.active + ' 条（归档 ' + kb.archived + ' 条），时间线自动沉淀 '
          + (cfg.knowledgeAutoCapture === false ? '已关闭' : '已开启'),
    })
    const recovery = failureRecovery?.overview?.({ limit: 1 }) ?? null
    push({
      id: 'recovery',
      ok: recovery !== null,
      warn: recovery === null || recovery.enabled === false || recovery.totals.exhausted > 0,
      detail: recovery === null
        ? '失败自动续跑管理器未初始化'
        : (recovery.enabled === false
            ? '失败自动续跑已关闭（failureRecoveryEnabled=false）'
            : '失败自动续跑已开启：最多 ' + recovery.maxAttempts + ' 次，起始间隔 ' + Math.round(recovery.baseDelayMs / 1000) + ' 秒，指数退避至 ' + Math.round(recovery.maxDelayMs / 1000) + ' 秒；当前等待 ' + recovery.totals.scheduled + '，已耗尽 ' + recovery.totals.exhausted),
    })
    const storage = storageHealth()
    const backupNote = storage.lastBackupAt === null ? '尚未产生成功备份' : ('最近成功备份：' + storage.lastBackupAt)
    push({
      id: 'storage',
      ok: storage.ok,
      warn: storage.ok && storage.warnings.length > 0,
      detail: storage.ok
        ? (storage.warnings.length === 0
            ? '关键数据存储正常：' + Object.keys(storage.components).length + ' 个组件健康；' + backupNote
            : '关键数据存储可用，但有恢复/备份提示：' + storage.warnings.map((item) => item.name + '（' + item.detail + '）').join('；') + '；' + backupNote)
        : '关键数据存储异常：' + storage.broken.map((item) => item.name + '（' + item.error + '）').join('；') + '；' + backupNote,
    })

    const ok = checks.filter((check) => check.warn !== true).every((check) => check.ok)
    return {
      ok,
      version: VERSION,
      generatedAt: new Date().toISOString(),
      summary: triage.summary,
      checks,
      storage,
    }
  }

  async function resolveTaskRef(ref) {
    const key = String(ref ?? '').trim()
    if (key === '') throw new Error('缺少卡片 id 或卡号')
    const match = (task) => task.id === key || String(task.identifier ?? '').toLowerCase() === key.toLowerCase()
    let task = (state.board?.tasks ?? []).find(match)
    if (task === undefined) {
      const board = await (await resolveBackend(cfg)).fetchBoard()
      task = (board.tasks ?? []).find(match)
    }
    if (task === undefined) throw new Error('没找到卡 ' + key)
    return task
  }

  /** 把一张「等你拍板」的卡静音若干小时；只写静音表，不动卡片状态，也不丢分发历史。 */
  async function snoozeTask({ task: ref, hours = 24, reason = '' } = {}) {
    const h = Number(hours)
    if (!Number.isFinite(h) || h <= 0 || h > 24 * 30) throw new Error('静音时长需在 1～720 小时之间')
    const task = await resolveTaskRef(ref)
    if (!isWaitingUser(task)) throw new Error('只有「等你拍板」的卡可以静音：' + (task.identifier ?? task.id))
    const now = Date.now()
    const until = now + h * 3600 * 1000
    const next = { ...state.snoozes, [task.id]: { until, createdAt: now, reason: String(reason ?? '').trim().slice(0, 200) } }
    await saveSnoozes(next)
    state.snapshot = null
    return {
      taskId: task.id,
      identifier: task.identifier,
      title: task.title,
      hours: h,
      until: new Date(until).toISOString(),
    }
  }

  async function unsnoozeTask(ref) {
    const task = await resolveTaskRef(ref)
    const changed = state.snoozes[task.id] !== undefined
    if (changed) {
      const next = { ...state.snoozes }
      delete next[task.id]
      await saveSnoozes(next)
      state.snapshot = null
    }
    return { taskId: task.id, identifier: task.identifier, title: task.title, changed }
  }

  async function performAction(body) {
    const id = String(body?.id ?? '').trim()
    if (id === '') throw new Error('缺少卡片 id')
    const action = String(body?.action ?? '')
    if (action === 'comment') {
      const text = String(body?.text ?? '').trim()
      if (text === '') throw new Error('备注内容为空')
      await (await resolveBackend(cfg)).addComment( id, text)
      state.snapshot = null
      return { ok: true, action, id }
    }
    if (action === 'status') {
      const status = String(body?.status ?? '')
      const allowed = ['backlog', 'todo', 'in_progress', 'blocked', 'in_review', 'done']
      if (!allowed.includes(status)) throw new Error('不支持的状态：' + status)
      const fresh = await (await resolveBackend(cfg)).getTask( id)
      const moved = await (await resolveBackend(cfg)).moveTask( id, fresh.version, status)
      state.snapshot = null
      return { ok: true, action, task: moved.task ?? moved }
    }
    if (action === 'snooze' || action === 'unsnooze') {
      const result = action === 'snooze'
        ? await snoozeTask({ task: id, hours: body?.hours ?? 24, reason: body?.reason ?? '' })
        : await unsnoozeTask(id)
      return { ok: true, action, ...result }
    }
    throw new Error('未知 action：' + action)
  }

  async function taskDetail(query) {
    const id = String(query?.get('id') ?? '').trim()
    let taskId = id
    if (taskId === '') {
      const identifier = String(query?.get('identifier') ?? '').trim()
      if (identifier === '') throw new Error('需要 id 或 identifier')
      const board = state.board ?? await fetchBoard(cfg.apiBase)
      const found = (board.tasks ?? []).find((task) => task.identifier === identifier)
      if (found === undefined) throw new Error('没找到卡 ' + identifier)
      taskId = found.id
    }
    const task = await (await resolveBackend(cfg)).getTask( taskId)
    const comments = await (await resolveBackend(cfg)).getComments( taskId, 8000)
    const brief = comments.filter((comment) => /<!--\s*dsh-brief/i.test(String(comment?.body ?? ''))).pop()
    return {
      ok: true,
      task,
      brief: brief === undefined ? null : {
        author: brief.authorName ?? brief.author ?? '',
        createdAt: brief.createdAt ?? '',
        body: String(brief.body ?? ''),
      },
    }
  }

  ctx.effect(() => ctx.systemPrompt.section({
    name: 'dsh-bao',
    order: 207,
    text: PROMPT_TEXT,
  }), 'dsh-bao: system prompt')

  ctx.effect(() => ctx.tools.register({
    name: 'bao_triage',
    description: '查看「小宝」的全局注意力分诊：谁在等你拍板、什么在推进、哪些任务卡住或空转、下一步建议先做哪个。用户问「现在怎么样 / 先做哪个 / 有什么在等我 / 有没有卡住的」时调用。等待项超过 72 小时会标为陈旧等待并降权。action=snooze 可把某张等待卡静音若干小时（只影响分诊与提醒，不改卡片状态），action=unsnooze 恢复。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['overview', 'snooze', 'unsnooze'], description: '默认 overview；snooze=静音一张等待卡；unsnooze=恢复提醒。' },
        task: { type: 'string', description: 'action=snooze/unsnooze 时的卡片 id 或卡号（如 P-5）。' },
        hours: { type: 'number', description: '静音时长（小时），默认 24，范围 1～720。' },
        reason: { type: 'string', description: '可选静音备注（如“等供应商回复”）。' },
        project: { type: 'string', description: '只看某个项目（名称或 id），省略则看全部。' },
      },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          summary: { type: 'string' },
          counts: { type: 'object' },
          focus: { type: 'array' },
          risks: { type: 'array' },
          projects: { type: 'array' },
          backend: { type: 'string' },
          snoozed: { type: 'array' },
          notice: { type: 'string' },
        },
      },
      render: (args, value) => [{
        type: 'text',
        text: (value?.backend ? '数据源：' + (value.backend === 'local' ? '本地清单' : '任务看板') + '\n' : '') + renderTriage(value),
      }],
    },
    async execute(args) {
      const action = String(args?.action ?? 'overview').toLowerCase()
      if (action === 'overview') return triageFor(args?.project)
      if (action === 'snooze') {
        const result = await snoozeTask({ task: args?.task, hours: args?.hours ?? 24, reason: args?.reason ?? '' })
        const triage = await triageFor(args?.project, true)
        return { ...triage, notice: '已静音 ' + result.identifier + '「' + result.title + '」至 ' + new Date(result.until).toLocaleString('zh-CN', { hour12: false }) + '，到期自动恢复；卡片状态未改变。' }
      }
      if (action === 'unsnooze') {
        const result = await unsnoozeTask(args?.task)
        const triage = await triageFor(args?.project, true)
        return { ...triage, notice: result.changed ? '已恢复提醒：' + result.identifier + '「' + result.title + '」' : result.identifier + ' 当前没有静音记录' }
      }
      throw new Error('未知 action：' + action + '（支持 overview / snooze / unsnooze）')
    },
  }), 'dsh-bao: tool bao_triage')

  ctx.effect(() => ctx.tools.register({
    name: 'bao_intake',
    description: '把用户一句话交办落成任务卡：自动选项目、保留用户原话、去重，并在建卡后同步深化成六段任务稿（目标/现状/改动范围/涉及文件/验收标准/验证命令/风险边界）写回评论。默认会用会话/配置的模型读少量候选文件润色（deepenMode=auto），模型不可用、超时或输出不合规会自动回落本地规则稿——不轮询、不等待。C 类高风险仍交给看板需求翻译官复核。用户说「把这个做了 / 帮我安排 / 记一下要做 X」时调用。',
    parameters: {
      type: 'object',
      properties: {
        request: { type: 'string', description: '用户原话（尽量完整，不要概括）。' },
        project: { type: 'string', description: '目标项目名称或 id；省略时按当前工作目录自动匹配，匹配不到落「全局」。' },
        title: { type: 'string', description: '可选标题；省略时取 request 第一行。' },
        acceptance: { type: 'string', description: '验收标准；用户没给就省略（卡里会要求翻译阶段先澄清）。' },
      },
      required: ['request'],
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          created: { type: 'boolean' },
          deduped: { type: 'boolean' },
          task: { type: 'object' },
          project: { type: 'object' },
          reason: { type: 'string' },
          brief: { type: 'object' },
        },
      },
      render: (args, value) => [{
        type: 'text',
        text: value.created
          ? '已建卡 ' + value.task.identifier + '（' + value.task.projectName + '）｜' + value.task.title +
            '\n\n**已同步深化**（' + (value.brief?.lane === 'C' ? 'C 类：高风险，需求翻译官会复核' : 'A 类：本地即时深化') + ' · ' +
            (value.brief?.source === 'model' ? '模型深化' + (value.brief?.model ? '：' + value.brief.model : '') : '本地规则稿') + '）：\n' +
            '目标：' + (value.brief?.goal ?? '') +
            (Array.isArray(value.brief?.questions) && value.brief.questions.length > 0 ? '\n待确认：' + value.brief.questions.join('；') : '') +
            (typeof value.brief?.fallbackReason === 'string' && value.brief.fallbackReason !== '' ? '\n模型深化未采纳：' + value.brief.fallbackReason : '') +
            '\n完整六段稿已写入卡内评论，面板可直接查看。'
          : '未重复建卡：' + value.task.identifier + '（' + value.task.projectName + '）｜' + value.task.title,
      }],
    },
    async execute(args) {
      return intake(args, '小宝 · 会话交办')
    },
  }), 'dsh-bao: tool bao_intake')

  ctx.effect(() => ctx.tools.register({
    name: 'bao_selfcheck',
    description: '自审查「小宝」的分诊是否可信：看板连通、快照新鲜度、计数一致性、blocked 是否都有解释、IM 通知配置、焦点完整性。用户问「小宝还准不准 / 自查一下」或准备依据分诊做决定前调用。',
    parameters: { type: 'object', properties: {} },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          version: { type: 'string' },
          summary: { type: 'string' },
          checks: { type: 'array' },
        },
      },
      render: (args, value) => {
        const lines = ['## 小宝 · 自审查（v' + value.version + ' · ' + (value.ok ? '通过' : '有问题') + '）', '', value.summary, '']
        for (const check of value.checks ?? []) {
          const mark = check.warn === true ? '⚠' : (check.ok ? '✅' : '❌')
          lines.push('- ' + mark + ' ' + check.id + '：' + check.detail)
        }
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute() {
      return selfcheck()
    },
  }), 'dsh-bao: tool bao_selfcheck')

  ctx.effect(() => ctx.tools.register({
    name: 'bao_digest',
    description: '生成「小宝」的每日简报：近 24 小时完成了什么、今天先做哪张、谁在等你拍板、哪些卡住了；带 send=true 会推送到已配置的飞书/企微 webhook。用户问「今天怎么样 / 给我一份日报 / 推一份简报」时调用。',
    parameters: {
      type: 'object',
      properties: {
        send: { type: 'boolean', description: 'true 时直接推送到 IM；省略或 false 只返回文本。' },
      },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          text: { type: 'string' },
          counts: { type: 'object' },
          sent: { type: 'boolean' },
          reason: { type: 'string' },
        },
      },
      render: (args, value) => [{
        type: 'text',
        text: String(value?.text ?? '') +
          (value?.sent === true ? '\n\n（已推送到 IM）' : (typeof value?.reason === 'string' && value.reason !== '' ? '\n\n（未推送：' + value.reason + '）' : '')),
      }],
    },
    async execute(args) {
      return digestNow({ send: args?.send === true })
    },
  }), 'dsh-bao: tool bao_digest')

  // ------------------------------------------------- 标准模式子任务监管
  // 按卡启动 standard 预设执行会话（可写）；状态机、结果/证据回写、独立审核
  // 与授权验收都在 lib/subtask.mjs，工具面只有 bao_subtask 一个。
  subtasks = createSubtaskManager({
    ctx,
    cfg,
    getAgentOptions: defaultAgentOptions,
    onChange: onSubtaskChange,
    storageFile: join(STORAGE_DIR, 'subtasks.json'),
    approvalsFile: join(STORAGE_DIR, 'brief-approvals.json'),
  })

  // ------------------------------------------- 会话时间线进展报告（v0.11）
  // 监听会话事件（有界内存环形缓冲）+ 按事件实时/手动增量摘要；只读快照与落盘报告，
  // 不开新会话、不写任务卡、不依赖任务看板。模型补摘要是可选增强，失败自动回落规则稿。
  // v0.12：时间线报告是「流」、知识库是「留」——每份新报告同时滚动沉淀为该会话一条
  // 最新进度，显式结论由 bao_knowledge 写入；两层互相独立，知识库不依赖报告是否轮转。
  knowledgeBase = createKnowledgeBase({
    storageFile: join(STORAGE_DIR, 'knowledge.json'),
    maxNotes: cfg.knowledgeMaxNotes,
  })
  timelineReports = createTimelineReportManager({
    ctx,
    cfg,
    getSelection: defaultAgentOptions,
    storageFile: join(STORAGE_DIR, 'timeline-reports.json'),
    onReport: ({ report, session }) => {
      if (cfg.knowledgeAutoCapture === false || knowledgeBase === null) return null
      return knowledgeBase.ingestReport({ report, session })
    },
  })
  failureRecovery = createFailureRecoveryManager({
    ctx,
    cfg,
    storageFile: join(STORAGE_DIR, 'failure-recovery.json'),
  })

  function renderKnowledge(value) {
    const action = String(value?.action ?? '')
    if (action === 'consolidate') {
      const lines = ['## 小宝本地知识库', '', '历史报告回填：扫描 ' + String(value?.reportsScanned ?? 0) + ' 份，含有效结论 ' + String(value?.reportsWithOutcome ?? 0) + ' 份，无结论跳过 ' + String(value?.reportsSkipped ?? 0) + ' 份；涉及 ' + String(value?.sessionsScanned ?? 0) + ' 个会话，写入 ' + String(value?.consolidatedReports ?? 0) + ' 条独立进展（' + String(value?.conclusionsStored ?? 0) + ' 条结论，' + String(value?.reportsDeduped ?? 0) + ' 份结论已覆盖或重复）',
        '- 正文不含工具流水、报错或内部旁白；每份报告独立成条，不覆盖会话最新进展，也不触碰显式记忆。',
        '- 历史备份：读取 ' + String(value?.backups?.used ?? 0) + ' / ' + String(value?.backups?.scanned ?? 0) + ' 份' + (value?.backups?.skipped ? '，损坏跳过 ' + String(value.backups.skipped) + ' 份' : ''),
      ]
      if (value?.archivedLegacy) lines.push('- 已归档旧整合稿：' + String(value.archivedLegacy) + ' 条（内容改由逐报告条目承载）')
      if (value?.compacted) {
        lines.push('- 报告库清理：' + String(value.compacted.before) + ' → ' + String(value.compacted.kept) + ' 份（移除 ' + String(value.compacted.removed) + ' 份）')
        if (value.compacted.backupFile) lines.push('- 清理前备份：' + String(value.compacted.backupFile))
      }
      const notes = Array.isArray(value?.notes) ? value.notes : []
      for (const note of notes) {
        lines.push('', '### ' + String(note.title ?? '') + '（' + String(note.project ?? '') + '）')
        lines.push('- id：' + String(note.id ?? '') + '｜会话：' + String(note.sessionId ?? '').slice(0, 8) + '｜写入 ' + String(note.conclusions ?? 0) + ' 条结论' + (note.deduped === true ? '（已存在）' : (note.updated === true ? '（已更新）' : '')))
        const found = knowledgeBase?.getNote?.(note.id) ?? null
        if (found) lines.push(String(found.content ?? ''))
      }
      return lines.join('\n')
    }
    if (action === 'remember') {
      const note = value?.note ?? {}
      const state = value?.deduped === true
        ? '已存在相同知识，未重复写入'
        : (value?.updated === true ? '已更新原有条目' : '已记住')
      const lines = ['## 小宝本地知识库', '', state, '']
      lines.push('- id：' + String(note.id ?? ''))
      lines.push('- 类型：' + String(note.kind ?? '') + '｜项目：' + String(note.project ?? ''))
      lines.push('- 标题：' + String(note.title ?? ''))
      if (typeof value?.supersedes === 'string' && value.supersedes !== '') lines.push('- 已替代旧条：' + value.supersedes)
      lines.push('', String(note.content ?? ''))
      return lines.join('\n')
    }
    if (action === 'archive') {
      const note = value?.note ?? {}
      return ['## 小宝本地知识库', '', value?.already === true ? '该条已归档过' : '已归档', '',
        '- id：' + String(note.id ?? '') + '｜标题：' + String(note.title ?? '')].join('\n')
    }
    const lines = ['## 小宝本地知识库', '', String(value?.summary ?? '没有检索结果')]
    const notes = Array.isArray(value?.notes) ? value.notes : []
    for (const note of notes) {
      lines.push('', '### ' + String(note.title ?? '') + '（' + String(note.kind ?? '') + ' · ' + String(note.project ?? '') + '）')
      lines.push('- id：' + String(note.id ?? '') + '｜更新：' + String(note.updatedAt ?? ''))
      if (note.source?.origin === 'report') lines.push('- 来源：时间线报告' + (note.source.sessionId ? '（会话 ' + String(note.source.sessionId).slice(0, 8) + '）' : ''))
      lines.push(String(note.content ?? ''))
    }
    if (notes.length === 0) lines.push('', '没有匹配记录。可以换关键词再召回一次，或确认后显式 remember 写入。')
    return lines.join('\n')
  }

  ctx.effect(() => ctx.tools.register({
    name: 'bao_knowledge',
    description: '小宝的本地跨会话知识库（只存压缩结论，不存聊天全文；落盘在 ~/.dsh/storages/dsh-bao/knowledge.json）。action=remember 写入或更新一条可独立阅读的知识（fact 事实 / decision 决策 / preference 偏好 / progress 进展 / risk 风险 / todo 待办），带 kind、project、title、content，同主题新结论用 supersedes 指向旧条 id（旧条自动归档）；action=recall 按关键词（query）和可选 project、kind 召回，只做本地关键词匹配不是语义检索；action=archive 按 id 归档过时条目；action=consolidate 把历史时间线报告（含 compact 留下的 history 备份）逐份沉淀为独立 progress：每份有结论的报告一条，跳过工具流水、报错、内部旁白，跨报告按结论去重，不覆盖会话最新滚动进展，不触碰显式记忆；compact 默认 true 会沿旧流程清理无结论报告并先备份，重复调用幂等。每份新时间线报告生成后自动把有效结论沉淀进该会话的最新 progress，无需手动重复记；历史结论回填后独立保存在知识库里。用户要你记住结论、或问以前定过什么/踩过什么坑时使用，用户要求把历史报告或旧报告摘要回填知识库时用 consolidate；不要把猜测、一次性寒暄或凭据写入。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['remember', 'recall', 'archive', 'consolidate'], description: 'remember 写入/更新；recall 召回；archive 归档；consolidate 把历史时间线报告（含清理备份）逐份沉淀为独立进展。' },
        compact: { type: 'boolean', description: 'consolidate 可选：默认 true，回填后再清理报告库里的无结论旧报告（清理前自动写备份）；false 只回填知识库不动报告库。' },
        kind: { type: 'string', enum: ['fact', 'decision', 'preference', 'progress', 'risk', 'todo'], description: 'remember 可选：知识类型，默认 fact；recall 可作过滤。' },
        project: { type: 'string', description: '项目名；省略时按当前工作目录自动归属，匹配不到落「全局」。recall 时可选，按项目名或路径子串过滤。' },
        title: { type: 'string', description: 'remember 可选：一句话标题。' },
        content: { type: 'string', description: 'remember 必填：可独立阅读的结论（带原因/边界，别贴聊天原文或凭据），上限 2000 字。' },
        tags: { type: 'array', items: { type: 'string' }, description: 'remember 可选：标签，最多 8 个。' },
        supersedes: { type: 'string', description: 'remember 可选：被替代旧条目的 id（kb-...），旧条会被归档。' },
        query: { type: 'string', description: 'recall 可选：关键词，空格分隔多个词。' },
        id: { type: 'string', description: 'archive 必填：要归档的条目 id。' },
        reason: { type: 'string', description: 'archive 可选：归档原因。' },
        limit: { type: 'number', description: 'recall 可选：最多返回多少条，默认 8，最大 50。' },
      },
      required: ['action'],
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          action: { type: 'string' },
          note: { type: 'object' },
            notes: { type: 'array' },
            backups: { type: 'object' },
          count: { type: 'number' },
          summary: { type: 'string' },
        },
      },
      render: (args, value) => [{ type: 'text', text: renderKnowledge(value) }],
    },
    async execute(args) {
      if (knowledgeBase === null) throw new Error('本地知识库尚未初始化')
      const action = String(args?.action ?? 'recall').trim().toLowerCase()
      if (action === 'consolidate') {
        if (timelineReports === null) throw new Error('时间线报告管理器尚未初始化')
        const snapshot = await timelineReports.historySnapshots()
        const result = knowledgeBase.consolidateReportHistory(snapshot)
        result.backups = snapshot.backups
        await knowledgeBase.flush()
        if (args?.compact !== false) result.compacted = await timelineReports.compactReports()
        return result
      }
      const result = knowledgeBase.action({ ...args, action })
      if (action !== 'recall') await knowledgeBase.flush()
      return result
    },
  }), 'dsh-bao: tool bao_knowledge')

  ctx.effect(() => ctx.tools.register({
    name: 'bao_subtask',
    description: '按任务卡启动并监管「标准模式（可写）」执行子任务。action=start 启动（传卡号 task、可选 cwd / timeoutMinutes / mode=standard）；action=status 或 output 读取运行状态与输出（含 liveProgress 实时进度、scope 范围护栏、briefStatus 简报状态（approved/unapproved/missing/error）、archive 归档条数/最近归档时间）；action=correct 追加纠正评论并实时送达执行中的子任务；action=pause 暂停；action=delete 删除一条非执行中的子任务运行记录（仅删面板记录，不改任务卡或工作目录；执行中先暂停）；action=rerun 携带上一次结果/证据/纠正/审核意见重跑；action=review 发起独立审核会话判定（REVIEW: PASS 才进 done）；action=accept 会通过宿主 userQuestions 确认卡请真实用户选择「确认验收」；模型传任何授权参数都不算，用户未确认绝不会移入 done。执行提示要求分阶段推进、每个阶段收口写「阶段小结」，并鼓励把可并行的独立部分用「同一条助手消息里多个 subagent 调用」拆给真子智能体；但子智能体还活跃时父回合 yield 不算完成，必须等它们全部结算、父回合汇总出新结果后才收口进入审核（等待超时仍按超时处理）。单次超时默认 20 分钟、硬上限 2 小时；超时后默认自动从断点续跑一次（subtaskTimeoutAutoContinue / subtaskTimeoutMaxContinuations 可调，自动续跑最多 2 次），等待期间 pause 或手动 rerun 会取消等待中的自动续跑，次数用完保持 timed_out 等人工处理。子任务启动/重跑/审核会读取最新 dsh-brief:v1 简报；模型评论、标签与卡片状态都不算批准，必须由宿主 userQuestions 确认卡中用户明确选「批准」（或命中已记录的同一简报审批）才注入已确认简报（目标/交付物/验收/writeScopes）；缺少宿主交互上下文时不会启动有简报的任务。没有简报时按卡片原文执行并告警，独立审核通过后范围护栏也会标 scope_unverified 且不自动移入 done；审核 PASS 后还会按已确认 writeScopes 核对执行写入，越界标 review_error 留 in_review。执行中按节流间隔回写「实时进度」评论，结束评论带执行进度；运行记录超过 50 条自动把旧的已结束记录归档到 subtasks-archive.jsonl。子任务结束后自动把结果与证据回写卡片评论。审核闭环铁律：通过只能由独立审核会话判定，或由插件通过宿主 userQuestions 确认卡请真实用户确认验收；执行者与小宝都不能自己开单自己判通过，模型传 authorizedByUser 等任何参数都不算授权。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['start', 'status', 'output', 'correct', 'pause', 'delete', 'rerun', 'review', 'accept'], description: '要执行的动作。' },
        task: { type: 'string', description: '卡号（卡片 id 或 identifier，例如 LOCAL-1 / TB-12），start、status、output、correct、pause、delete、rerun、review、accept 均可按卡号定位最新一次运行。' },
        runId: { type: 'string', description: '可选：子任务运行 id（精确指定某一次尝试，优先于 task）。' },
        cwd: { type: 'string', description: 'start/rerun 可选：工作目录绝对路径；省略时用卡片所属项目的 workspacePath。' },
        timeoutMinutes: { type: 'number', description: 'start/rerun 可选：超时分钟数（默认 20 分钟，硬上限 2 小时）。' },
        timeoutSeconds: { type: 'number', description: '可选：超时秒数（测试或短任务用，优先于 timeoutMinutes）。' },
        mode: { type: 'string', description: 'start/rerun 可选：执行模式，仅支持 standard（标准模式，可写），默认 standard。' },
        prompt: { type: 'string', description: 'start/rerun 可选：本次启动/重跑的补充指令。' },
        text: { type: 'string', description: 'correct 必填：纠正内容；rerun 时等价于 note；pause 时作为暂停原因。' },
        note: { type: 'string', description: 'rerun 可选：本轮纠正/补充说明，会先写入卡片评论并带入重跑提示。' },
        reason: { type: 'string', description: 'pause 可选：暂停原因。' },
        autoReview: { type: 'boolean', description: 'start/rerun 可选：默认 true，子任务完成后自动启动独立审核会话；false 时需手动 action=review。' },
        tail: { type: 'number', description: 'output 可选：返回最近多少条文本/工具调用，默认 8。' },
      },
      required: ['action'],
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          action: { type: 'string' },
          summary: { type: 'string' },
          run: { type: 'object' },
          runs: { type: 'array' },
          output: { type: 'string' },
          liveProgress: { type: 'object' },
          scope: { type: 'object' },
          archive: { type: 'object' },
          briefStatus: { type: 'string' },
          briefWarning: { type: 'string' },
          progressComments: { type: 'number' },
        },
      },
      render: (args, value) => [{ type: 'text', text: renderSubtaskResult(value) }],
    },
    async execute(args, exec) {
      if (subtasks === null) throw new Error('小宝子任务管理器尚未初始化')
      return subtasks.action(args, { exec })
    },
  }), 'dsh-bao: tool bao_subtask')

  ctx.effect(() => ctx.tools.register({
    name: 'bao_report',
    description: '生成或查看「会话时间线进展报告」：把当前（或最近活跃）DSH 会话的进展压缩成持久化摘要（最新进展 / 工具活动与报错 / 下一步）。用户问「刚才做到哪 / 这个会话进展 / 给我一份时间线报告 / 别的会话在做什么」时调用。时间线报告默认开启实时跟进：回合最终答复（不带工具调用的助手正文）或异常结束（报错/中止/截断）后按事件去抖自动生成，中间旁白和工具调用只并入下一份报告、不单独刷屏（默认只出规则摘要，零模型开销），不再定时巡检。action=generate 用最新事件生成一份（sessionId 可指定，省略=最近活跃会话；force=true 忽略“无新进展”重复生成；手动生成默认自动选择规则或模型）；action=list 列出最近报告与活跃会话；action=latest 只看最近一份。模型不可用、超时或输出不合规会自动回落规则摘要。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['generate', 'list', 'latest'], description: '默认 generate；list 查看报告列表；latest 查看最近一份。' },
        sessionId: { type: 'string', description: '可选：目标会话 id（或唯一前缀）；省略时 generate 取最近活跃会话。' },
        force: { type: 'boolean', description: 'generate 可选：true 时即使无新事件也再生成一份。' },
        limit: { type: 'number', description: 'list 可选：返回最近多少份，默认 5，最多 20。' },
      },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          action: { type: 'string' },
          created: { type: 'boolean' },
          unchanged: { type: 'boolean' },
          reason: { type: 'string' },
          report: { type: 'object' },
          reports: { type: 'array' },
          sessions: { type: 'array' },
          text: { type: 'string' },
        },
      },
      render: (args, value) => [{ type: 'text', text: String(value?.text ?? '') }],
    },
    async execute(args) {
      if (timelineReports === null) throw new Error('时间线报告管理器尚未初始化')
      const action = String(args?.action ?? 'generate').trim().toLowerCase()
      if (action === 'list') {
        const overview = timelineReports.overview({ limit: Math.max(1, Math.min(20, Number(args?.limit) || 5)), sessionId: args?.sessionId })
        const lines = ['## 会话时间线报告', '', overview.summary]
        for (const report of overview.reports) {
          lines.push('- ' + (report.generatedAt ?? '') + '｜' + (report.title ?? '') + '｜' + (report.source === 'model' ? '模型' : '规则') + '｜' + (report.summary ?? ''))
        }
        const active = overview.sessions.filter((session) => session.newEvents > 0).slice(0, 5)
        if (active.length > 0) {
          lines.push('', '有新进展的会话：')
          for (const session of active) lines.push('- ' + session.title + '（新事件 ' + session.newEvents + '）')
        }
        return { ok: true, action: 'list', ...overview, text: lines.join('\n') }
      }
      if (action === 'latest') {
        const result = timelineReports.latest({ sessionId: args?.sessionId })
        return { ...result, action: 'latest', text: result.report ? result.report.text : '还没有时间线报告：' + (result.reason ?? '') }
      }
      if (action !== 'generate') throw new Error('未知 action「' + action + '」；支持 generate / list / latest')
      const result = await timelineReports.generate({
        sessionId: args?.sessionId,
        trigger: 'tool',
        force: args?.force === true,
      })
      const text = result.created === true
        ? result.report.text
        : (result.reason ?? '没有新的进展可总结') + (result.report?.text ? '\n\n（以下为上一份报告）\n' + result.report.text : '')
      return { ...result, action: 'generate', text }
    },
  }), 'dsh-bao: tool bao_report')

  // ------------------------------------------------- 小宝模式会话（P6）
  // 面板「小宝模式汇报」一键入口：在本进程里真开一个 GUI 会话（agentPreset = bao），
  // 发一条「给我一份汇报」的初始消息；会话落在侧栏，用户可接着聊。
  // 句柄在回合结束后释放（照 @ttmouse/dsh-taskboard claim-executor 的做法），
  // 会话日志保留，GUI 重新打开时宿主会自己重建 agent。
  // 注意：preset-bao 由本 bundle 的 cordis.patch.yml 声明，只在 DSH 启动时加载；
  // 没重启前 agentPresets.resolve('bao') 会落空 —— 这里报错要说到点子上。
  const reportHandles = new Map()

  function defaultAgentOptions() {
    try {
      const selection = ctx.get('agentDefaultModel')?.currentSelection?.() ?? {}
      if (selection.provider && selection.model) {
        return {
          provider: selection.provider,
          model: selection.model,
          ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
        }
      }
    } catch {
      // 拿不到默认模型就让宿主自己决定，不阻塞开会话。
    }
    return {}
  }

  function releaseReportHandle(sessionId) {
    const handle = reportHandles.get(sessionId)
    if (handle === undefined) return
    reportHandles.delete(sessionId)
    try {
      Promise.resolve(handle.dispose?.()).catch(() => {})
    } catch {
      // dispose 失败不影响会话日志，吞掉。
    }
  }

  function waitReportTurn(sessionId) {
    const deadline = Date.now() + 60 * 60 * 1000
    const timer = setInterval(() => {
      const handle = reportHandles.get(sessionId)
      if (handle === undefined || Date.now() > deadline) {
        clearInterval(timer)
        releaseReportHandle(sessionId)
        return
      }
      let events = []
      try {
        const session = ctx.get('sessions')?.get?.(sessionId)
        if (session !== undefined && session !== null) {
          // 宿主 Session 的日志接口是 snapshotEvents()（同步），不是 `.events` 字段；
          // 兼容仅暴露 events 数组的测试替身/旧宿主。
          if (typeof session.snapshotEvents === 'function') {
            events = session.snapshotEvents() ?? []
          } else if (Array.isArray(session.events)) {
            events = session.events
          }
        }
      } catch {
        events = []
      }
      // 宿主没给 sessions 服务或读不到事件时无从判断回合结束：先留着句柄，等超时释放。
      if (Array.isArray(events) && events.some((event) => event?.type === 'turn/end')) {
        clearInterval(timer)
        releaseReportHandle(sessionId)
      }
    }, 500)
    if (typeof timer.unref === 'function') timer.unref()
  }

  async function openReportSession(body) {
    const agents = ctx.get('agents')
    if (agents === undefined || typeof agents.create !== 'function') {
      throw new Error('宿主未提供 agents 服务，当前环境开不了「小宝」模式会话')
    }
    const presets = ctx.get('agentPresets')
    if (presets === undefined || typeof presets.resolve !== 'function') {
      throw new Error('宿主未提供 agentPresets 服务，当前环境开不了「小宝」模式会话')
    }
    let preset = null
    try {
      preset = await presets.resolve('bao')
    } catch {
      preset = null
    }
    if (preset === null || preset === undefined) {
      throw new Error('「小宝」模式还没注册：请重启 DSH（让本插件的 preset-bao 生效）后再点一次')
    }
    const rawCwd = typeof body?.cwd === 'string' ? body.cwd.trim() : ''
    const cwd = rawCwd !== '' ? rawCwd : homedir()
    const text = typeof body?.prompt === 'string' && body.prompt.trim() !== ''
      ? body.prompt.trim()
      : '给我一份现在的注意力汇报：先用一句话说结论，再列「等你拍板 / 推进中 / 卡住」，每项带卡号和停了多久，最后只给一个建议动作。'
    const sessionId = randomUUID()
    const handle = await agents.create({
      sessionId,
      meta: { cwd, agentPreset: preset.id },
      setup: async (agentCtx) => {
        await presets.mount(agentCtx, preset.id)
      },
      agentOptions: defaultAgentOptions(),
    })
    reportHandles.set(sessionId, handle)
    try {
      handle.agent.followup({
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text }],
        source: { kind: 'user' },
      })
    } catch (error) {
      releaseReportHandle(sessionId)
      throw new Error('会话已建但消息没发出去：' + (error instanceof Error ? error.message : String(error)))
    }
    waitReportTurn(sessionId)
    return { sessionId, cwd, preset: preset.id }
  }

  ctx.effect(() => {
    const disposers = [
      {
        kind: 'exact',
        path: '/api/dsh-bao/health',
        handler: (req, res) => {
          if (!isLoopbackRequest(req)) return writeJson(res, 403, { error: 'forbidden: loopback-only' })
          const storage = storageHealth()
          writeJson(res, 200, {
            ok: true,
            name: 'dsh-bao',
            version: VERSION,
            backend: state.backend,
            board: cfg.apiBase,
            fetchedAt: state.fetchedAt === 0 ? null : new Date(state.fetchedAt).toISOString(),
            error: state.error,
            storageOk: storage.ok,
            storage,
          })
        },
      },
      {
        kind: 'exact',
        path: '/api/dsh-bao/triage',
        handler: async (req, res) => {
          if (!isLoopbackRequest(req)) return writeJson(res, 403, { error: 'forbidden: loopback-only' })
          if (req.method !== 'GET') return writeJson(res, 405, { error: 'method not allowed' })
          const url = new URL(req.url ?? '/', 'http://localhost')
          try {
            // ?force=1 让面板的「重试」真的重探，而不是被 15s 节流挡回去。
            const force = url.searchParams.get('force') === '1'
            const triage = await triageFor(url.searchParams.get('project') ?? undefined, force)
            let subtaskRuns = []
            let subtaskArchive = { count: 0, lastArchivedAt: null }
            try {
              if (subtasks !== null) {
                const status = await subtasks.action({ action: 'status' })
                subtaskRuns = status.runs ?? []
                if (status.archive && typeof status.archive === 'object') subtaskArchive = status.archive
              }
            } catch {
              subtaskRuns = []
            }
            writeJson(res, 200, {
              ok: true,
              backend: state.backend,
              stale: state.stale,
              // ISO 字符串：面板要拿它显示「以下是几点的快照」，数字会解析失败。
              fetchedAt: state.fetchedAt === 0 ? null : new Date(state.fetchedAt).toISOString(),
              error: state.error,
              triage,
              subtasks: subtaskRuns,
              subtaskArchive,
              recovery: failureRecovery?.overview?.({ limit: 8 }) ?? null,
            })
          } catch (error) {
            writeJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
          }
        },
      },
      {
        kind: 'exact',
        path: '/api/dsh-bao/intake',
        handler: async (req, res) => {
          if (!isLoopbackRequest(req)) return writeJson(res, 403, { error: 'forbidden: loopback-only' })
          if (req.method !== 'POST') return writeJson(res, 405, { error: 'method not allowed' })
          try {
            const body = await readJsonBody(req)
            const result = await intake(body, '小宝 · 面板交办')
            writeJson(res, 200, { ok: true, ...result })
          } catch (error) {
            writeJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
          }
        },
      },
      {
        kind: 'exact',
        path: '/api/dsh-bao/selfcheck',
        handler: async (req, res) => {
          if (!isLoopbackRequest(req)) return writeJson(res, 403, { error: 'forbidden: loopback-only' })
          if (req.method !== 'GET') return writeJson(res, 405, { error: 'method not allowed' })
          try {
            writeJson(res, 200, await selfcheck())
          } catch (error) {
            writeJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
          }
        },
      },
      {
        kind: 'exact',
        path: '/api/dsh-bao/storage',
        handler: async (req, res) => {
          if (!isLoopbackRequest(req)) return writeJson(res, 403, { error: 'forbidden: loopback-only' })
          try {
            if (req.method === 'GET') {
              const view = listStorage()
              // 面板只需要状态与数量，不把本机绝对路径和备份文件名发给浏览器。
              const metaOf = (item) => (item === null ? null : { bytes: item.bytes, mtime: item.mtime })
              return writeJson(res, 200, {
                ok: true,
                excluded: view.excluded,
                components: view.components.map((component) => ({
                  name: component.name,
                  file: component.file,
                  label: component.label,
                  main: metaOf(component.main),
                  validJson: component.validJson,
                  backups: component.backups.map(metaOf),
                  corrupt: component.corrupt.map(metaOf),
                  preRestore: component.preRestore.map(metaOf),
                  degraded: component.degraded,
                  locked: component.locked,
                })),
              })
            }
            if (req.method === 'POST') {
              const body = await readJsonBody(req)
              // 面板只开放只读列表与导出；导入/恢复/清理必须停用 DSH 后走脚本，避免热改内存中的旧数据。
              if (body?.action !== 'export') return writeJson(res, 400, { ok: false, error: '面板只支持 action=export；导入/恢复/清理请停用 DSH 后运行 scripts/bao-backup.mjs' })
              const result = exportData()
              return writeJson(res, 200, { ok: true, ...result })
            }
            return writeJson(res, 405, { error: 'method not allowed' })
          } catch (error) {
            writeJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
          }
        },
      },
      {
        kind: 'exact',
        path: '/api/dsh-bao/task',
        handler: async (req, res) => {
          if (!isLoopbackRequest(req)) return writeJson(res, 403, { error: 'forbidden: loopback-only' })
          if (req.method !== 'GET') return writeJson(res, 405, { error: 'method not allowed' })
          const url = new URL(req.url ?? '/', 'http://localhost')
          try {
            writeJson(res, 200, await taskDetail(url.searchParams))
          } catch (error) {
            writeJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
          }
        },
      },
      {
        kind: 'exact',
        path: '/api/dsh-bao/action',
        handler: async (req, res) => {
          if (!isLoopbackRequest(req)) return writeJson(res, 403, { error: 'forbidden: loopback-only' })
          if (req.method !== 'POST') return writeJson(res, 405, { error: 'method not allowed' })
          try {
            const body = await readJsonBody(req)
            const result = await performAction(body)
            // 状态变更后立即重算，面板下一次刷新拿到的就是新分诊。
            if (result.action === 'status' || result.action === 'snooze' || result.action === 'unsnooze') refresh(true).catch(() => {})
            writeJson(res, 200, result)
          } catch (error) {
            writeJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
          }
        },
      },
      {
        kind: 'exact',
        path: '/api/dsh-bao/notify-test',
        handler: async (req, res) => {
          if (!isLoopbackRequest(req)) return writeJson(res, 403, { error: 'forbidden: loopback-only' })
          if (req.method !== 'POST') return writeJson(res, 405, { error: 'method not allowed' })
          try {
            const triage = await refresh()
            const lines = ['小宝 · 测试通知', triage.summary, '', '如果手机能收到这条，说明 IM 摘要链路已通。']
            const result = await sendWebhook(lines.join('\n'))
            writeJson(res, 200, result)
          } catch (error) {
            writeJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
          }
        },
      },
      {
        kind: 'exact',
        path: '/api/dsh-bao/digest',
        handler: async (req, res) => {
          if (!isLoopbackRequest(req)) return writeJson(res, 403, { error: 'forbidden: loopback-only' })
          if (req.method !== 'POST') return writeJson(res, 405, { error: 'method not allowed' })
          try {
            const url = new URL(req.url ?? '/', 'http://localhost')
            const result = await digestNow({ send: url.searchParams.get('send') === '1' })
            writeJson(res, 200, { ok: true, ...result })
          } catch (error) {
            writeJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
          }
        },
      },
      {
        kind: 'exact',
        path: '/api/dsh-bao/report-session',
        handler: async (req, res) => {
          if (!isLoopbackRequest(req)) return writeJson(res, 403, { error: 'forbidden: loopback-only' })
          if (req.method !== 'POST') return writeJson(res, 405, { error: 'method not allowed' })
          try {
            const body = await readJsonBody(req)
            const result = await openReportSession(body)
            writeJson(res, 200, { ok: true, ...result })
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            // 请求体不合法算 400；宿主服务 / 预设不可用算 503（典型：preset-bao 还没随重启生效）。
            writeJson(res, message.startsWith('body') ? 400 : 503, { ok: false, error: message })
          }
        },
      },
      {
        kind: 'exact',
        path: '/api/dsh-bao/subtask',
        handler: async (req, res) => {
          if (!isLoopbackRequest(req)) return writeJson(res, 403, { error: 'forbidden: loopback-only' })
          if (subtasks === null) return writeJson(res, 503, { ok: false, error: '小宝子任务管理器尚未初始化' })
          const url = new URL(req.url ?? '/', 'http://localhost')
          try {
            if (req.method === 'GET') {
              const query = {}
              const task = url.searchParams.get('task')
              const runId = url.searchParams.get('runId')
              if (task !== null && task !== '') query.task = task
              if (runId !== null && runId !== '') query.runId = runId
              const result = await subtasks.action({ action: 'status', ...query })
              return writeJson(res, 200, { ok: true, ...result })
            }
            if (req.method !== 'POST') return writeJson(res, 405, { error: 'method not allowed' })
            const body = await readJsonBody(req)
            const action = String(body?.action ?? '').trim().toLowerCase()
            // 面板只开放「监管」动作；交付验收（accept）必须由宿主 userQuestions 确认卡
            // 请真实用户明确选择，不能由一个 HTTP 请求替用户确认。
            if (action === 'accept') {
              return writeJson(res, 400, { ok: false, error: '面板不提供交付验收授权：accept 只能在会话里由插件发宿主 userQuestions 确认卡，请真实用户选择「确认验收」' })
            }
            const allowedFields = {
              start: ['task', 'prompt', 'timeoutMinutes', 'timeoutSeconds', 'mode', 'autoReview'],
              status: ['task', 'runId'],
              output: ['task', 'runId', 'tail'],
              correct: ['task', 'runId', 'text'],
              pause: ['task', 'runId', 'reason', 'text'],
              delete: ['task', 'runId'],
              rerun: ['task', 'runId', 'note', 'text', 'prompt', 'timeoutMinutes', 'timeoutSeconds', 'autoReview'],
              review: ['task', 'runId', 'reviewTimeoutSeconds'],
            }
            if (!Array.isArray(allowedFields[action])) {
              return writeJson(res, 400, { ok: false, error: '未知或不允许的 action「' + action + '」；面板支持：start / status / output / correct / pause / delete / rerun / review' })
            }
            // 只透传白名单字段：面板不开放自定义 cwd（用项目 workspacePath），也不接受任何授权声明。
            const args = { action }
            for (const field of allowedFields[action]) {
              if (body[field] !== undefined) args[field] = body[field]
            }
            const result = await subtasks.action(args)
            return writeJson(res, 200, { ok: true, ...result })
          } catch (error) {
            writeJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
          }
        },
      },
      {
        kind: 'exact',
        path: '/api/dsh-bao/timeline-reports',
        handler: async (req, res) => {
          if (!isLoopbackRequest(req)) return writeJson(res, 403, { error: 'forbidden: loopback-only' })
          if (timelineReports === null) return writeJson(res, 503, { ok: false, error: '时间线报告管理器尚未初始化' })
          const url = new URL(req.url ?? '/', 'http://localhost')
          try {
            if (req.method === 'GET') {
              const limit = Math.max(1, Math.min(50, Number(url.searchParams.get('limit')) || 5))
              const sessionId = url.searchParams.get('sessionId') ?? ''
              return writeJson(res, 200, timelineReports.overview(sessionId.trim() === '' ? { limit } : { limit, sessionId: sessionId.trim() }))
            }
            if (req.method !== 'POST') return writeJson(res, 405, { error: 'method not allowed' })
            const body = await readJsonBody(req)
            const action = String(body?.action ?? 'generate').trim().toLowerCase()
            if (action === 'realtime') {
              if (typeof body?.enabled !== 'boolean') return writeJson(res, 400, { ok: false, error: 'realtime 需要布尔值 enabled' })
              return writeJson(res, 200, { ok: true, action: 'realtime', realtime: timelineReports.setRealtimeEnabled(body.enabled) })
            }
            if (action === 'latest') {
              return writeJson(res, 200, { ...timelineReports.latest({ sessionId: typeof body?.sessionId === 'string' ? body.sessionId : '' }), action: 'latest' })
            }
            if (action !== 'generate') return writeJson(res, 400, { ok: false, error: '未知 action「' + action + '」；支持 generate / latest / realtime' })
            const result = await timelineReports.generate({
              sessionId: typeof body?.sessionId === 'string' ? body.sessionId : undefined,
              force: body?.force === true,
              trigger: 'manual',
            })
            return writeJson(res, 200, { ...result, action: 'generate' })
          } catch (error) {
            return writeJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
          }
        },
      },
      {
        kind: 'exact',
        path: '/api/dsh-bao/knowledge',
        handler: async (req, res) => {
          if (!isLoopbackRequest(req)) return writeJson(res, 403, { error: 'forbidden: loopback-only' })
          if (knowledgeBase === null) return writeJson(res, 503, { ok: false, error: '本地知识库尚未初始化' })
          const url = new URL(req.url ?? '/', 'http://localhost')
          try {
            if (req.method === 'GET') {
              const query = { action: 'recall' }
              for (const field of ['query', 'project', 'kind', 'limit']) {
                const value = url.searchParams.get(field)
                if (value !== null && value !== '') query[field] = value
              }
              return writeJson(res, 200, knowledgeBase.action(query))
            }
            if (req.method !== 'POST') return writeJson(res, 405, { error: 'method not allowed' })
            const body = await readJsonBody(req)
            const action = String(body?.action ?? 'recall').trim().toLowerCase()
            // 只透传白名单字段：面板不能伪造来源、sourceKey 或自动沉淀来源。
            const allowedFields = {
              remember: ['title', 'content', 'kind', 'project', 'tags', 'supersedes'],
              recall: ['query', 'project', 'kind', 'limit'],
              archive: ['id', 'reason'],
              consolidate: ['compact'],
            }
            if (!Array.isArray(allowedFields[action])) {
              return writeJson(res, 400, { ok: false, error: '未知 action「' + action + '」；面板支持 remember / recall / archive / consolidate' })
            }
            if (action === 'consolidate') {
              if (timelineReports === null) return writeJson(res, 503, { ok: false, error: '时间线报告管理器尚未初始化' })
              const snapshot = await timelineReports.historySnapshots()
              const result = knowledgeBase.consolidateReportHistory(snapshot)
              result.backups = snapshot.backups
              await knowledgeBase.flush()
              if (body.compact !== false) result.compacted = await timelineReports.compactReports()
              return writeJson(res, 200, result)
            }
            const payload = { action }
            for (const field of allowedFields[action]) {
              if (body[field] !== undefined) payload[field] = body[field]
            }
            const result = knowledgeBase.action(payload)
            if (action !== 'recall') await knowledgeBase.flush()
            return writeJson(res, 200, result)
          } catch (error) {
            return writeJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
          }
        },
      },
      {
        kind: 'exact',
        path: '/api/dsh-bao/recovery',
        handler: async (req, res) => {
          if (!isLoopbackRequest(req)) return writeJson(res, 403, { error: 'forbidden: loopback-only' })
          if (failureRecovery === null) return writeJson(res, 503, { ok: false, error: '失败自动续跑管理器尚未初始化' })
          try {
            if (req.method === 'GET') {
              const url = new URL(req.url ?? '/', 'http://localhost')
              const limit = url.searchParams.get('limit') ?? undefined
              return writeJson(res, 200, { ok: true, recovery: failureRecovery.overview({ limit }) })
            }
            if (req.method !== 'POST') return writeJson(res, 405, { error: 'method not allowed' })
            const body = await readJsonBody(req)
            const action = String(body?.action ?? '').trim().toLowerCase()
            if (action !== 'cancel') return writeJson(res, 400, { ok: false, error: '只支持 action=cancel（取消等待中的续跑）' })
            const sessionId = String(body?.sessionId ?? '').trim()
            if (sessionId === '') return writeJson(res, 400, { ok: false, error: '缺少 sessionId' })
            const result = failureRecovery.cancel(sessionId, '面板手动取消')
            await failureRecovery.flush()
            return writeJson(res, 200, { ok: true, result, recovery: failureRecovery.overview({ limit: 8 }) })
          } catch (error) {
            return writeJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
          }
        },
      },
    ].map((route) => ctx.webServer.register(route))
    return () => {
      for (const dispose of disposers) dispose()
      return shutdown()
    }
  }, 'dsh-bao: routes')

  ctx.effect(() => {
    const minutes = Math.max(1, Number(cfg.pollMinutes) || DEFAULTS.pollMinutes)
    const timer = setInterval(() => {
      refresh().catch(() => {})
    }, minutes * 60 * 1000)
    refresh().catch(() => {})
    return () => { clearInterval(timer); return shutdown() }
  }, 'dsh-bao: poll')

  // 每日简报：每分钟看一眼本地时钟，到点且今天没推过才推；休眠错过则在开机后补推一次。
  ctx.effect(() => {
    if (cfg.digestEnabled === false) return () => shutdown()
    const timer = setInterval(() => {
      const now = Date.now()
      if (!digestDue(now, cfg.digestTime, state.lastDigestDate)) return
      state.lastDigestDate = dateKey(new Date(now))
      trackWrite(saveDigestDate())
      digestNow({ send: true }).catch(() => {})
    }, 60 * 1000)
    return () => { clearInterval(timer); return shutdown() }
  }, 'dsh-bao: digest')

  ctx.effect(() => {
    const botId = String(cfg.wecomBotId ?? '').trim()
    const secret = String(cfg.wecomBotSecret ?? '').trim()
    const activation = resolveWecomActivation({ botId, secret, allowUsers: cfg.wecomAllowUsers })
    if (!activation.start) {
      wecomState.status = activation.status
      return () => shutdown()
    }
    const allow = activation.allowlist
    const logPath = join(STORAGE_DIR, 'wecom.log')
    const logLine = (message) => {
      void appendFile(logPath, new Date().toISOString() + ' ' + message + '\n').catch(() => {})
    }
    void mkdir(STORAGE_DIR, { recursive: true }).catch(() => {})
    const bridge = createWecomBridge({
      botId,
      secret,
      url: String(cfg.wecomUrl ?? '').trim() === '' ? undefined : String(cfg.wecomUrl).trim(),
      onLog: logLine,
      onText: async ({ text, userId, messageId }) => {
        if (!isWecomUserAllowed(userId, allow)) {
          logLine(formatWecomAuditLine({ userId, text, messageId, result: 'denied' }))
          return '这个企微账号不在小宝的白名单里。'
        }
        let result = 'ok'
        try {
          return await runWecomCommand(text)
        } catch (error) {
          result = 'error'
          throw error
        } finally {
          // 只记审计字段：不落消息正文、不落原始消息 ID、不落回复正文。
          logLine(formatWecomAuditLine({ userId, text, messageId, result }))
        }
      },
      onStatus: (status) => {
        wecomState.status = status
        logLine('status ' + status)
      },
    })
    bridge.start()
    return () => { bridge.stop(); return shutdown() }
  }, 'dsh-bao: wecom')
}
