/**
 * 小宝 · 按卡启动标准模式子任务并监管
 *
 * 一个工具面（bao_subtask）背后是这一套状态机：
 *   start   → 按卡创建 standard 预设有会话（可写），下发任务内容，监听 turn/end
 *   status  → 读取运行状态 / 截止时间 / 审核状态 / 卡片状态
 *   output  → 读取实时输出（最新汇报 + 最近工具活动 + 自动提取的证据）
 *   correct → 追加纠正评论到卡；执行中通过 agent.steer 实时送达，否则留到 rerun
 *   pause   → cancel 执行/审核会话并回写评论
 *   rerun   → 携带上一次输出、证据、纠正与审核意见，新开会话重跑
 *   review  → 由独立审核会话（默认只读 bao 预设）检查实际产物并给出 REVIEW: PASS/CHANGES
 *   accept  → 通过宿主 userQuestions 确认卡请真实用户确认交付验收；模型传参不能自证授权
 *
 * 审核闭环的硬约束：
 *   - 通过（卡片移入 done）只有两条路：独立审核会话判定 PASS，或用户在宿主确认卡中确认的 accept。
 *   - 执行会话自己的输出绝不当作审核结论；审核会话 id 与执行会话 id 必须不同。
 */

import { randomUUID } from 'node:crypto'
import { realpathSync, statSync } from 'node:fs'
import { isAbsolute, relative as relativePath, resolve as resolvePath, sep } from 'node:path'

import { resolveBackend } from './backend.mjs'
import { archiveFilePath, archiveRuns, archiveStats } from './subtask-archive.mjs'
import { createBriefApprovalLedger } from './brief-approvals.mjs'
import { findBoardBriefApproval, findLatestBrief, renderBriefApprovalDetail, WARN_UNAPPROVED_BRIEF } from './subtask-brief.mjs'
import {
  ACCEPTABLE_STATUSES,
  ACTIVE_STATUSES,
  DEFAULT_REVIEW_TIMEOUT_MINUTES,
  DEFAULT_TIMEOUT_MINUTES,
  MARKER,
  MAX_AUTO_CONTINUATIONS,
  MAX_REVIEW_TIMEOUT_MS,
  MAX_TIMEOUT_MS,
  RERUNNABLE_STATUSES,
  STANDARD_MODE,
  WAITING_REVIEW_STATUSES,
  buildReviewerPrompt,
  buildWorkerPrompt,
  collectCallEvidence,
  dedupe,
  describeTurnEnd,
  digestTranscript,
  deriveLiveProgress,
  errMsg,
  extractEvidenceLines,
  extractMessageText,
  formatDuration,
  iso,
  mergeDigest,
  normalizeMode,
  parseMaybeJson,
  parseReviewVerdict,
  phaseOf,
  progressMilestoneKey,
  progressSignature,
  renderAcceptComment,
  renderCorrectionComment,
  renderPauseComment,
  renderProgressComment,
  renderResultComment,
  renderReviewComment,
  renderReviewErrorComment,
  renderScopeGuardComment,
  renderSubtaskResult,
  renderTimeoutComment,
  resolveTimeoutMs,
  runningWorkerLabelsOf,
  summarizeArgs,
  truncate,
} from './subtask-render.mjs'
import { verifyWriteScopes } from './subtask-scope.mjs'
import { analyzeSubagents } from './subtask-parallel.mjs'
import { createRunPersistence, createRunStore, loadPersistedRuns } from './subtask-store.mjs'

export * from './subtask-render.mjs'
export const MAX_PERSISTED_RUNS = 50
export const DEFAULT_PROGRESS_INTERVAL_MS = 20000

/**
 * @param {object} options
 * @param {object} options.ctx       Cordis context（用于读取 agents / agentPresets / sessions 服务）
 * @param {object} options.cfg       dsh-bao 配置（apiBase / backend / wipLimit 等）
 * @param {() => object} [options.getAgentOptions] 默认模型选择（与小宝汇报会话共用）
 * @param {(change: object) => void} [options.onChange] 运行状态变化回调（starting 之后的每次跳变；用于 IM 通知）
 * @param {string} [options.storageFile] 运行记录落盘路径（JSON）；设置后重启/重载可恢复「中断」的运行
 * @param {string} [options.approvalsFile] 任务简报审批账本路径（JSON）；仅由宿主 userQuestions 确认写入
 */
export function createSubtaskManager({ ctx, cfg, getAgentOptions, onChange, storageFile, approvalsFile = null }) {
  const runs = new Map()
  const runsByTask = new Map()
  /** 超时后等待自动续跑的定时器：上一轮 runId → { timer, dueAt, inFlight }（到期时间随运行记录落盘，插件重载后恢复） */
  const continuationTimers = new Map()
  let disposed = false
  let polling = false
  const emitted = new Map()
  const pollMs = Math.max(10, Number(cfg?.subtaskPollMs) || 1000)
  const progressIntervalMs = (() => {
    const configured = cfg?.subtaskProgressMs
    if (configured !== undefined && configured !== null && String(configured).trim() !== '') {
      const value = Number(configured)
      if (Number.isFinite(value) && value >= 0) return value
    }
    const rawEnv = process.env.DSH_BAO_SUBTASK_PROGRESS_MS
    if (rawEnv !== undefined && String(rawEnv).trim() !== '') {
      const value = Number(rawEnv)
      if (Number.isFinite(value) && value >= 0) return value
    }
    return DEFAULT_PROGRESS_INTERVAL_MS
  })()
  const archiveFile = archiveFilePath(storageFile)
  const briefLedger = createBriefApprovalLedger({ file: approvalsFile })
  const defaultReviewTimeoutMs = (() => {
    const configuredMs = Number(cfg?.subtaskReviewTimeoutMs)
    if (Number.isFinite(configuredMs) && configuredMs > 0) return Math.min(configuredMs, MAX_REVIEW_TIMEOUT_MS)
    const minutes = Number(cfg?.subtaskReviewTimeoutMinutes)
    if (Number.isFinite(minutes) && minutes > 0) return Math.min(minutes * 60 * 1000, MAX_REVIEW_TIMEOUT_MS)
    return DEFAULT_REVIEW_TIMEOUT_MINUTES * 60 * 1000
  })()

  function timeoutContinueSettings() {
    const enabled = cfg?.subtaskTimeoutAutoContinue !== false
    const rawMax = Number(cfg?.subtaskTimeoutMaxContinuations)
    const max = Number.isFinite(rawMax) && rawMax >= 0 ? Math.min(MAX_AUTO_CONTINUATIONS, Math.floor(rawMax)) : 1
    const rawDelay = Number(cfg?.subtaskTimeoutContinueDelayMs)
    const delayMs = Number.isFinite(rawDelay) && rawDelay >= 0 ? Math.min(rawDelay, 10 * 60 * 1000) : 1500
    return { enabled, max, delayMs }
  }

  // 单次超时预算：显式参数 > 插件配置 subtaskTimeoutMinutes > 默认 20 分钟；任何路径都不超过 2 小时硬上限。
  function defaultWorkerTimeoutMs() {
    const minutes = Number(cfg?.subtaskTimeoutMinutes)
    if (Number.isFinite(minutes) && minutes > 0) return Math.min(Math.round(minutes * 60 * 1000), MAX_TIMEOUT_MS)
    return DEFAULT_TIMEOUT_MINUTES * 60 * 1000
  }

  function storedContinuationDueAt(run) {
    if (run?.autoContinuationDueAt === null || run?.autoContinuationDueAt === undefined) return null
    const dueAt = Number(run.autoContinuationDueAt)
    return Number.isFinite(dueAt) ? dueAt : null
  }

  function pendingContinuationDueAt(run) {
    if (run?.autoContinuationCanceled === true || run?.supersededBy) return null
    return storedContinuationDueAt(run)
  }

  function clearContinuationTimer(run, markCanceled = false) {
    if (run === null || run === undefined) return false
    const entry = continuationTimers.get(run.runId)
    const hadPending = entry !== undefined || storedContinuationDueAt(run) !== null
    if (entry !== undefined) {
      if (entry.timer !== null && entry.timer !== undefined) clearTimeout(entry.timer)
      continuationTimers.delete(run.runId)
    }
    if (markCanceled) {
      run.autoContinuationCanceled = true
      run.autoContinuationDueAt = null
      if (typeof run.error === 'string' && run.error !== '') {
        run.error = run.error.replace('等待自动续跑', '自动续跑已取消')
      }
    }
    return hadPending
  }

  function scheduleAutoContinuation(previous, delayMs, options = {}) {
    if (disposed || previous.status !== 'timed_out') return false
    clearContinuationTimer(previous)
    previous.autoContinuationCanceled = false
    const requestedDueAt = Number(options?.dueAt)
    const dueAt = Number.isFinite(requestedDueAt) ? requestedDueAt : Date.now() + Math.max(0, Number(delayMs) || 0)
    const waitMs = Math.max(0, dueAt - Date.now())
    const entry = { dueAt, timer: null, inFlight: false }
    entry.timer = setTimeout(() => {
      if (continuationTimers.get(previous.runId) !== entry) return
      entry.timer = null
      entry.inFlight = true
      continueAfterTimeout(previous).catch(() => {})
    }, waitMs)
    if (typeof entry.timer.unref === 'function') entry.timer.unref()
    continuationTimers.set(previous.runId, entry)
    previous.autoContinuationDueAt = dueAt
    persistence.schedulePersist()
    return true
  }

  async function continueAfterTimeout(previous) {
    const dropInFlightEntry = () => {
      const entry = continuationTimers.get(previous.runId)
      if (entry !== undefined && entry.inFlight === true) continuationTimers.delete(previous.runId)
    }
    if (disposed || previous.autoContinuationCanceled === true || previous.status !== 'timed_out' || previous.supersededBy) {
      dropInFlightEntry()
      return
    }
    const lineage = runsByTask.get(previous.taskId)
    const latestId = Array.isArray(lineage) ? lineage[lineage.length - 1] : undefined
    if (latestId !== previous.runId) {
      dropInFlightEntry()
      return
    }
    try {
      // 先把「已消费」落盘，避免重载后同一份 pending 再起一个重复会话。
      previous.autoContinuationDueAt = null
      persistence.schedulePersist()
      await persistence.flush()
      if (disposed || previous.autoContinuationCanceled === true || previous.status !== 'timed_out' || previous.supersededBy) return
      const continued = await rerunRun(previous, { action: 'rerun' }, { autoContinuation: true })
      if (typeof previous.error === 'string' && previous.error !== '') {
        previous.error = previous.error.replace('等待自动续跑', '已自动续跑 ' + continued.run.runId)
      }
    } catch (error) {
      if (disposed || previous.autoContinuationCanceled === true) return
      const reason = errMsg(error)
      previous.warnings.push('超时自动续跑启动失败：' + reason)
      if (typeof previous.error === 'string' && previous.error !== '') {
        previous.error = previous.error.replace('等待自动续跑', '自动续跑未启动')
      }
      await cardComment(previous, '## 小宝 · 超时自动续跑未启动\n\n- 卡片：' + (previous.taskIdentifier ?? previous.taskId) + ' · 运行：' + previous.runId + '\n- 原因：' + reason + '\n\n> 已保持 timed_out，可修正后人工 correct / rerun。')
    } finally {
      const entry = continuationTimers.get(previous.runId)
      if (entry !== undefined && entry.inFlight === true) continuationTimers.delete(previous.runId)
      if (!disposed) {
        persistence.schedulePersist()
        emitTransitions()
      }
    }
  }

  // 先同步读回上次落盘的运行记录（含中断恢复），再开始产生新状态变化；运行中记录不重发通知。
  const runStore = createRunStore(storageFile)
  loadPersistedRuns(storageFile, { runs, runsByTask, emitted, defaultReviewTimeoutMs, store: runStore })
  const persistence = createRunPersistence(storageFile, runs, runStore)

  /**
   * 插件重载 / DSH 重启后，恢复「已超时且仍在等待自动续跑」的运行。
   * 计时器本身只在内存，但到期时间随运行记录落盘；这里按原到期时间重新挂上（已过期则立即触发）。
   */
  function resumePersistedAutoContinuations() {
    const settings = timeoutContinueSettings()
    let changed = false
    for (const run of runs.values()) {
      if (run.status !== 'timed_out') continue
      const dueAt = storedContinuationDueAt(run)
      if (dueAt === null) continue
      if (run.autoContinuationCanceled === true || run.supersededBy) {
        run.autoContinuationDueAt = null
        changed = true
        continue
      }
      const used = Number(run.timeoutContinuations) || 0
      if (!settings.enabled || used >= settings.max) {
        run.autoContinuationDueAt = null
        if (typeof run.error === 'string' && run.error !== '') {
          run.error = run.error.replace('等待自动续跑', settings.enabled ? '已达自动续跑上限' : '自动续跑已关闭')
        }
        changed = true
        continue
      }
      scheduleAutoContinuation(run, Math.max(0, dueAt - Date.now()), { dueAt })
    }
    if (changed) {
      persistence.schedulePersist()
      emitTransitions()
    }
  }
  try {
    resumePersistedAutoContinuations()
  } catch {
    // 启动阶段恢复计时器的落盘失败不阻断插件加载；错误已记入 persistence.persistenceStatus() 并由健康检查展示。
  }

  function archiveOverview() {
    if (archiveFile === '') return { count: 0, lastArchivedAt: null }
    try {
      return archiveStats(archiveFile)
    } catch {
      return { count: 0, lastArchivedAt: null }
    }
  }

  function pushWarningOnce(run, text) {
    if (typeof text !== 'string' || text.trim() === '') return
    if (!Array.isArray(run.warnings)) run.warnings = []
    if (run.warnings.includes(text)) return
    run.warnings.push(text)
  }

  /**
   * 运行记录超过 MAX_PERSISTED_RUNS 时，把最旧的非活跃记录归档成 JSONL 并从内存 Map 移除。
   * 活跃状态（starting / running / reviewing 或仍持有会话句柄）永不归档。
   */
  function pruneArchivedRuns() {
    if (archiveFile === '' || runs.size <= MAX_PERSISTED_RUNS) return 0
    const eligible = Array.from(runs.values())
        .filter((run) => !ACTIVE_STATUSES.includes(run.status) && run.status !== 'reviewing' &&
        (run.handle === null || run.handle === undefined) &&
        (run.review?.handle === null || run.review?.handle === undefined) &&
        pendingContinuationDueAt(run) === null)
      .sort((a, b) => a.createdAt - b.createdAt)
    const excess = runs.size - MAX_PERSISTED_RUNS
    const selected = eligible.slice(0, excess)
    if (selected.length === 0) return 0
    try {
      archiveRuns(archiveFile, selected, { now: Date.now() })
    } catch (error) {
      const newest = Array.from(runs.values()).sort((a, b) => b.createdAt - a.createdAt)[0]
      if (newest !== undefined) pushWarningOnce(newest, '运行记录归档失败：' + errMsg(error))
      return 0
    }
    for (const run of selected) {
      clearWorkerTimer(run)
      clearReviewTimer(run)
      clearContinuationTimer(run, true)
      emitted.delete(run.runId)
      runs.delete(run.runId)
      const list = runsByTask.get(run.taskId)
      if (Array.isArray(list)) {
        const remaining = list.filter((id) => id !== run.runId)
        if (remaining.length > 0) runsByTask.set(run.taskId, remaining)
        else runsByTask.delete(run.taskId)
      }
    }
    return selected.length
  }

  function publicScope(scope) {
    if (scope === null || scope === undefined || typeof scope !== 'object') return null
    return {
      ok: scope.ok === true,
      status: scope.status ?? 'unverified',
      message: scope.message ?? '',
      checked: scope.checked ?? 0,
      targets: scope.targets ?? 0,
      violations: Array.isArray(scope.violations) ? scope.violations.slice(0, 20) : [],
      unresolved: Array.isArray(scope.unresolved) ? scope.unresolved.slice(0, 20) : [],
      ignoredTempCount: Array.isArray(scope.ignoredTemp) ? scope.ignoredTemp.length : 0,
      invalidScopes: Array.isArray(scope.invalidScopes) ? scope.invalidScopes.slice(0, 20) : [],
    }
  }
  // 运行记录写入：尽力而为，按顺序异步落盘（中途失败不影响状态机）。
  function notifyChange(change) {
    if (typeof onChange !== 'function') return
    try {
      const result = onChange(change)
      if (result !== undefined && result !== null && typeof result.then === 'function') result.catch(() => {})
    } catch {
      // 通知回调不得影响状态机。
    }
  }

  /** 检测运行状态跳变：回调 onChange（IM 通知）并落盘。starting 本身不算跳变。 */
  function emitTransitions() {
    let changed = false
    for (const run of Array.from(runs.values())) {
      const previous = emitted.get(run.runId) ?? 'starting'
      if (previous === run.status) continue
      emitted.set(run.runId, run.status)
      changed = true
      notifyChange({
        runId: run.runId,
        taskId: run.taskId,
        taskIdentifier: run.taskIdentifier,
        taskTitle: run.taskTitle,
        projectName: run.projectName ?? null,
        status: run.status,
        previousStatus: previous,
        error: run.error ?? null,
        autoReview: run.autoReview === true,
        cardStatus: run.cardStatus ?? null,
        outputExcerpt: truncate(String(run.workerDigest?.finalText ?? run.output ?? ''), 500),
        review: run.review === null || run.review === undefined ? null : {
          verdict: run.review.verdict ?? null,
          error: run.review.error ?? null,
          textExcerpt: truncate(String(run.review.text ?? ''), 800),
        },
        scope: publicScope(run.scope),
      })
    }
    const archived = pruneArchivedRuns()
    if (changed || archived > 0) persistence.schedulePersist()
  }

  const pollTimer = setInterval(() => {
    pollAll().catch(() => {})
  }, pollMs)
  if (typeof pollTimer.unref === 'function') pollTimer.unref()

  // 宿主 Session 没有 `.events` 字段：会话日志经 `snapshotEvents()` 同步读取（`readEvents()` 是异步版）。
  // 另在本进程内跟踪自己启动的会话事件流（`session/event`），覆盖会话已从 sessions 服务移除、
  // 但状态机还没收尾的时间窗（例如收尾回调里的摘要读取）。
  const MAX_TRACKED_EVENTS = 4000
  const trackedEvents = new Map()
  const untrackSessionEvents = (() => {
    if (typeof ctx?.on !== 'function') return null
    try {
      const off = ctx.on('session/event', (session, event) => {
        const sessionId = session?.id
        if (typeof sessionId !== 'string') return
        const list = trackedEvents.get(sessionId)
        if (list === undefined) return
        list.push(event)
        if (list.length > MAX_TRACKED_EVENTS) list.splice(0, list.length - MAX_TRACKED_EVENTS)
      })
      return typeof off === 'function' ? off : null
    } catch {
      return null
    }
  })()

  function getEvents(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return []
    let live = []
    try {
      const session = ctx.get('sessions')?.get?.(sessionId)
      if (session !== undefined && session !== null) {
        if (typeof session.snapshotEvents === 'function') {
          const events = session.snapshotEvents()
          if (Array.isArray(events)) live = events
        } else if (Array.isArray(session.events)) {
          // 兼容仅暴露 events 数组的测试替身/旧宿主；真实宿主走 snapshotEvents()。
          live = session.events
        }
      }
    } catch {
      live = []
    }
    if (live.length > 0) return live
    return trackedEvents.get(sessionId) ?? []
  }

  function requireSessionsService() {
    const sessions = ctx.get('sessions')
    if (sessions === undefined || sessions === null || typeof sessions.get !== 'function') {
      throw new Error('宿主未提供 sessions 服务，无法读取子任务状态与输出')
    }
  }

  function requireAgentsServices() {
    const agents = ctx.get('agents')
    if (agents === undefined || agents === null || typeof agents.create !== 'function') {
      throw new Error('宿主未提供 agents 服务，当前环境开不了标准模式子任务')
    }
    const presets = ctx.get('agentPresets')
    if (presets === undefined || presets === null || typeof presets.resolve !== 'function') {
      throw new Error('宿主未提供 agentPresets 服务，当前环境开不了标准模式子任务')
    }
    return { agents, presets }
  }

  function agentOptions() {
    if (typeof getAgentOptions !== 'function') return {}
    try {
      return getAgentOptions() ?? {}
    } catch {
      return {}
    }
  }

  async function resolveTask(ref) {
    const key = String(ref ?? '').trim()
    if (key === '') throw new Error('缺少卡号 task（卡片 id 或 identifier，例如 LOCAL-1 或卡片 id）')
    const backend = await resolveBackend(cfg)
    const board = await backend.fetchBoard()
    const tasks = Array.isArray(board?.tasks) ? board.tasks : []
    const lower = key.toLowerCase()
    const found = tasks.find((task) => task.id === key || task.identifier === key)
      ?? tasks.find((task) => String(task.identifier ?? '').toLowerCase() === lower)
    if (found === undefined) throw new Error('没找到卡「' + key + '」；请确认卡号（id 或 identifier）')
    let task = found
    try {
      task = await backend.getTask(found.id)
    } catch {
      task = found
    }
    const projects = Array.isArray(board?.projects) ? board.projects : []
    const project = projects.find((item) => item.id === task.projectId) ?? null
    return { task, project, backend }
  }

  /**
   * 读取卡片评论，解析最新一份简报。是否获批只信宿主交互确认后的审批账本：
   * 这里先只把解析结果返回给调用方；run.brief 只有在 ensureBriefApproved 通过后才写入。
   */
  async function refreshBrief(run, { task = null, backend = null, noteWarning = false } = {}) {
    let selected = task
    let resolvedBackend = backend
    try {
      if (resolvedBackend === null) resolvedBackend = await resolveBackend(cfg)
      if (selected === null) selected = await resolvedBackend.getTask(run.taskId)
    } catch {
      selected = selected ?? { id: run.taskId, title: run.taskTitle, labels: [] }
    }
    let comments
    try {
      if (resolvedBackend === null || typeof resolvedBackend.getComments !== 'function') {
        throw new Error('当前后端不支持读取卡片评论')
      }
      comments = await resolvedBackend.getComments(run.taskId)
    } catch (error) {
      run.brief = null
      run.briefStatus = 'error'
      run.briefWarning = '读取卡片评论失败：' + errMsg(error) + '；按卡片原文执行，范围无法核实。'
      if (noteWarning) pushWarningOnce(run, run.briefWarning)
      return { ok: false, status: 'error', brief: null, warning: run.briefWarning }
    }
    const found = findLatestBrief(Array.isArray(comments) ? comments : [])
    run.brief = null
    if (found.ok) {
      // 共享批准凭据：看板需求翻译层在人类于宿主交互确认「批准」后写 dsh-approval 记录
      // 并给卡片打 intake:approved。两者都在、且记录写在最新简报之后才算数，
      // 免得批准后小宝再让用户重复确认一次，或把旧简报的批准套到新简报上。
      // 这里只附上凭据，能否放行仍由 ensureBriefApproved 决定。
      const labels = Array.isArray(selected?.labels) ? selected.labels.map((label) => String(label)) : []
      if (labels.includes('intake:approved')) {
        const approval = findBoardBriefApproval(Array.isArray(comments) ? comments : [], found.brief)
        if (approval !== null) found.boardApproval = approval
      }
      // 还不能算批准：等 ensureBriefApproved 核对看板凭据 / 审批账本，或请宿主确认。
      run.briefStatus = 'unapproved'
      run.briefWarning = WARN_UNAPPROVED_BRIEF
      return found
    }
    run.briefStatus = 'missing'
    run.briefWarning = found.warning ?? null
    if (noteWarning && run.briefWarning) pushWarningOnce(run, run.briefWarning)
    return found
  }

  function hostQuestionsService() {
    try {
      return typeof ctx?.get === 'function' ? ctx.get('userQuestions') : null
    } catch {
      return null
    }
  }

  async function askHostUser(request, exec) {
    const service = hostQuestionsService()
    if (service === null || service === undefined) {
      throw new Error('当前宿主未提供 userQuestions 交互服务，无法向用户确认')
    }
    const configured = Number(cfg?.approvalTimeoutMinutes)
    const minutes = Number.isFinite(configured) && configured > 0 ? Math.min(configured, 120) : 10
    const timeoutMs = Math.max(30000, Math.round(minutes * 60 * 1000))
    if (exec?.callId && typeof service.askTimed === 'function') {
      return await service.askTimed({ ...request, agent: exec.agent }, exec.callId, timeoutMs)
    }
    if (exec?.agent && typeof service.ask === 'function') {
      return await service.ask({ ...request, agent: exec.agent })
    }
    throw new Error('缺少宿主工具调用的交互上下文（exec.agent / exec.callId），不能代替用户确认')
  }

  function selectedLabelsOf(answer) {
    const answers = Array.isArray(answer?.answers) ? answer.answers : []
    const labels = []
    for (const item of answers) {
      // 宿主契约：单选时 custom 覆盖 selected；多选时 custom 补充 selected。
      // 我们发出的确认卡都是单选，所以用户手输的非空回答优先，且只按精确标签判定。
      const custom = typeof item?.custom === 'string' ? item.custom.trim() : ''
      if (custom !== '') {
        labels.push(custom)
        continue
      }
      if (!Array.isArray(item?.selected)) continue
      for (const selected of item.selected) {
        if (typeof selected === 'string' && selected.trim() !== '') labels.push(selected.trim())
      }
    }
    return labels
  }

  /**
   * 让真实用户通过宿主 userQuestions 确认最新简报。
   * - 看板需求翻译层的批准记录（dsh-approval，位于最新简报之后、作者 dsh-intake）+
   *   卡片当前带 intake:approved → 直接通过，不再弹第二次确认（与 orchestrator 共享同一份人类批准）。
   * - 账本里已有 taskId + 简报评论 ID + 正文哈希 完全一致的宿主确认 → 直接通过（重载/自动续跑/自动审核可复用）。
   * - 否则发确认卡；只有用户明确选择「批准」才写入账本并放行。
   * - 模型自写评论、标签、卡片状态、工具参数都不算批准；缺少宿主交互上下文时 fail-closed。
   * - 没有找到任何简报时返回未批准但不抛错（沿用按卡片原文执行 + scope_unverified 策略）。
   */
  async function ensureBriefApproved(run, found, exec) {
    if (found === null || found === undefined || found.ok !== true || found.brief === null || found.brief === undefined) {
      run.brief = null
      return { approved: false, brief: null }
    }
    const brief = found.brief
    if (briefLedger.isApproved(run, brief)) {
      run.brief = brief
      run.briefStatus = 'approved'
      run.briefWarning = null
      return { approved: true, brief, source: 'ledger' }
    }
    if (found.boardApproval !== null && found.boardApproval !== undefined && typeof found.boardApproval === 'object') {
      run.brief = brief
      run.briefStatus = 'approved'
      run.briefWarning = null
      return { approved: true, brief, source: 'board', approval: found.boardApproval }
    }
    const task = { id: run.taskId, identifier: run.taskIdentifier, title: run.taskTitle }
    const request = {
      questions: [{
        id: 'approve_brief',
        header: '批准任务简报',
        question: '是否批准用这份任务简报启动子任务 ' + (run.taskIdentifier ?? run.taskId) + '？',
        detail: renderBriefApprovalDetail(task, brief),
        options: [
          { label: '批准', description: '按这份简报启动标准模式子任务（可写工作区）' },
          { label: '打回', description: '不启动，先修改任务简报' },
        ],
      }],
    }
    let stage = 'ask'
    try {
      const answer = await askHostUser(request, exec)
      const labels = selectedLabelsOf(answer)
      if (!labels.includes('批准')) {
        stage = 'rejected'
        const pending = answer?.pending === true
        run.brief = null
        run.briefStatus = 'unapproved'
        run.briefWarning = pending
          ? '等待用户确认任务简报超时；未启动执行。'
          : '用户未批准任务简报；未启动执行。'
        throw new Error(pending
          ? '等待用户确认任务简报超时，未启动执行'
          : '用户未批准这份任务简报，未启动执行（请修改简报或补充说明后重试）')
      }
      stage = 'ledger'
      briefLedger.approve(run, brief, { sessionId: typeof exec?.agent?.id === 'string' ? exec.agent.id : null })
      run.brief = brief
      run.briefStatus = 'approved'
      run.briefWarning = null
      return { approved: true, brief, source: 'host' }
    } catch (error) {
      run.brief = null
      if (stage === 'ask' || stage === 'ledger') {
        run.briefStatus = 'error'
        run.briefWarning = (stage === 'ask' ? '向用户确认任务简报失败：' : '记录任务简报审批失败：') + errMsg(error)
      }
      throw error
    }
  }

  function canonicalDir(raw, label) {
    let real
    try {
      real = realpathSync(raw)
    } catch {
      throw new Error(label + '不存在或不可访问：' + raw)
    }
    let stat
    try {
      stat = statSync(real)
    } catch {
      throw new Error(label + '不存在或不可访问：' + real)
    }
    if (!stat.isDirectory()) throw new Error(label + '不是文件夹：' + real)
    return real
  }

  function pathInside(root, target) {
    // Windows 大小写不敏感；用 path.relative 判定，避免字符串前缀误判（C:\work 与 C:\workspace）。
    const normalize = (item) => (process.platform === 'win32' ? item.toLowerCase() : item)
    const rel = relativePath(normalize(root), normalize(target))
    return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel))
  }

  function allowedRootsOf(project) {
    const roots = []
    const projectWorkspace = String(project?.workspacePath ?? '').trim()
    if (projectWorkspace !== '') roots.push(projectWorkspace)
    const configured = cfg?.subtaskAllowedRoots
    const list = Array.isArray(configured) ? configured : typeof configured === 'string' ? [configured] : []
    for (const entry of list) {
      if (typeof entry === 'string' && entry.trim() !== '') roots.push(entry.trim())
    }
    return roots
  }

  /**
   * 解析并限制 cwd：
   * - 项目 workspacePath 与管理员配置的 subtaskAllowedRoots 是唯一允许的根；
   * - 先拒绝含 `..` 段的原路径，再对根与候选目录做 realpath，避免符号链接 / Windows junction 逃逸；
   * - 根目录必须存在且是文件夹；候选目录也必须存在且是文件夹；
   * - 没有任何允许根时 fail-closed，不因为项目缺 workspacePath 就放行任意目录。
   */
  function resolveCwd(args, project) {
    const requested = typeof args?.cwd === 'string' ? args.cwd.trim() : ''
    const raw = requested !== '' ? requested : String(project?.workspacePath ?? '').trim()
    if (raw === '') {
      throw new Error('缺少工作目录 cwd，且卡片所属项目没有 workspacePath；请显式传 cwd（需位于项目工作区或管理员配置的 subtaskAllowedRoots 内）')
    }
    const segments = raw.split(/[\\/]+/)
    if (segments.includes('..')) {
      throw new Error('工作目录不允许包含 .. 路径穿越：' + raw)
    }
    const roots = allowedRootsOf(project)
    if (roots.length === 0) {
      throw new Error('没有允许的工作目录根：项目没有 workspacePath，且未配置 subtaskAllowedRoots；拒绝启动子任务')
    }
    let cwd = canonicalDir(resolvePath(raw), '工作目录')
    for (const root of roots) {
      let realRoot
      try {
        realRoot = canonicalDir(resolvePath(root), '允许的工作目录根')
      } catch {
        // 某个允许根不存在：忽略它，其余根仍可命中；全部不可用则后续拒绝。
        continue
      }
      if (pathInside(realRoot, cwd)) return cwd
    }
    throw new Error('工作目录不在允许范围内：' + cwd + '（必须是项目 workspacePath 或其子目录，或位于管理员配置的 subtaskAllowedRoots 内）')
  }

  function latestRunForTask(taskRef) {
    const key = String(taskRef ?? '').trim()
    if (key === '') return null
    const lower = key.toLowerCase()
    let best = null
    for (const run of runs.values()) {
      if (run.taskId === key || run.taskIdentifier === key || String(run.taskIdentifier ?? '').toLowerCase() === lower) {
        if (best === null || run.attempt > best.attempt || (run.attempt === best.attempt && run.createdAt > best.createdAt)) best = run
      }
    }
    return best
  }

  function findRun(args) {
    const runId = typeof args?.runId === 'string' ? args.runId.trim() : ''
    if (runId !== '') {
      const run = runs.get(runId)
      if (run === undefined) throw new Error('没找到子任务运行「' + runId + '」')
      return run
    }
    const taskRef = typeof args?.task === 'string' ? args.task.trim() : ''
    if (taskRef !== '') {
      const run = latestRunForTask(taskRef)
      if (run === null) throw new Error('这张卡还没有子任务记录：' + taskRef)
      return run
    }
    throw new Error('需要 runId 或 task（卡号）来定位子任务')
  }

  function summarize(run) {
    const now = Date.now()
    const elapsedMs = run.startedAt !== null && run.startedAt !== undefined ? (run.endedAt ?? now) - run.startedAt : 0
    const pendingDueAt = pendingContinuationDueAt(run)
    return {
      runId: run.runId,
      taskId: run.taskId,
      taskIdentifier: run.taskIdentifier,
      taskTitle: run.taskTitle,
      projectId: run.projectId ?? null,
      projectName: run.projectName ?? null,
      mode: run.mode,
      preset: run.preset,
      cwd: run.cwd,
      attempt: run.attempt,
      status: run.status,
      phase: phaseOf(run.status),
      sessionId: run.sessionId ?? null,
      createdAt: iso(run.createdAt),
      startedAt: iso(run.startedAt),
      deadlineAt: iso(run.deadlineAt),
      endedAt: iso(run.endedAt),
      elapsedMs,
      timeoutMs: run.timeoutMs,
      timeoutMinutes: Math.round((run.timeoutMs / 60000) * 100) / 100,
      timeoutContinuations: Number(run.timeoutContinuations) || 0,
      autoContinuedFrom: run.autoContinuedFrom ?? null,
      timeoutContinuePending: pendingDueAt !== null,
      timeoutContinueAt: pendingDueAt !== null ? iso(continuationTimers.get(run.runId)?.dueAt ?? pendingDueAt) : null,
      outputExcerpt: truncate(String(run.workerDigest?.finalText ?? run.output ?? ''), 1200),
      error: run.error ?? null,
      briefStatus: run.briefStatus ?? (run.brief ? 'approved' : 'missing'),
      briefCommentId: run.brief?.commentId ?? null,
      briefWarning: run.briefWarning ?? null,
      writeScopes: Array.isArray(run.brief?.writeScopes) ? [...run.brief.writeScopes] : null,
      liveProgress: run.liveProgress ?? null,
      waitingForSubagents: run.status === 'running' && run.waitingForSubagents === true,
      scope: publicScope(run.scope),
      progressComments: Number(run.progressComments) || 0,
      review: run.review === null || run.review === undefined ? null : {
        sessionId: run.review.sessionId,
        preset: run.review.preset,
        verdict: run.review.verdict ?? null,
        auto: run.review.auto === true,
        startedAt: iso(run.review.startedAt),
        finishedAt: iso(run.review.finishedAt),
        error: run.review.error ?? null,
        textExcerpt: truncate(String(run.review.text ?? ''), 1200),
      },
      acceptance: run.acceptance ?? null,
      corrections: run.corrections.map((item) => ({ at: iso(item.at), text: truncate(item.text, 500), delivered: item.delivered })),
      cardStatus: run.cardStatus ?? null,
      warnings: (run.warnings ?? []).slice(-8),
      canReview: WAITING_REVIEW_STATUSES.includes(run.status),
      canRerun: RERUNNABLE_STATUSES.includes(run.status),
      canAccept: ACCEPTABLE_STATUSES.includes(run.status),
      supersededBy: run.supersededBy ?? null,
    }
  }

  async function cardComment(run, body) {
    try {
      const backend = await resolveBackend(cfg)
      await backend.addComment(run.taskId, body)
      return true
    } catch (error) {
      run.warnings.push('评论写入失败：' + errMsg(error))
      return false
    }
  }

  async function cardMove(run, status) {
    try {
      const backend = await resolveBackend(cfg)
      const fresh = await backend.getTask(run.taskId)
      run.cardStatus = fresh.status ?? run.cardStatus
      if (fresh.status === status) {
        run.cardStatus = status
        return true
      }
      if (fresh.status === 'canceled') {
        run.warnings.push('卡片已 canceled，未变更为 ' + status)
        return false
      }
      if (fresh.status === 'done' && status !== 'done') {
        run.warnings.push('卡片已 done，未自动回退到 ' + status)
        return false
      }
      const moved = await backend.moveTask(run.taskId, fresh.version, status)
      const next = moved?.task ?? moved
      run.cardStatus = next?.status ?? status
      return true
    } catch (error) {
      run.warnings.push('卡片状态变更为 ' + status + ' 失败：' + errMsg(error))
      return false
    }
  }

  function clearWorkerTimer(run) {
    if (run.timer !== null && run.timer !== undefined) {
      clearTimeout(run.timer)
      run.timer = null
    }
  }

  function clearReviewTimer(run) {
    if (run.reviewTimer !== null && run.reviewTimer !== undefined) {
      clearTimeout(run.reviewTimer)
      run.reviewTimer = null
    }
  }

  function disposeHandleOf(handle) {
    if (handle === undefined || handle === null) return
    try {
      Promise.resolve(handle.dispose?.()).catch(() => {})
    } catch {
      // dispose 失败不影响会话日志与状态机，吞掉。
    }
  }

  function disposeWorkerHandle(run) {
    const handle = run.handle
    run.handle = null
    disposeHandleOf(handle)
  }

  function disposeReviewHandle(run) {
    const handle = run.review?.handle
    if (run.review !== undefined && run.review !== null) run.review.handle = null
    disposeHandleOf(handle)
  }

  function cancelAgent(handle, reason) {
    try {
      handle?.agent?.cancel?.({ kind: 'user', reason })
    } catch (error) {
      return errMsg(error)
    }
    return null
  }

  function newRunRecord({ task, project, cwd, timeoutMs, attempt, autoReview, timeoutContinuations = 0 }) {
    const projectWorkspace = String(project?.workspacePath ?? '').trim()
    const workspaceRoot = projectWorkspace !== '' ? resolvePath(projectWorkspace) : cwd
    const brief = null
    const run = {
      runId: 'sub-' + randomUUID(),
      taskId: task.id,
      taskIdentifier: task.identifier ?? task.id,
      taskTitle: String(task.title ?? ''),
      taskDescription: String(task.description ?? ''),
      projectId: task.projectId ?? project?.id ?? null,
      projectName: project?.name ?? null,
      workerPromptCard: String(task.description ?? ''),
      cwd,
      workspaceRoot,
      mode: STANDARD_MODE,
      preset: STANDARD_MODE,
      timeoutMs,
      timeoutMinutes: Math.round((timeoutMs / 60000) * 100) / 100,
      timeoutContinuations: Number(timeoutContinuations) || 0,
      autoContinuedFrom: null,
      autoContinuationCanceled: false,
      autoContinuationDueAt: null,
      attempt,
      autoReview: autoReview !== false,
      createdAt: Date.now(),
      startedAt: null,
      deadlineAt: null,
      endedAt: null,
      status: 'starting',
      sessionId: null,
      handle: null,
      timer: null,
      reviewTimer: null,
      review: null,
      observedWorkerTurnEnds: 0,
      observedReviewTurnEnds: 0,
      output: '',
      workerDigest: null,
      brief,
      briefStatus: 'missing',
      briefWarning: null,
      liveProgress: null,
      lastProgressCommentAt: 0,
      lastProgressCommentSig: null,
      progressComments: 0,
      scope: null,
      corrections: [],
      acceptance: null,
      error: null,
      warnings: [],
      cardStatus: task.status ?? null,
      supersededBy: null,
      previousRunId: null,
    }
    runs.set(run.runId, run)
    const list = runsByTask.get(run.taskId) ?? []
    list.push(run.runId)
    runsByTask.set(run.taskId, list)
    emitted.set(run.runId, 'starting')
    return run
  }

  function addCorrection(run, text, delivered) {
    run.corrections.push({ at: Date.now(), text: String(text).trim(), delivered })
    persistence.schedulePersist()
  }

  async function launchWorker(run, prompt) {
    const { agents, presets } = requireAgentsServices()
    let preset
    try {
      preset = await presets.resolve(STANDARD_MODE)
    } catch (error) {
      throw new Error('解析标准模式预设（standard）失败：' + errMsg(error))
    }
    if (preset === undefined || preset === null) {
      throw new Error('「标准模式」预设（standard）未注册：无法启动可写执行子任务')
    }
    const presetId = preset.id ?? STANDARD_MODE
    const sessionId = randomUUID()
    run.sessionId = sessionId
    trackedEvents.set(sessionId, [])
    let handle
    try {
      handle = await agents.create({
        sessionId,
        meta: { cwd: run.cwd, agentPreset: presetId },
        setup: async (agentCtx) => {
          await presets.mount(agentCtx, presetId)
        },
        agentOptions: agentOptions(),
      })
    } catch (error) {
      trackedEvents.delete(sessionId)
      run.status = 'failed'
      run.error = '标准模式执行会话创建失败：' + errMsg(error)
      run.endedAt = Date.now()
      await cardComment(run, renderResultComment(run, digestTranscript([]), 'failed'))
      throw new Error(run.error)
    }
    run.handle = handle
    run.startedAt = Date.now()
    run.status = 'running'
    run.waitingForSubagents = false
    await cardMove(run, 'in_progress')
    try {
      handle.agent.followup({
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: prompt }],
        source: { kind: 'user' },
      })
    } catch (error) {
      clearWorkerTimer(run)
      run.status = 'failed'
      run.error = '子任务消息没发出去：' + errMsg(error)
      run.endedAt = Date.now()
      disposeWorkerHandle(run)
      await cardComment(run, renderResultComment(run, digestTranscript(getEvents(run.sessionId)), 'failed'))
      throw new Error(run.error)
    }
    run.deadlineAt = Date.now() + run.timeoutMs
    clearWorkerTimer(run)
    run.timer = setTimeout(() => {
      handleWorkerTimeout(run).catch(() => {})
    }, run.timeoutMs)
    if (typeof run.timer.unref === 'function') run.timer.unref()
    return run
  }

  async function handleWorkerTimeout(run) {
    if (disposed || run.status !== 'running') return
    const settings = timeoutContinueSettings()
    const used = Number(run.timeoutContinuations) || 0
    const scheduled = settings.enabled && used < settings.max && !disposed
    run.status = 'timed_out'
    run.endedAt = Date.now()
    run.error = '超时：超过 ' + formatDuration(run.timeoutMs) + ' 未结束，已自动暂停' + (scheduled ? '，等待自动续跑' : '')
    clearWorkerTimer(run)
    run.autoContinuationDueAt = scheduled ? Date.now() + settings.delayMs : null
    if (scheduled) run.autoContinuationCanceled = false
    persistence.schedulePersist()
    const cancelError = cancelAgent(run.handle, '小宝：子任务超时暂停')
    if (cancelError !== null) run.warnings.push('自动取消失败：' + cancelError)
    const digest = digestTranscript(getEvents(run.sessionId))
    run.workerDigest = mergeDigest(run.workerDigest, digest)
    run.liveProgress = deriveLiveProgress(digest, getEvents(run.sessionId), run.liveProgress)
    if (digest.finalText !== '') run.output = digest.finalText
    disposeWorkerHandle(run)
    await cardComment(run, renderTimeoutComment(run, run.workerDigest ?? digest, {
      scheduled,
      enabled: settings.enabled,
      used,
      max: settings.max,
      delayMs: settings.delayMs,
    }))
    if (scheduled && !disposed) scheduleAutoContinuation(run, settings.delayMs)
    if (!disposed) emitTransitions()
  }

  function pollAll() {
    if (disposed || polling) return Promise.resolve()
    polling = true
    return (async () => {
      try {
        for (const run of Array.from(runs.values())) {
          if (disposed) break
          if (run.status === 'running') await pollWorker(run)
          else if (run.status === 'reviewing') await pollReview(run)
        }
      } finally {
        polling = false
        if (!disposed) emitTransitions()
      }
    })()
  }

  async function pollWorker(run) {
    const events = getEvents(run.sessionId)
    if (events.length === 0) return
    // 先看真子智能体状态：父回合可以结束等子智能体（yield），这不是任务完成。
    const subagents = analyzeSubagents(events)
    const digest = digestTranscript(events)
    const nextProgress = deriveLiveProgress(digest, events, run.liveProgress)
    const nextSig = progressSignature(nextProgress)
    const previousSig = run.liveProgress === null ? null : progressSignature(run.liveProgress)
    if (nextSig !== previousSig) run.liveProgress = nextProgress
    const turnEnds = events.filter((event) => event?.type === 'turn/end')
    if (turnEnds.length <= run.observedWorkerTurnEnds) {
      await maybeProgressComment(run, digest, nextProgress)
      return
    }
    run.observedWorkerTurnEnds = turnEnds.length
    if (run.status !== 'running') return
    if (subagents.waitingForSubagents) {
      // 还有子智能体在跑，或最后一条结算通知还没被父会话的新回合处理：
      // 保持 running，继续等，不启动审核、不释放运行句柄、不让计时器之外的东西误判完成。
      if (run.waitingForSubagents !== true) {
        run.waitingForSubagents = true
        persistence.schedulePersist()
      }
      await maybeProgressComment(run, digest, nextProgress)
      return
    }
    if (run.waitingForSubagents === true) {
      run.waitingForSubagents = false
      persistence.schedulePersist()
    }
    await finishWorker(run, events, turnEnds[turnEnds.length - 1])
  }

  /**
   * 执行中按变化节流追加「实时进度」评论；没有新回合结算时也会更新。
   * 相同进度签名不重复评论；失败后等下一个节流窗口再试，避免每秒刷失败警告。
   */
  async function maybeProgressComment(run, digest, progress) {
    if (run.status !== 'running') return
    const meaningful = (progress.turnsCompleted > 0) || (progress.assistantTurns > 0) ||
      (progress.toolCalls > 0) || (progress.files?.length > 0) || (progress.commands?.length > 0)
    if (!meaningful) return
    // 去重看语义里程碑而不是完整进度签名：命令滚动、助手消息计数增长不算新进展。
    const milestoneKey = progressMilestoneKey(progress)
    if (run.lastProgressCommentSig === milestoneKey) return
    const now = Date.now()
    const lastAt = Number(run.lastProgressCommentAt) || 0
    if (progressIntervalMs > 0 && lastAt > 0 && now - lastAt < progressIntervalMs) return
    run.liveProgress = progress
    run.lastProgressCommentAt = now
    const ok = await cardComment(run, renderProgressComment(run, digest))
    if (ok) {
      run.lastProgressCommentSig = milestoneKey
      run.progressComments = (Number(run.progressComments) || 0) + 1
    }
    persistence.schedulePersist()
  }

  async function finishWorker(run, events, turnEndEvent) {
    clearWorkerTimer(run)
    const digest = digestTranscript(events)
    run.workerDigest = mergeDigest(run.workerDigest, digest)
    run.liveProgress = deriveLiveProgress(digest, events, run.liveProgress)
    if (digest.finalText !== '') run.output = digest.finalText
    run.endedAt = Date.now()
    run.deadlineAt = null
    disposeWorkerHandle(run)
    if (run.status !== 'running') return
    const reason = turnEndEvent?.data?.reason ?? { kind: 'completed' }
    const kind = reason?.kind ?? 'completed'
    if (kind === 'completed') {
      run.status = 'awaiting_review'
      await cardComment(run, renderResultComment(run, digest, 'completed'))
      await cardMove(run, 'in_review')
      if (run.autoReview) {
        try {
          await startReview(run, { auto: true })
        } catch (error) {
          run.status = 'review_error'
          run.error = '独立审核未能启动：' + errMsg(error)
          await cardComment(run, renderReviewErrorComment(run, run.error))
        }
      }
    } else if (kind === 'aborted') {
      run.status = 'paused'
      run.error = '执行会话被中止：' + describeTurnEnd(reason)
      await cardComment(run, renderResultComment(run, digest, 'aborted'))
    } else {
      run.status = 'failed'
      run.error = '执行会话异常结束：' + describeTurnEnd(reason)
      await cardComment(run, renderResultComment(run, digest, 'failed'))
    }
  }

  function reviewPresetCandidates() {
    return Array.from(new Set([String(cfg?.reviewPreset ?? '').trim(), 'bao', 'standard'].filter((item) => item !== '')))
  }

  async function startReview(run, options = {}) {
    if (!WAITING_REVIEW_STATUSES.includes(run.status)) {
      throw new Error('当前状态「' + run.status + '」不能发起独立审核；只有 awaiting_review 或 review_error 时可以发起')
    }
    const { agents, presets } = requireAgentsServices()
    const candidates = reviewPresetCandidates()
    let preset = null
    let lastError = null
    for (const id of candidates) {
      try {
        const resolved = await presets.resolve(id)
        if (resolved !== undefined && resolved !== null) {
          preset = resolved
          break
        }
      } catch (error) {
        lastError = error
      }
    }
    if (preset === null) {
      throw new Error('没有可用的独立审核预设（尝试：' + candidates.join('、') + '）' +
        (lastError === null ? '' : '：' + errMsg(lastError)) + '；请确认预设已注册（重启 DSH）')
    }
    const presetId = preset.id ?? candidates[0]
    const sessionId = randomUUID()
    // 独立审核会话必须是一个全新会话，绝不能与执行会话同 id。
    if (sessionId === run.sessionId) throw new Error('内部错误：审核会话不能与执行会话共用 sessionId')
    // 审核前重新核对最新简报：执行期间简报若被改写，旧宿主批准不再适用，必须先重新确认。
    const foundBrief = await refreshBrief(run, { noteWarning: true })
    await ensureBriefApproved(run, foundBrief, options.exec ?? null)
    const previousStatus = run.status
    const timeoutMs = options.timeoutMs ?? defaultReviewTimeoutMs
    trackedEvents.set(sessionId, [])
    let handle
    try {
      handle = await agents.create({
        sessionId,
        meta: { cwd: run.cwd, agentPreset: presetId },
        setup: async (agentCtx) => {
          await presets.mount(agentCtx, presetId)
        },
        agentOptions: agentOptions(),
      })
    } catch (error) {
      trackedEvents.delete(sessionId)
      throw new Error('独立审核会话创建失败：' + errMsg(error))
    }
    const prompt = buildReviewerPrompt(run)
    run.review = {
      sessionId,
      preset: presetId,
      handle,
      startedAt: Date.now(),
      finishedAt: null,
      deadlineAt: Date.now() + timeoutMs,
      verdict: null,
      text: '',
      error: null,
      auto: options.auto === true,
      timeoutMs,
    }
    run.status = 'reviewing'
    run.error = null
    run.scope = null
    run.observedReviewTurnEnds = 0
    clearReviewTimer(run)
    run.reviewTimer = setTimeout(() => {
      handleReviewTimeout(run).catch(() => {})
    }, timeoutMs)
    if (typeof run.reviewTimer.unref === 'function') run.reviewTimer.unref()
    try {
      handle.agent.followup({
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: prompt }],
        source: { kind: 'user' },
      })
    } catch (error) {
      clearReviewTimer(run)
      disposeReviewHandle(run)
      run.review = null
      run.status = previousStatus
      throw new Error('审核会话消息没发出去：' + errMsg(error))
    }
    return run
  }

  async function handleReviewTimeout(run) {
    if (disposed || run.status !== 'reviewing') return
    const review = run.review
    const timeoutMs = review?.timeoutMs ?? defaultReviewTimeoutMs
    run.status = 'review_error'
    run.error = '独立审核超时：超过 ' + formatDuration(timeoutMs) + ' 未给出结论'
    if (review !== undefined && review !== null) {
      review.error = run.error
      review.finishedAt = Date.now()
    }
    clearReviewTimer(run)
    const cancelError = cancelAgent(review?.handle, '小宝：独立审核超时')
    if (cancelError !== null) run.warnings.push('审核取消失败：' + cancelError)
    disposeReviewHandle(run)
    await cardComment(run, renderReviewErrorComment(run, run.error))
  }

  async function pollReview(run) {
    const review = run.review
    if (review === undefined || review === null) return
    const events = getEvents(review.sessionId)
    if (events.length === 0) return
    const turnEnds = events.filter((event) => event?.type === 'turn/end')
    if (turnEnds.length <= run.observedReviewTurnEnds) return
    run.observedReviewTurnEnds = turnEnds.length
    if (run.status !== 'reviewing') return
    await finishReview(run, events, turnEnds[turnEnds.length - 1])
  }

  async function finishReview(run, events, turnEndEvent) {
    clearReviewTimer(run)
    const review = run.review
    if (review === undefined || review === null) return
    const digest = digestTranscript(events)
    const reason = turnEndEvent?.data?.reason ?? { kind: 'completed' }
    review.text = digest.finalText
    review.finishedAt = Date.now()
    disposeReviewHandle(run)
    if (run.status !== 'reviewing') return
    const independent = typeof review.sessionId === 'string' && review.sessionId !== '' && review.sessionId !== run.sessionId
    if (!independent) {
      review.verdict = 'error'
      review.error = '审核会话与执行会话相同，不能作为独立审核结论'
      run.status = 'review_error'
      run.error = review.error
      await cardComment(run, renderReviewErrorComment(run, run.error))
      return
    }
    if ((reason?.kind ?? 'completed') !== 'completed') {
      review.verdict = 'error'
      review.error = '审核会话异常结束：' + describeTurnEnd(reason)
      run.status = 'review_error'
      run.error = review.error
      await cardComment(run, renderReviewErrorComment(run, run.error))
      return
    }
    const verdict = parseReviewVerdict(digest.finalText)
    if (verdict === 'pass') {
      review.verdict = 'pass'
      const scope = verifyWriteScopes({
        brief: run.brief,
        workspaceRoot: run.workspaceRoot ?? run.cwd,
        cwd: run.cwd,
        workerDigest: run.workerDigest,
      })
      run.scope = scope
      if (scope.ok) {
        run.status = 'passed'
        run.error = null
        await cardComment(run, renderReviewComment(run, 'pass', digest.finalText))
        await cardMove(run, 'done')
      } else {
        // 独立审核确实 PASS，但范围无法核实或检测到越界：不放行 done，卡片保留在 in_review。
        run.status = scope.status === 'violation' ? 'review_error' : 'scope_unverified'
        run.error = scope.message
        await cardComment(run, renderReviewComment(run, 'pass', digest.finalText))
        await cardComment(run, renderScopeGuardComment(run))
      }
    } else if (verdict === 'changes') {
      review.verdict = 'changes'
      run.status = 'changes_requested'
      run.error = null
      await cardComment(run, renderReviewComment(run, 'changes', digest.finalText))
      await cardMove(run, 'in_progress')
    } else {
      review.verdict = 'error'
      review.error = '审核会话没有给出明确的 REVIEW: PASS 或 REVIEW: CHANGES 结论'
      run.status = 'review_error'
      run.error = review.error
      await cardComment(run, renderReviewErrorComment(run, run.error))
    }
  }

  function activeWorkerCountForProject(projectId, exceptTaskId) {
    let count = 0
    for (const run of runs.values()) {
      if (run.projectId !== projectId) continue
      if (exceptTaskId !== undefined && run.taskId === exceptTaskId) continue
      if (ACTIVE_STATUSES.includes(run.status)) count += 1
    }
    return count
  }

  async function start(args, exec = null) {
    requireSessionsService()
    const { task, project, backend } = await resolveTask(args?.task)
    if (task.status === 'done' || task.status === 'canceled') {
      throw new Error('卡片 ' + (task.identifier ?? task.id) + ' 已经是 ' + task.status + '，不再启动子任务')
    }
    const mode = normalizeMode(args?.mode)
    const cwd = resolveCwd(args, project)
    const timeoutMs = resolveTimeoutMs(args, defaultWorkerTimeoutMs())
    const existing = latestRunForTask(task.id)
    if (existing !== null) {
      if (ACTIVE_STATUSES.includes(existing.status) || existing.status === 'reviewing') {
        throw new Error('这张卡已有进行中的子任务：' + existing.runId + '（status=' + existing.status + '）；先用 status/output 监管，必要时 pause 或 correct')
      }
      if (existing.status === 'passed' || existing.status === 'accepted') {
        throw new Error('这张卡的子任务已通过验收（' + existing.runId + '，status=' + existing.status + '）；如卡片被重新打开需返工，请先 reopen 卡片并确认后再用 rerun')
      }
      // 之前遗留 paused / timed_out / failed / changes_requested / review_error / awaiting_review：按重跑处理，带上历史上下文。
      return rerunRun(existing, args, { cwd, timeoutMs, mode }, exec)
    }
    // 外部占用互斥：卡片已被看板 orchestrator / worker 接管时，小宝不重复派单（启动前查一次看板最新状态）。
    if (task.status === 'in_progress') {
      throw new Error('卡片 ' + (task.identifier ?? task.id) + ' 已经是 in_progress，可能由看板 orchestrator 或其他 worker 占用；小宝不重复派单。确认没有其他 worker 在跑后，先把卡片移回 todo，再让小宝启动。')
    }
    const runningLabels = runningWorkerLabelsOf(task)
    if (runningLabels.length > 0) {
      throw new Error('卡片 ' + (task.identifier ?? task.id) + ' 带运行中标签（' + runningLabels.join('、') + '），看板 worker / orchestrator 可能正在处理；小宝不重复派单。等它结束或清掉运行标签后再启动。')
    }
    const wipLimit = Math.max(1, Number(cfg?.wipLimit) || 2)
    if (activeWorkerCountForProject(task.projectId ?? project?.id ?? null, task.id) >= wipLimit) {
      throw new Error('项目「' + (project?.name ?? task.projectId ?? '未知') + '」已有 ' + wipLimit + ' 个在执行的标准模式子任务（wipLimit=' + wipLimit + '）；先等它们结束或暂停再启动')
    }
    const extra = String(args?.prompt ?? args?.instruction ?? '').trim()
    // 简报解析与宿主确认都放在 newRunRecord 之前：用户打回/超时/缺少交互上下文时不留下孤立的 starting 记录。
    const probe = { taskId: task.id, taskIdentifier: task.identifier ?? task.id, taskTitle: String(task.title ?? ''), brief: null, briefStatus: 'missing', briefWarning: null, warnings: [] }
    const foundBrief = await refreshBrief(probe, { task, backend })
    await ensureBriefApproved(probe, foundBrief, exec)
    const run = newRunRecord({
      task,
      project,
      cwd,
      timeoutMs,
      attempt: 1,
      autoReview: args?.autoReview !== false && cfg?.subtaskAutoReview !== false,
    })
    run.preset = mode
    run.brief = probe.brief
    run.briefStatus = probe.briefStatus
    run.briefWarning = probe.briefWarning
    if (run.briefWarning) pushWarningOnce(run, run.briefWarning)
    const prompt = buildWorkerPrompt({ task, project, cwd, runId: run.runId, attempt: run.attempt, extra, corrections: [], previous: null, brief: run.brief, timeoutMs })
    try {
      await launchWorker(run, prompt)
    } catch (error) {
      // launchWorker 已把状态与评论写回；仍把错误抛给调用方。
      throw error
    }
    return { ok: true, action: 'start', run: summarize(run), summary: '已启动标准模式子任务 ' + run.runId + '（' + (task.identifier ?? task.id) + ' · attempt ' + run.attempt + ' · 超时 ' + formatDuration(timeoutMs) + '）' }
  }

  async function rerunRun(previous, args, overrides = {}, exec = null) {
    const autoContinuation = overrides.autoContinuation === true
    // 人工重跑（或任何显式重跑）立即取消可能还在等待的超时自动续跑，避免同一张卡同时起两个会话。
    if (!autoContinuation) clearContinuationTimer(previous, true)
    requireSessionsService()
    if (!RERUNNABLE_STATUSES.includes(previous.status)) {
      throw new Error('当前状态「' + previous.status + '」不能重跑；可重跑状态：' + RERUNNABLE_STATUSES.join(' / '))
    }
    const { task, project, backend } = await resolveTask(previous.taskId)
    if (autoContinuation && previous.autoContinuationCanceled === true) {
      throw new Error('超时自动续跑已被人工取消')
    }
    if (task.status === 'done' || task.status === 'canceled') {
      throw new Error('卡片 ' + (task.identifier ?? task.id) + ' 当前是 ' + task.status + '，不能重跑')
    }
    const runningLabels = runningWorkerLabelsOf(task)
    if (runningLabels.length > 0) {
      throw new Error('卡片 ' + (task.identifier ?? task.id) + ' 带运行中标签（' + runningLabels.join('、') + '），看板 worker / orchestrator 可能正在处理；小宝不重复派单。等它结束或清掉运行标签后再重跑。')
    }
    const cwd = resolveCwd({ cwd: overrides.cwd ?? previous.cwd }, project)
    const timeoutMs = Math.min(overrides.timeoutMs ?? resolveTimeoutMs(args, previous.timeoutMs), MAX_TIMEOUT_MS)
    const mode = overrides.mode ?? previous.mode
    const wipLimit = Math.max(1, Number(cfg?.wipLimit) || 2)
    if (activeWorkerCountForProject(task.projectId ?? project?.id ?? null, task.id) >= wipLimit) {
      throw new Error('项目「' + (project?.name ?? task.projectId ?? '未知') + '」已有 ' + wipLimit + ' 个在执行的标准模式子任务（wipLimit=' + wipLimit + '）；先等它们结束或暂停再重跑')
    }
    const note = String(args?.note ?? args?.text ?? args?.correction ?? '').trim()
    if (note !== '') {
      previous.corrections.push({ at: Date.now(), text: note, delivered: 'queued-for-rerun' })
      await cardComment(previous, renderCorrectionComment(previous, note))
    }
    const attempt = (Number(previous.attempt) || 0) + 1
    // 先取得用户对最新简报的宿主确认（或命中审批账本），再创建新运行记录。
    const probe = { taskId: task.id, taskIdentifier: task.identifier ?? task.id, taskTitle: String(task.title ?? ''), brief: null, briefStatus: 'missing', briefWarning: null, warnings: [] }
    const foundBrief = await refreshBrief(probe, { task, backend })
    await ensureBriefApproved(probe, foundBrief, exec)
    const run = newRunRecord({
      task,
      project,
      cwd,
      timeoutMs,
      attempt,
      timeoutContinuations: autoContinuation ? (Number(previous.timeoutContinuations) || 0) + 1 : 0,
      autoReview: args?.autoReview !== undefined ? args.autoReview !== false : previous.autoReview !== false && cfg?.subtaskAutoReview !== false,
    })
    run.mode = mode
    run.preset = mode
    run.previousRunId = previous.runId
    run.brief = probe.brief
    run.briefStatus = probe.briefStatus
    run.briefWarning = probe.briefWarning
    if (run.briefWarning) pushWarningOnce(run, run.briefWarning)
    if (autoContinuation) run.autoContinuedFrom = previous.runId
    previous.supersededBy = run.runId
    persistence.schedulePersist()
    const extra = String(args?.prompt ?? args?.instruction ?? '').trim()
    const prompt = buildWorkerPrompt({
      task,
      project,
      cwd,
      runId: run.runId,
      attempt: run.attempt,
      extra,
      corrections: previous.corrections,
      previous,
      brief: run.brief,
      timeoutMs,
      timeoutContinuation: autoContinuation ? { number: run.timeoutContinuations, max: timeoutContinueSettings().max } : null,
    })
    await launchWorker(run, prompt)
    return { ok: true, action: args?.action === 'start' ? 'start' : 'rerun', run: summarize(run), previousRunId: previous.runId, autoContinuation, summary: (autoContinuation ? '超时后自动续跑' : '已重跑') + '标准模式子任务 ' + run.runId + '（' + (task.identifier ?? task.id) + ' · attempt ' + run.attempt + ' · 超时 ' + formatDuration(timeoutMs) + '）' }
  }

  async function rerun(args, exec = null) {
    const previous = findRun(args)
    return rerunRun(previous, args, {}, exec)
  }

  function status(args) {
    pruneArchivedRuns()
    const archive = archiveOverview()
    const runId = typeof args?.runId === 'string' ? args.runId.trim() : ''
    const taskRef = typeof args?.task === 'string' ? args.task.trim() : ''
    if (runId !== '' || taskRef !== '') {
      const run = findRun(args)
      return { ok: true, action: 'status', run: summarize(run), archive }
    }
    const list = Array.from(runs.values())
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, 30)
      .map((run) => summarize(run))
    const archivedText = archive.count > 0
      ? '；已归档 ' + archive.count + ' 条（最近 ' + (archive.lastArchivedAt ?? '时间未知') + '）'
      : ''
    return { ok: true, action: 'status', runs: list, archive, summary: '当前共记录 ' + runs.size + ' 个子任务运行' + archivedText }
  }

  function output(args) {
    const run = findRun(args)
    const tail = Math.min(50, Math.max(1, Number(args?.tail) || 8))
    const liveDigest = run.sessionId !== null ? digestTranscript(getEvents(run.sessionId)) : null
    const digest = liveDigest !== null && liveDigest.texts.length > 0
      ? mergeDigest(run.workerDigest, liveDigest)
      : (run.workerDigest ?? liveDigest ?? digestTranscript([]))
    const reviewText = run.review?.text ?? ''
    const reviewDigest = run.review?.sessionId ? digestTranscript(getEvents(run.review.sessionId)) : null
    return {
      ok: true,
      action: 'output',
      run: summarize(run),
      output: digest.finalText ?? run.output ?? '',
      recentTexts: (digest.texts ?? []).slice(-tail),
      toolCalls: (digest.toolCalls ?? []).slice(-tail),
      toolErrors: digest.toolErrors ?? [],
      files: digest.files ?? [],
      commands: digest.commands ?? [],
      turnEndReason: digest.turnEndReason ?? null,
      reviewText: reviewDigest?.finalText || reviewText,
      liveProgress: run.liveProgress ?? null,
      scope: publicScope(run.scope),
      archive: archiveOverview(),
    }
  }

  async function correct(args) {
    const run = findRun(args)
    const text = String(args?.text ?? args?.comment ?? args?.note ?? '').trim()
    if (text === '') throw new Error('纠正内容 text 为空：请写清跑偏在哪里、要改成什么')
    if (run.status === 'passed' || run.status === 'accepted') {
      throw new Error('该子任务已通过验收（' + run.status + '），不再追加纠正；如确需返工请先重开卡片')
    }
    let delivered = 'queued'
    if (run.status === 'running' && run.handle?.agent?.steer) {
      try {
        run.handle.agent.steer({
          id: randomUUID(),
          role: 'user',
          content: [{ type: 'text', text: '【小宝纠正】' + text }],
          source: { kind: 'user' },
        })
        delivered = 'steered'
      } catch (error) {
        run.warnings.push('实时纠正送达失败：' + errMsg(error))
        delivered = 'queued'
      }
    }
    addCorrection(run, text, delivered)
    const commented = await cardComment(run, renderCorrectionComment(run, text))
    const message = delivered === 'steered'
      ? '纠正已追加到卡片评论，并实时 steer 给正在运行的子任务'
      : '纠正已追加到卡片评论并记入队列（当前 status=' + run.status + '，重跑时会带入）'
    return { ok: true, action: 'correct', delivered, commented, run: summarize(run), summary: message }
  }

  async function pause(args) {
    const run = findRun(args)
    const reason = String(args?.reason ?? args?.text ?? '').trim()
    if (run.status === 'paused' || run.status === 'timed_out') {
      const hadPending = run.status === 'timed_out' && clearContinuationTimer(run, true)
      if (hadPending) {
        persistence.schedulePersist()
        return { ok: true, action: 'pause', canceledAutoContinue: true, run: summarize(run), summary: '已取消子任务 ' + run.runId + ' 等待中的超时自动续跑（保持 timed_out，可人工 rerun）' + (reason !== '' ? '：' + reason : '') }
      }
      return { ok: true, action: 'pause', already: true, run: summarize(run), summary: '子任务已处于 ' + run.status + ' 状态' }
    }
    if (run.status !== 'running' && run.status !== 'reviewing' && run.status !== 'starting') {
      throw new Error('当前状态「' + run.status + '」不能暂停；只有执行中或审核中的子任务可暂停')
    }
    run.statusBeforePause = run.status
    const wasReviewing = run.status === 'reviewing'
    run.status = 'paused'
    run.endedAt = Date.now()
    run.error = reason !== '' ? '小宝暂停：' + reason : '小宝暂停了子任务'
    if (wasReviewing) {
      clearReviewTimer(run)
      if (run.review !== undefined && run.review !== null) {
        run.review.error = run.error
        run.review.finishedAt = Date.now()
      }
      const cancelError = cancelAgent(run.review?.handle, '小宝暂停审核：' + (reason || '手动暂停'))
      if (cancelError !== null) run.warnings.push('审核取消失败：' + cancelError)
      disposeReviewHandle(run)
      await cardComment(run, renderPauseComment(run, reason === '' ? '独立审核阶段被小宝暂停' : reason))
      return { ok: true, action: 'pause', run: summarize(run), summary: '已暂停独立审核会话（' + run.runId + '）' }
    }
    clearWorkerTimer(run)
    const cancelError = cancelAgent(run.handle, '小宝暂停子任务：' + (reason || '手动暂停'))
    if (cancelError !== null) run.warnings.push('取消失败：' + cancelError)
    const digest = digestTranscript(getEvents(run.sessionId))
    run.workerDigest = mergeDigest(run.workerDigest, digest)
    run.liveProgress = deriveLiveProgress(digest, getEvents(run.sessionId), run.liveProgress)
    if (digest.finalText !== '') run.output = digest.finalText
    disposeWorkerHandle(run)
    await cardComment(run, renderPauseComment(run, reason))
    return { ok: true, action: 'pause', run: summarize(run), summary: '已暂停子任务 ' + run.runId + '（' + (run.taskIdentifier ?? run.taskId) + '）' }
  }

  async function deleteRun(args) {
    const run = findRun(args)
    const active = run.status === 'starting' || run.status === 'running' || run.status === 'reviewing'
    if (active || run.handle !== null && run.handle !== undefined || run.review?.handle !== null && run.review?.handle !== undefined) {
      throw new Error('子任务正在执行或审核中（status=' + run.status + '），不能删除记录；请先暂停，再删除')
    }
    // 只删小宝面板里的运行记录：不取消/回退任务卡状态，不删工作目录文件，也不动卡片评论。
    // 改链：指向被删记录的 supersededBy / previousRunId 改接，避免旧记录重跑时引用不存在的运行。
    for (const other of runs.values()) {
      if (other.runId === run.runId) continue
      if (other.supersededBy === run.runId) other.supersededBy = run.supersededBy ?? null
      if (other.previousRunId === run.runId) other.previousRunId = run.previousRunId ?? null
    }
    const history = runsByTask.get(run.taskId)
    if (Array.isArray(history)) {
      const remaining = history.filter((id) => id !== run.runId)
      if (remaining.length > 0) runsByTask.set(run.taskId, remaining)
      else runsByTask.delete(run.taskId)
    }
    clearWorkerTimer(run)
    clearContinuationTimer(run)
    clearReviewTimer(run)
    emitted.delete(run.runId)
    runs.delete(run.runId)
    persistence.schedulePersist()
    await persistence.flush()
    return {
      ok: true,
      action: 'delete',
      deletedRunId: run.runId,
      taskIdentifier: run.taskIdentifier ?? run.taskId,
      cardStatus: run.cardStatus ?? null,
      summary: '已删除子任务记录 ' + run.runId + '（' + (run.taskIdentifier ?? run.taskId) + ' · attempt ' + run.attempt + '）；只删小宝面板记录，未改变任务卡和工作目录',
    }
  }

  async function review(args, exec = null) {
    const run = findRun(args)
    let timeoutMs = defaultReviewTimeoutMs
    const rawSeconds = args?.reviewTimeoutSeconds
    if (rawSeconds !== undefined && rawSeconds !== null && String(rawSeconds).trim() !== '') {
      const seconds = Number(rawSeconds)
      if (!Number.isFinite(seconds) || seconds <= 0) throw new Error('reviewTimeoutSeconds 必须是正数')
      timeoutMs = Math.min(Math.round(seconds * 1000), MAX_REVIEW_TIMEOUT_MS)
    }
    await startReview(run, { auto: false, timeoutMs, exec })
    return { ok: true, action: 'review', run: summarize(run), summary: '已由独立审核会话接管审核 ' + run.runId + '（review session ' + run.review?.sessionId + '）' }
  }

  function buildAcceptanceDetail(run) {
    const lines = []
    lines.push('卡片：' + (run.taskIdentifier ?? run.taskId) + ' · ' + truncate(run.taskTitle ?? '', 200))
    lines.push('运行：' + run.runId + ' · attempt ' + run.attempt)
    lines.push('此操作会把卡片移入 done；只有你选择「确认验收」才会执行。')
    lines.push('')
    const verdict = run.review?.verdict ?? null
    lines.push('【独立审核结论】' + (verdict ?? '尚未审核') + (run.review?.error ? '（' + truncate(String(run.review.error), 300) + '）' : ''))
    let scopeText = '未记录'
    if (run.scope !== null && run.scope !== undefined) {
      if (run.scope.ok) scopeText = '通过'
      else if (run.scope.status === 'unverified') scopeText = '未核实' + (run.scope.message ? '：' + truncate(String(run.scope.message), 300) : '')
      else scopeText = '越界拦截' + (run.scope.message ? '：' + truncate(String(run.scope.message), 300) : '')
    }
    lines.push('【范围护栏】' + scopeText)
    if (verdict !== 'pass' || !run.scope?.ok) {
      lines.push('注意：独立审核或范围护栏尚未通过；选择「确认验收」表示你已查看上述风险并决定接受交付。')
    }
    const report = String(run.workerDigest?.finalText ?? run.output ?? '').trim()
    lines.push('')
    lines.push('【执行者最后汇报】')
    lines.push(report === '' ? '（无）' : truncate(report, 1600))
    return lines.join('\n')
  }

  async function accept(args, exec = null) {
    const run = findRun(args)
    if (run.status === 'accepted') {
      return { ok: true, action: 'accept', already: true, run: summarize(run), summary: '该子任务此前已由用户在宿主确认卡中确认验收' }
    }
    if (run.status === 'reviewing') {
      throw new Error('独立审核会话正在进行中（review session ' + (run.review?.sessionId ?? '') + '）；等审核给出结论后再处理')
    }
    if (!ACCEPTABLE_STATUSES.includes(run.status)) {
      throw new Error('当前状态「' + run.status + '」不能做交付验收：需要执行子任务已成功结束（awaiting_review / changes_requested / review_error / scope_unverified / passed）')
    }
    const statusBefore = run.status
    const request = {
      questions: [{
        id: 'accept_delivery',
        header: '确认交付验收',
        question: '是否确认验收子任务 ' + (run.taskIdentifier ?? run.taskId) + ' 的交付并移入 done？',
        detail: buildAcceptanceDetail(run),
        options: [
          { label: '确认验收', description: '接受交付并把卡片移入 done' },
          { label: '暂不验收', description: '保持当前状态，卡片不移动' },
        ],
      }],
    }
    let answer
    try {
      answer = await askHostUser(request, exec)
    } catch (error) {
      throw new Error('交付验收未确认：' + errMsg(error))
    }
    const labels = selectedLabelsOf(answer)
    if (!labels.includes('确认验收')) {
      throw new Error(answer?.pending === true
        ? '等待用户确认验收超时，子任务保持 ' + run.status + '，卡片未移动'
        : '用户未确认验收，子任务保持 ' + run.status + '，卡片未移动')
    }
    if (run.status !== statusBefore) {
      throw new Error('等待确认期间状态已从「' + statusBefore + '」变为「' + run.status + '」，未执行验收；请重新查看后再操作')
    }
    const auth = {
      confirmedBy: 'host-userQuestions',
      confirmedAt: Date.now(),
      statusBefore,
      reviewVerdictBefore: run.review?.verdict ?? null,
      scopeStatusBefore: run.scope?.status ?? null,
      sessionId: typeof exec?.agent?.id === 'string' ? exec.agent.id : null,
    }
    run.acceptance = auth
    run.status = 'accepted'
    run.error = null
    run.endedAt = run.endedAt ?? Date.now()
    await cardComment(run, renderAcceptComment(run, auth))
    await cardMove(run, 'done')
    persistence.schedulePersist()
    return { ok: true, action: 'accept', run: summarize(run), summary: '用户已在宿主确认卡中确认交付验收，卡片 ' + (run.taskIdentifier ?? run.taskId) + ' 移入 done' }
  }

  async function action(args, { exec = null } = {}) {
    const kind = String(args?.action ?? '').trim().toLowerCase()
    try {
      switch (kind) {
        case 'start': return await start(args, exec)
        case 'status': return await status(args)
        case 'output': return await output(args)
        case 'correct': return await correct(args)
        case 'pause': return await pause(args)
        case 'delete': return await deleteRun(args)
        case 'rerun': return await rerun(args, exec)
        case 'review': return await review(args, exec)
        case 'accept': return await accept(args, exec)
        default:
          throw new Error('未知 action「' + String(args?.action ?? '') + '」；支持：start / status / output / correct / pause / delete / rerun / review / accept')
      }
    } finally {
      if (!disposed) emitTransitions()
    }
  }

  async function dispose() {
    if (disposed) return persistence.flush()
    disposed = true
    clearInterval(pollTimer)
    try {
      untrackSessionEvents?.()
    } catch {
      // 解绑失败不影响退出清理
    }
    trackedEvents.clear()
    for (const run of runs.values()) {
      clearWorkerTimer(run)
      clearReviewTimer(run)
      // 等待中的自动续跑不随卸载取消：保留到期时间，重载后由 resumePersistedAutoContinuations 恢复。
      clearContinuationTimer(run)
      if (run.handle !== null && run.handle !== undefined) {
        cancelAgent(run.handle, '小宝插件卸载/重载')
        disposeHandleOf(run.handle)
        run.handle = null
      }
      if (run.review?.handle !== null && run.review?.handle !== undefined) {
        cancelAgent(run.review.handle, '小宝插件卸载/重载')
        disposeHandleOf(run.review.handle)
        run.review.handle = null
      }
      run.deadlineAt = null
      if (run.status === 'running' || run.status === 'reviewing') run.status = 'paused'
    }
    continuationTimers.clear()
    // 等待已在途的落盘完成；注意这里不调用 emitTransitions，避免把「卸载暂停」当成需要推送的提醒。
    await persistence.flush()
  }

  return {
    action,
    dispose,
    summarize,
    persistenceStatus: () => persistence.persistenceStatus(),
    approvalStorageStatus: () => briefLedger.storageStatus(),
    _runs: runs,
  }
}

export const __test__ = {
  MARKER,
  renderResultComment,
  renderPauseComment,
  renderTimeoutComment,
  renderCorrectionComment,
  renderReviewComment,
  renderReviewErrorComment,
  renderAcceptComment,
  buildWorkerPrompt,
  buildReviewerPrompt,
  resolveTimeoutMs,
  normalizeMode,
  RERUNNABLE_STATUSES,
  ACCEPTABLE_STATUSES,
}
