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
 *   accept  → 仅当用户明确授权小宝做交付验收时可用（需 authorizedByUser + 原话）
 *
 * 审核闭环的硬约束：
 *   - 通过（卡片移入 done）只有两条路：独立审核会话判定 PASS，或用户明确授权后的 accept。
 *   - 执行会话自己的输出绝不当作审核结论；审核会话 id 与执行会话 id 必须不同。
 */

import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { resolve as resolvePath } from 'node:path'

import { resolveBackend } from './backend.mjs'
import {
  ACCEPTABLE_STATUSES,
  ACTIVE_STATUSES,
  DEFAULT_REVIEW_TIMEOUT_MINUTES,
  DEFAULT_TIMEOUT_MINUTES,
  MARKER,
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
  renderAcceptComment,
  renderCorrectionComment,
  renderPauseComment,
  renderResultComment,
  renderReviewComment,
  renderReviewErrorComment,
  renderSubtaskResult,
  renderTimeoutComment,
  resolveTimeoutMs,
  runningWorkerLabelsOf,
  summarizeArgs,
  truncate,
} from './subtask-render.mjs'
import { createRunPersistence, loadPersistedRuns } from './subtask-store.mjs'

export * from './subtask-render.mjs'
export const MAX_PERSISTED_RUNS = 50

/**
 * @param {object} options
 * @param {object} options.ctx       Cordis context（用于读取 agents / agentPresets / sessions 服务）
 * @param {object} options.cfg       dsh-bao 配置（apiBase / backend / wipLimit 等）
 * @param {() => object} [options.getAgentOptions] 默认模型选择（与小宝汇报会话共用）
 * @param {(change: object) => void} [options.onChange] 运行状态变化回调（starting 之后的每次跳变；用于 IM 通知）
 * @param {string} [options.storageFile] 运行记录落盘路径（JSON）；设置后重启/重载可恢复「中断」的运行
 */
export function createSubtaskManager({ ctx, cfg, getAgentOptions, onChange, storageFile }) {
  const runs = new Map()
  const runsByTask = new Map()
  let disposed = false
  let polling = false
  const emitted = new Map()
  const pollMs = Math.max(10, Number(cfg?.subtaskPollMs) || 1000)
  const defaultReviewTimeoutMs = (() => {
    const configuredMs = Number(cfg?.subtaskReviewTimeoutMs)
    if (Number.isFinite(configuredMs) && configuredMs > 0) return Math.min(configuredMs, MAX_REVIEW_TIMEOUT_MS)
    const minutes = Number(cfg?.subtaskReviewTimeoutMinutes)
    if (Number.isFinite(minutes) && minutes > 0) return Math.min(minutes * 60 * 1000, MAX_REVIEW_TIMEOUT_MS)
    return DEFAULT_REVIEW_TIMEOUT_MINUTES * 60 * 1000
  })()

  // 先同步读回上次落盘的运行记录（含中断恢复），再开始产生新状态变化；运行中记录不重发通知。
  loadPersistedRuns(storageFile, { runs, runsByTask, emitted, defaultReviewTimeoutMs })
  const persistence = createRunPersistence(storageFile, runs)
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
      })
    }
    if (changed) persistence.schedulePersist()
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

  function resolveCwd(args, project) {
    const requested = typeof args?.cwd === 'string' ? args.cwd.trim() : ''
    const raw = requested !== '' ? requested : String(project?.workspacePath ?? '').trim()
    if (raw === '') {
      throw new Error('缺少工作目录 cwd，且卡片所属项目没有 workspacePath；请显式传 cwd')
    }
    const cwd = resolvePath(raw)
    let stat
    try {
      stat = statSync(cwd)
    } catch {
      throw new Error('工作目录不存在或不可访问：' + cwd)
    }
    if (!stat.isDirectory()) throw new Error('工作目录不是文件夹：' + cwd)
    return cwd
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
      outputExcerpt: truncate(String(run.workerDigest?.finalText ?? run.output ?? ''), 1200),
      error: run.error ?? null,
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

  function newRunRecord({ task, project, cwd, timeoutMs, attempt, autoReview }) {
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
      mode: STANDARD_MODE,
      preset: STANDARD_MODE,
      timeoutMs,
      timeoutMinutes: Math.round((timeoutMs / 60000) * 100) / 100,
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
    run.status = 'timed_out'
    run.endedAt = Date.now()
    run.error = '超时：超过 ' + formatDuration(run.timeoutMs) + ' 未结束，已自动暂停'
    clearWorkerTimer(run)
    const cancelError = cancelAgent(run.handle, '小宝：子任务超时暂停')
    if (cancelError !== null) run.warnings.push('自动取消失败：' + cancelError)
    const digest = digestTranscript(getEvents(run.sessionId))
    run.workerDigest = mergeDigest(run.workerDigest, digest)
    if (digest.finalText !== '') run.output = digest.finalText
    disposeWorkerHandle(run)
    await cardComment(run, renderTimeoutComment(run, run.workerDigest ?? digest))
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
    const turnEnds = events.filter((event) => event?.type === 'turn/end')
    if (turnEnds.length <= run.observedWorkerTurnEnds) return
    run.observedWorkerTurnEnds = turnEnds.length
    if (run.status !== 'running') return
    await finishWorker(run, events, turnEnds[turnEnds.length - 1])
  }

  async function finishWorker(run, events, turnEndEvent) {
    clearWorkerTimer(run)
    const digest = digestTranscript(events)
    run.workerDigest = mergeDigest(run.workerDigest, digest)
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
      run.status = 'passed'
      run.error = null
      await cardComment(run, renderReviewComment(run, 'pass', digest.finalText))
      await cardMove(run, 'done')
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

  async function start(args) {
    requireSessionsService()
    const { task, project } = await resolveTask(args?.task)
    if (task.status === 'done' || task.status === 'canceled') {
      throw new Error('卡片 ' + (task.identifier ?? task.id) + ' 已经是 ' + task.status + '，不再启动子任务')
    }
    const mode = normalizeMode(args?.mode)
    const cwd = resolveCwd(args, project)
    const timeoutMs = resolveTimeoutMs(args, DEFAULT_TIMEOUT_MINUTES * 60 * 1000)
    const existing = latestRunForTask(task.id)
    if (existing !== null) {
      if (ACTIVE_STATUSES.includes(existing.status) || existing.status === 'reviewing') {
        throw new Error('这张卡已有进行中的子任务：' + existing.runId + '（status=' + existing.status + '）；先用 status/output 监管，必要时 pause 或 correct')
      }
      if (existing.status === 'passed' || existing.status === 'accepted') {
        throw new Error('这张卡的子任务已通过验收（' + existing.runId + '，status=' + existing.status + '）；如卡片被重新打开需返工，请先 reopen 卡片并确认后再用 rerun')
      }
      // 之前遗留 paused / timed_out / failed / changes_requested / review_error / awaiting_review：按重跑处理，带上历史上下文。
      return rerunRun(existing, args, { cwd, timeoutMs, mode })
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
    const run = newRunRecord({
      task,
      project,
      cwd,
      timeoutMs,
      attempt: 1,
      autoReview: args?.autoReview !== false && cfg?.subtaskAutoReview !== false,
    })
    run.preset = mode
    const prompt = buildWorkerPrompt({ task, project, cwd, runId: run.runId, attempt: run.attempt, extra, corrections: [], previous: null })
    try {
      await launchWorker(run, prompt)
    } catch (error) {
      // launchWorker 已把状态与评论写回；仍把错误抛给调用方。
      throw error
    }
    return { ok: true, action: 'start', run: summarize(run), summary: '已启动标准模式子任务 ' + run.runId + '（' + (task.identifier ?? task.id) + ' · attempt ' + run.attempt + ' · 超时 ' + formatDuration(timeoutMs) + '）' }
  }

  async function rerunRun(previous, args, overrides = {}) {
    requireSessionsService()
    if (!RERUNNABLE_STATUSES.includes(previous.status)) {
      throw new Error('当前状态「' + previous.status + '」不能重跑；可重跑状态：' + RERUNNABLE_STATUSES.join(' / '))
    }
    const { task, project } = await resolveTask(previous.taskId)
    if (task.status === 'done' || task.status === 'canceled') {
      throw new Error('卡片 ' + (task.identifier ?? task.id) + ' 当前是 ' + task.status + '，不能重跑')
    }
    const runningLabels = runningWorkerLabelsOf(task)
    if (runningLabels.length > 0) {
      throw new Error('卡片 ' + (task.identifier ?? task.id) + ' 带运行中标签（' + runningLabels.join('、') + '），看板 worker / orchestrator 可能正在处理；小宝不重复派单。等它结束或清掉运行标签后再重跑。')
    }
    const cwd = overrides.cwd ?? previous.cwd
    const timeoutMs = overrides.timeoutMs ?? resolveTimeoutMs(args, previous.timeoutMs)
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
    const run = newRunRecord({
      task,
      project,
      cwd,
      timeoutMs,
      attempt,
      autoReview: args?.autoReview !== undefined ? args.autoReview !== false : previous.autoReview !== false && cfg?.subtaskAutoReview !== false,
    })
    run.mode = mode
    run.preset = mode
    run.previousRunId = previous.runId
    previous.supersededBy = run.runId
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
    })
    await launchWorker(run, prompt)
    return { ok: true, action: args?.action === 'start' ? 'start' : 'rerun', run: summarize(run), previousRunId: previous.runId, summary: '已重跑标准模式子任务 ' + run.runId + '（' + (task.identifier ?? task.id) + ' · attempt ' + run.attempt + ' · 超时 ' + formatDuration(timeoutMs) + '）' }
  }

  async function rerun(args) {
    const previous = findRun(args)
    return rerunRun(previous, args)
  }

  function status(args) {
    const runId = typeof args?.runId === 'string' ? args.runId.trim() : ''
    const taskRef = typeof args?.task === 'string' ? args.task.trim() : ''
    if (runId !== '' || taskRef !== '') {
      const run = findRun(args)
      return { ok: true, action: 'status', run: summarize(run) }
    }
    const list = Array.from(runs.values())
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, 30)
      .map((run) => summarize(run))
    return { ok: true, action: 'status', runs: list, summary: '当前共记录 ' + runs.size + ' 个子任务运行' }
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
    if (digest.finalText !== '') run.output = digest.finalText
    disposeWorkerHandle(run)
    await cardComment(run, renderPauseComment(run, reason))
    return { ok: true, action: 'pause', run: summarize(run), summary: '已暂停子任务 ' + run.runId + '（' + (run.taskIdentifier ?? run.taskId) + '）' }
  }

  async function review(args) {
    const run = findRun(args)
    let timeoutMs = defaultReviewTimeoutMs
    const rawSeconds = args?.reviewTimeoutSeconds
    if (rawSeconds !== undefined && rawSeconds !== null && String(rawSeconds).trim() !== '') {
      const seconds = Number(rawSeconds)
      if (!Number.isFinite(seconds) || seconds <= 0) throw new Error('reviewTimeoutSeconds 必须是正数')
      timeoutMs = Math.min(Math.round(seconds * 1000), MAX_REVIEW_TIMEOUT_MS)
    }
    await startReview(run, { auto: false, timeoutMs })
    return { ok: true, action: 'review', run: summarize(run), summary: '已由独立审核会话接管审核 ' + run.runId + '（review session ' + run.review?.sessionId + '）' }
  }

  async function accept(args) {
    const run = findRun(args)
    if (run.status === 'accepted') {
      return { ok: true, action: 'accept', already: true, run: summarize(run), summary: '该子任务此前已按用户授权完成交付验收' }
    }
    const authorized = args?.authorizedByUser === true
    const authorization = String(args?.authorization ?? '').trim()
    if (!authorized || authorization === '') {
      throw new Error('交付验收必须由独立审核会话判定通过；若要让小宝做交付验收，必须由用户明确授权：传 authorizedByUser=true，并在 authorization 中原样引用用户授权的话')
    }
    if (run.status === 'reviewing') {
      throw new Error('独立审核会话正在进行中（review session ' + (run.review?.sessionId ?? '') + '）；等审核给出结论后再处理')
    }
    if (!ACCEPTABLE_STATUSES.includes(run.status)) {
      throw new Error('当前状态「' + run.status + '」不能做交付验收：需要执行子任务已成功结束（awaiting_review / changes_requested / review_error / passed）')
    }
    const auth = {
      authorizedByUser: true,
      authorization,
      acceptedAt: Date.now(),
      statusBefore: run.status,
      reviewVerdictBefore: run.review?.verdict ?? null,
    }
    run.acceptance = auth
    run.status = 'accepted'
    run.error = null
    run.endedAt = run.endedAt ?? Date.now()
    await cardComment(run, renderAcceptComment(run, auth))
    await cardMove(run, 'done')
    return { ok: true, action: 'accept', run: summarize(run), summary: '已按用户明确授权完成交付验收，卡片 ' + (run.taskIdentifier ?? run.taskId) + ' 移入 done' }
  }

  async function action(args) {
    const kind = String(args?.action ?? '').trim().toLowerCase()
    try {
      switch (kind) {
        case 'start': return await start(args)
        case 'status': return await status(args)
        case 'output': return await output(args)
        case 'correct': return await correct(args)
        case 'pause': return await pause(args)
        case 'rerun': return await rerun(args)
        case 'review': return await review(args)
        case 'accept': return await accept(args)
        default:
          throw new Error('未知 action「' + String(args?.action ?? '') + '」；支持：start / status / output / correct / pause / rerun / review / accept')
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
    // 等待已在途的落盘完成；注意这里不调用 emitTransitions，避免把「卸载暂停」当成需要推送的提醒。
    await persistence.flush()
  }

  return { action, dispose, summarize, _runs: runs }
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
