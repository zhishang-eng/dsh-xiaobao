/**
 * 宝 · 项目注意力助理（host 半）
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
import { homedir } from 'node:os'
import { join } from 'node:path'

import { resolveBackend } from './backend.mjs'
import { HELP_TEXT, parseCommand } from './command.mjs'
import { deepenRequest } from './deepen.mjs'
import { scanWorkspace } from './scan.mjs'
import { buildTriage, findProject, renderTriage, resolveProject } from './triage.mjs'
import { createWecomBridge } from './wecom.mjs'

export const name = 'bao'
export const inject = ['tools', 'systemPrompt', 'webServer']

const DEFAULTS = {
  backend: 'auto',
  apiBase: 'http://127.0.0.1:47825',
  pollMinutes: 5,
  staleHours: 24,
  wipLimit: 2,
  focusLimit: 3,
  imWebhook: '',
  wecomBotId: '',
  wecomBotSecret: '',
  wecomAllowUsers: '',
  wecomUrl: '',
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
  '## 宝 · 注意力助理（本机）',
  '- 用户说「把这个做了 / 帮我安排 / 记一下」→ 先确认项目与验收标准（最多问一个问题），然后调用 bao_intake 建卡；不要在聊天里写长计划代替建卡。',
  '- 用户问「现在怎么样 / 先做哪个 / 有什么在等我」→ 调用 bao_triage，按「等你拍板 / 该做 / 在推进 / 风险」四段汇报，最后只给一个建议动作。',
  '- 用户问「宝还准不准 / 自查一下」→ 调用 bao_selfcheck，把失败项与建议原样报出，不要只报「正常」。',
  '- 汇报任务用「卡号 + 一句话标题 + 卡了多久」，不要粘贴整张卡；一次只抛一个需要用户决定的问题。',
  '- bao_intake 会同步产出六段深化稿（目标/现状/改动范围/涉及文件/验收/验证/风险）并写入卡内评论；回报时给卡号 + 一句目标 + 待确认问题，不要粘贴整份稿。',
  '- C 类（迁移/生产/权限/数据/支付等高风险）仍会进入看板的需求翻译 gate；A 类已由宝本地深化，不要再让用户等「翻译中」。',
  '- 同一件事不要重复建卡；卡已存在时说明卡号并停在原地。',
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
  const keepTask = (item) => item.projectName === project.name
  return {
    ...triage,
    summary: '项目：' + project.name + ' · ' + triage.summary,
    focus: triage.focus.filter(keepTask),
    attention: triage.attention.filter(keepTask),
    byProject: triage.byProject.filter((entry) => entry.id === project.id),
    risks: triage.risks.filter((risk) => risk.projectId === project.id || risk.projectName === project.name),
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
  }

  // ---------------------------------------------------------- IM 摘要（P4）
  const notifiedFile = join(STORAGE_DIR, 'notified.json')

  async function loadNotified() {
    if (state.notifiedLoaded) return state.notified
    state.notifiedLoaded = true
    try {
      const { readFile } = await import('node:fs/promises')
      const text = await readFile(notifiedFile, 'utf8')
      const parsed = JSON.parse(text)
      state.notified = Array.isArray(parsed) ? parsed.map(String) : []
    } catch {
      state.notified = []
    }
    return state.notified
  }

  async function saveNotified() {
    try {
      await mkdir(STORAGE_DIR, { recursive: true })
      state.notified = state.notified.slice(-300)
      const tmp = notifiedFile + '.tmp-' + process.pid
      await writeFile(tmp, JSON.stringify(state.notified), 'utf8')
      await rename(tmp, notifiedFile)
    } catch {
      // 通知去重是尽力而为，失败不影响分诊。
    }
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

  async function notifyIm(triage) {
    if (webhookUrl() === '') return { sent: false, reason: '未配置 imWebhook' }
    const keys = alertKeys(triage)
    const notified = await loadNotified()
    const fresh = keys.filter((key) => !notified.includes(key))
    if (!state.seeded) {
      state.seeded = true
      state.notified = Array.from(new Set([...notified, ...keys]))
      saveNotified().catch(() => {})
      return { sent: false, reason: '首次启动只播种，不推送' }
    }
    if (fresh.length === 0) return { sent: false, reason: '没有新增信号' }
    const focus = triage.focus.slice(0, 3)
    const lines = ['宝 · 注意力', triage.summary, '']
    for (const item of focus) lines.push('• [' + item.projectName + '] ' + item.title + '（' + item.identifier + ' · ' + item.reason + '）')
    lines.push('', '回复这个机器人不会操作看板；需要处理请打开 DSH 的「宝」面板。')
    const result = await sendWebhook(lines.join('\n'))
    if (result.sent) {
      state.notified = Array.from(new Set([...notified, ...fresh]))
      saveNotified().catch(() => {})
    }
    return result
  }

  async function persist(triage) {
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
          activity,
        })
        state.snapshot = triage
        state.fetchedAt = Date.now()
        state.error = null
        persist(triage).catch(() => {})
        if (!state.stale) notifyIm(triage).catch(() => {})
        return triage
      } catch (error) {
        state.error = error instanceof Error ? error.message : String(error)
        if (state.snapshot !== null) return state.snapshot
        const empty = buildTriage({ projects: [], tasks: [] }, {
          wipLimit: cfg.wipLimit,
          staleHours: cfg.staleHours,
          focusLimit: cfg.focusLimit,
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
    const narrowed = narrowTriage(triage, projectHint)
    return { ...narrowed, backend: state.backend }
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
    // 同步深化：本地扫描 + 确定性六段稿，落成评论，不等翻译官轮询。
    let brief = null
    try {
      const scan = await scanWorkspace(resolved.project.workspacePath)
      brief = deepenRequest({ request, acceptance: args?.acceptance, project: resolved.project, scan })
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
  const VERSION = '0.5.3'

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
    const wecomConfigured = String(cfg.wecomBotId ?? '').trim() !== '' && String(cfg.wecomBotSecret ?? '').trim() !== ''
    const wecomOnline = ['online', 'connecting', 'reconnecting'].includes(wecomState.status)
    push({
      id: 'wecom',
      ok: true,
      warn: !wecomConfigured || !wecomOnline,
      detail: wecomConfigured
        ? (wecomOnline ? '企微长连接：' + wecomState.status : '企微长连接未建立，当前：' + wecomState.status)
        : '未配置企微 BotID/Secret，企微指令不可用',
    })
    push({
      id: 'focus',
      ok: true,
      warn: (triage.attention ?? []).length > 0 && (triage.focus ?? []).length === 0,
      detail: '焦点 ' + (triage.focus ?? []).length + ' 条 / 全部信号 ' + (triage.attention ?? []).length + ' 条',
    })

    const ok = checks.filter((check) => check.warn !== true).every((check) => check.ok)
    return {
      ok,
      version: VERSION,
      generatedAt: new Date().toISOString(),
      summary: triage.summary,
      checks,
    }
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
    description: '查看「宝」的全局注意力分诊：谁在等你拍板、什么在推进、哪些任务卡住或空转、下一步建议先做哪个。用户问「现在怎么样 / 先做哪个 / 有什么在等我 / 有没有卡住的」时调用。',
    parameters: {
      type: 'object',
      properties: {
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
        },
      },
      render: (args, value) => [{
        type: 'text',
        text: (value?.backend ? '数据源：' + (value.backend === 'local' ? '本地清单' : '任务看板') + '\n' : '') + renderTriage(value),
      }],
    },
    async execute(args) {
      return triageFor(args?.project)
    },
  }), 'dsh-bao: tool bao_triage')

  ctx.effect(() => ctx.tools.register({
    name: 'bao_intake',
    description: '把用户一句话交办落成任务卡：自动选项目、保留用户原话、去重，并在建卡后立刻本地深化成六段任务稿（目标/现状/改动范围/涉及文件/验收标准/验证命令/风险边界）写回评论——不轮询、不等待。C 类高风险仍交给看板需求翻译官复核。用户说「把这个做了 / 帮我安排 / 记一下要做 X」时调用。',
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
            '\n\n**已同步深化**（' + (value.brief?.lane === 'C' ? 'C 类：高风险，需求翻译官会复核' : 'A 类：本地即时深化') + '）：\n' +
            '目标：' + (value.brief?.goal ?? '') +
            (Array.isArray(value.brief?.questions) && value.brief.questions.length > 0 ? '\n待确认：' + value.brief.questions.join('；') : '') +
            '\n完整六段稿已写入卡内评论，面板可直接查看。'
          : '未重复建卡：' + value.task.identifier + '（' + value.task.projectName + '）｜' + value.task.title,
      }],
    },
    async execute(args) {
      return intake(args, '宝 · 会话交办')
    },
  }), 'dsh-bao: tool bao_intake')

  ctx.effect(() => ctx.tools.register({
    name: 'bao_selfcheck',
    description: '自审查「宝」的分诊是否可信：看板连通、快照新鲜度、计数一致性、blocked 是否都有解释、IM 通知配置、焦点完整性。用户问「宝还准不准 / 自查一下」或准备依据分诊做决定前调用。',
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
        const lines = ['## 宝 · 自审查（v' + value.version + ' · ' + (value.ok ? '通过' : '有问题') + '）', '', value.summary, '']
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

  ctx.effect(() => {
    const disposers = [
      {
        kind: 'exact',
        path: '/api/dsh-bao/health',
        handler: (req, res) => {
          if (!isLoopbackRequest(req)) return writeJson(res, 403, { error: 'forbidden: loopback-only' })
          writeJson(res, 200, {
            ok: true,
            name: 'dsh-bao',
            backend: state.backend,
            board: cfg.apiBase,
            fetchedAt: state.fetchedAt === 0 ? null : new Date(state.fetchedAt).toISOString(),
            error: state.error,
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
            writeJson(res, 200, {
              ok: true,
              backend: state.backend,
              stale: state.stale,
              // ISO 字符串：面板要拿它显示「以下是几点的快照」，数字会解析失败。
              fetchedAt: state.fetchedAt === 0 ? null : new Date(state.fetchedAt).toISOString(),
              error: state.error,
              triage,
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
            const result = await intake(body, '宝 · 面板交办')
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
            if (result.action === 'status') refresh(true).catch(() => {})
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
            const lines = ['宝 · 测试通知', triage.summary, '', '如果手机能收到这条，说明 IM 摘要链路已通。']
            const result = await sendWebhook(lines.join('\n'))
            writeJson(res, 200, result)
          } catch (error) {
            writeJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
          }
        },
      },
    ].map((route) => ctx.webServer.register(route))
    return () => {
      for (const dispose of disposers) dispose()
    }
  }, 'dsh-bao: routes')

  ctx.effect(() => {
    const minutes = Math.max(1, Number(cfg.pollMinutes) || DEFAULTS.pollMinutes)
    const timer = setInterval(() => {
      refresh().catch(() => {})
    }, minutes * 60 * 1000)
    refresh().catch(() => {})
    return () => clearInterval(timer)
  }, 'dsh-bao: poll')

  ctx.effect(() => {
    const botId = String(cfg.wecomBotId ?? '').trim()
    const secret = String(cfg.wecomBotSecret ?? '').trim()
    if (botId === '' || secret === '') {
      wecomState.status = 'missing-credentials'
      return () => {}
    }
    const logPath = join(STORAGE_DIR, 'wecom.log')
    const logLine = (message) => {
      void appendFile(logPath, new Date().toISOString() + ' ' + message + '\n').catch(() => {})
    }
    void mkdir(STORAGE_DIR, { recursive: true }).catch(() => {})
    const allow = String(cfg.wecomAllowUsers ?? '')
      .split(/[,，\s]+/)
      .map((item) => item.trim())
      .filter((item) => item !== '')
    const bridge = createWecomBridge({
      botId,
      secret,
      url: String(cfg.wecomUrl ?? '').trim() === '' ? undefined : String(cfg.wecomUrl).trim(),
      onLog: logLine,
      onText: async ({ text, userId }) => {
        logLine('in ' + userId + ' ' + String(text).slice(0, 160))
        if (allow.length > 0 && !allow.includes(userId)) return '这个企微账号不在宝的白名单里。'
        return runWecomCommand(text)
      },
      onStatus: (status) => {
        wecomState.status = status
        logLine('status ' + status)
      },
    })
    bridge.start()
    return () => bridge.stop()
  }, 'dsh-bao: wecom')
}
