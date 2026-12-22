/**
 * 小宝子任务 · 运行记录落盘（v0.10.1 从 lib/subtask.mjs 拆出）
 *
 * 尽力而为的持久化：写失败/读失败都不影响状态机；写入用 tmp → rename 原子替换。
 * 重启后把原来处于 starting / running / reviewing 的运行标成 interrupted（保留最后已知状态与审核上下文），
 * 并且不重新触发状态变化通知。
 */
import { readFileSync } from 'node:fs'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

import { DEFAULT_REVIEW_TIMEOUT_MINUTES, DEFAULT_TIMEOUT_MINUTES, STANDARD_MODE, truncate } from './subtask-render.mjs'

export function serializeRun(run) {
    const review = run.review
    const clone = (value) => (value === null || value === undefined ? null : JSON.parse(JSON.stringify(value)))
    return {
      runId: run.runId,
      taskId: run.taskId,
      taskIdentifier: run.taskIdentifier,
      taskTitle: run.taskTitle,
      projectId: run.projectId ?? null,
      projectName: run.projectName ?? null,
      cwd: run.cwd,
      workspaceRoot: run.workspaceRoot ?? run.cwd,
      mode: run.mode,
      preset: run.preset,
      timeoutMs: run.timeoutMs,
      timeoutMinutes: run.timeoutMinutes,
      timeoutContinuations: Number(run.timeoutContinuations) || 0,
      autoContinuedFrom: run.autoContinuedFrom ?? null,
      autoContinuationCanceled: run.autoContinuationCanceled === true,
      autoContinuationDueAt: Number.isFinite(run.autoContinuationDueAt) ? run.autoContinuationDueAt : null,
      attempt: run.attempt,
      autoReview: run.autoReview === true,
      createdAt: run.createdAt,
      startedAt: run.startedAt ?? null,
      deadlineAt: run.deadlineAt ?? null,
      endedAt: run.endedAt ?? null,
      status: run.status,
      sessionId: run.sessionId ?? null,
      observedWorkerTurnEnds: run.observedWorkerTurnEnds ?? 0,
      observedReviewTurnEnds: run.observedReviewTurnEnds ?? 0,
      output: truncate(String(run.output ?? ''), 6000),
      workerDigest: run.workerDigest === null || run.workerDigest === undefined ? null : JSON.parse(JSON.stringify(run.workerDigest)),
      brief: clone(run.brief),
      briefStatus: run.briefStatus ?? (run.brief ? 'approved' : 'missing'),
      briefWarning: run.briefWarning ?? null,
      liveProgress: clone(run.liveProgress),
      lastProgressCommentAt: Number.isFinite(run.lastProgressCommentAt) ? run.lastProgressCommentAt : 0,
      lastProgressCommentSig: run.lastProgressCommentSig ?? null,
      progressComments: Number.isFinite(run.progressComments) ? run.progressComments : 0,
      scope: clone(run.scope),
      corrections: Array.isArray(run.corrections) ? run.corrections.map((item) => ({ at: item.at, text: String(item.text ?? ''), delivered: item.delivered ?? null })) : [],
      acceptance: run.acceptance ?? null,
      error: run.error ?? null,
      warnings: Array.isArray(run.warnings) ? run.warnings.slice(-8) : [],
      cardStatus: run.cardStatus ?? null,
      supersededBy: run.supersededBy ?? null,
      previousRunId: run.previousRunId ?? null,
      statusBeforePause: run.statusBeforePause ?? null,
      review: review === null || review === undefined ? null : {
        sessionId: review.sessionId ?? null,
        preset: review.preset ?? null,
        startedAt: review.startedAt ?? null,
        finishedAt: review.finishedAt ?? null,
        deadlineAt: review.deadlineAt ?? null,
        verdict: review.verdict ?? null,
        text: truncate(String(review.text ?? ''), 6000),
        error: review.error ?? null,
        auto: review.auto === true,
        timeoutMs: review.timeoutMs ?? null,
      },
    }
  }

/**
 * 给管理器用的落盘调度器：schedulePersist 不 await，按调用顺序串行写文件；
 * flush 返回当前在途写入链，供 dispose 等待。
 */
export function createRunPersistence(storageFile, runs) {
  let persistChain = Promise.resolve()
  function schedulePersist() {
    if (typeof storageFile !== 'string' || storageFile.trim() === '') return
    const file = storageFile
    let snapshot
    try {
      snapshot = JSON.stringify({ version: 1, savedAt: new Date().toISOString(), runs: Array.from(runs.values()).slice(-50).map(serializeRun) }, null, 2)
    } catch {
      return
    }
    persistChain = persistChain.then(async () => {
      try {
        await mkdir(dirname(file), { recursive: true })
        const tmp = file + '.tmp-' + process.pid
        await writeFile(tmp, snapshot, 'utf8')
        await rename(tmp, file)
      } catch {
        // 运行记录持久化是尽力而为；写失败不影响状态机与通知。
      }
    })
  }
  function flush() {
    return persistChain
  }
  return { schedulePersist, flush }
}

/**
 * 同步读取上次落盘的运行记录并重建到传入的 Map 中。
 * 原状态为 starting / running / reviewing 的记录会变成 interrupted（带原因、可重跑），
 * 恢复出来的记录写入 emitted（按恢复后的状态）以免重启后误发状态变化通知。
 */
export function loadPersistedRuns(storageFile, { runs, runsByTask, emitted, defaultReviewTimeoutMs }) {
    if (typeof storageFile !== 'string' || storageFile.trim() === '') return
    let parsed
    try {
      parsed = JSON.parse(readFileSync(storageFile, 'utf8'))
    } catch {
      return
    }
    const saved = Array.isArray(parsed?.runs) ? parsed.runs : []
    for (const record of saved.slice(-50)) {
      if (record === null || typeof record !== 'object') continue
      if (typeof record.runId !== 'string' || record.runId === '' || typeof record.taskId !== 'string' || record.taskId === '') continue
      if (runs.has(record.runId)) continue
      const wasStatus = typeof record.status === 'string' && record.status !== '' ? record.status : 'paused'
      const active = wasStatus === 'starting' || wasStatus === 'running' || wasStatus === 'reviewing'
      const status = active ? 'interrupted' : wasStatus
      const reviewSaved = record.review !== null && typeof record.review === 'object' ? record.review : null
      const run = {
        runId: record.runId,
        taskId: record.taskId,
        taskIdentifier: record.taskIdentifier ?? record.taskId,
        taskTitle: String(record.taskTitle ?? ''),
        taskDescription: '',
        workerPromptCard: '',
        projectId: record.projectId ?? null,
          projectName: record.projectName ?? null,
          cwd: String(record.cwd ?? ''),
          workspaceRoot: typeof record.workspaceRoot === 'string' && record.workspaceRoot.trim() !== '' ? record.workspaceRoot : String(record.cwd ?? ''),
        mode: record.mode === STANDARD_MODE ? record.mode : STANDARD_MODE,
        preset: record.preset ?? record.mode ?? STANDARD_MODE,
        timeoutMs: Number.isFinite(record.timeoutMs) && record.timeoutMs > 0 ? record.timeoutMs : DEFAULT_TIMEOUT_MINUTES * 60 * 1000,
        timeoutMinutes: Number.isFinite(record.timeoutMinutes) ? record.timeoutMinutes : DEFAULT_TIMEOUT_MINUTES,
        timeoutContinuations: Number.isFinite(record.timeoutContinuations) && record.timeoutContinuations >= 0 ? Math.floor(record.timeoutContinuations) : 0,
        autoContinuedFrom: typeof record.autoContinuedFrom === 'string' && record.autoContinuedFrom !== '' ? record.autoContinuedFrom : null,
        autoContinuationCanceled: record.autoContinuationCanceled === true,
        autoContinuationDueAt: Number.isFinite(record.autoContinuationDueAt) && record.autoContinuationDueAt > 0 ? record.autoContinuationDueAt : null,
        attempt: Number.isFinite(record.attempt) && record.attempt > 0 ? record.attempt : 1,
        autoReview: record.autoReview !== false,
        createdAt: Number.isFinite(record.createdAt) ? record.createdAt : Date.now(),
        startedAt: Number.isFinite(record.startedAt) ? record.startedAt : null,
        deadlineAt: null,
        endedAt: Number.isFinite(record.endedAt) ? record.endedAt : (active ? Date.now() : null),
        status,
        sessionId: typeof record.sessionId === 'string' ? record.sessionId : null,
        handle: null,
        timer: null,
        reviewTimer: null,
        review: reviewSaved === null ? null : {
          sessionId: reviewSaved.sessionId ?? null,
          preset: reviewSaved.preset ?? null,
          handle: null,
          startedAt: reviewSaved.startedAt ?? null,
          finishedAt: reviewSaved.finishedAt ?? (active ? Date.now() : null),
          deadlineAt: null,
          verdict: reviewSaved.verdict ?? null,
          text: String(reviewSaved.text ?? ''),
          error: reviewSaved.error ?? (active && reviewSaved.verdict === null ? '执行被中断（插件重载 / DSH 重启或崩溃），审核未完成' : null),
          auto: reviewSaved.auto === true,
          timeoutMs: reviewSaved.timeoutMs ?? defaultReviewTimeoutMs,
        },
        observedWorkerTurnEnds: Number.isFinite(record.observedWorkerTurnEnds) ? record.observedWorkerTurnEnds : 0,
        observedReviewTurnEnds: Number.isFinite(record.observedReviewTurnEnds) ? record.observedReviewTurnEnds : 0,
          output: String(record.output ?? ''),
          workerDigest: record.workerDigest !== null && typeof record.workerDigest === 'object' ? record.workerDigest : null,
          brief: record.brief !== null && typeof record.brief === 'object' ? record.brief : null,
          briefStatus: typeof record.briefStatus === 'string' && record.briefStatus !== '' ? record.briefStatus : (record.brief !== null && typeof record.brief === 'object' ? 'approved' : 'missing'),
          briefWarning: typeof record.briefWarning === 'string' ? record.briefWarning : null,
          liveProgress: record.liveProgress !== null && typeof record.liveProgress === 'object' ? record.liveProgress : null,
          lastProgressCommentAt: Number.isFinite(record.lastProgressCommentAt) ? record.lastProgressCommentAt : 0,
          lastProgressCommentSig: typeof record.lastProgressCommentSig === 'string' ? record.lastProgressCommentSig : null,
          progressComments: Number.isFinite(record.progressComments) ? record.progressComments : 0,
          scope: record.scope !== null && typeof record.scope === 'object' ? record.scope : null,
          corrections: Array.isArray(record.corrections) ? record.corrections.filter((item) => item !== null && typeof item === 'object').map((item) => ({ at: Number.isFinite(item.at) ? item.at : 0, text: String(item.text ?? ''), delivered: item.delivered ?? null })) : [],
        acceptance: record.acceptance ?? null,
        error: active ? '执行被中断（插件重载 / DSH 重启或崩溃），最后状态：' + wasStatus : (record.error ?? null),
        warnings: Array.isArray(record.warnings) ? record.warnings.slice(-8) : [],
        cardStatus: record.cardStatus ?? null,
        supersededBy: record.supersededBy ?? null,
        previousRunId: record.previousRunId ?? null,
        statusBeforePause: record.statusBeforePause ?? null,
      }
      runs.set(run.runId, run)
      const list = runsByTask.get(run.taskId) ?? []
      list.push(run.runId)
      runsByTask.set(run.taskId, list)
      // 恢复出来的记录只作为历史呈现，不触发「状态变化」通知。
      emitted.set(run.runId, run.status)
    }
  }
