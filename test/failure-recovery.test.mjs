import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import {
  buildContinuationPrompt,
  classifyTurnFailure,
  createFailureRecoveryManager,
} from '../lib/failure-recovery.mjs'

const REAL_PI_ERROR = {
  kind: 'error',
  error: {
    code: 'PI_AI_ERROR',
    message: JSON.stringify({
      type: 'error',
      error: {
        type: 'server_error',
        code: 'stream_error',
        message: '[acp-proxy: the turn degenerated again after the continuation nudge]',
      },
    }),
  },
}

const CONTEXT_OVERFLOW = {
  kind: 'error',
  error: {
    code: 'PI_AI_ERROR',
    message: JSON.stringify({
      type: 'error',
      error: { type: 'invalid_request_error', code: 'context_length_exceeded', message: 'prompt is too long' },
    }),
  },
}

function tempStorageFile() {
  return join(mkdtempSync(join(tmpdir(), 'dsh-bao-recovery-')), 'failure-recovery.json')
}

function makeHarness(options = {}) {
  const handlers = new Map()
  const calls = []
  const controller = options.noController === true
    ? undefined
    : {
        prompt: async (request, signal) => {
          calls.push({ request, signal })
          if (typeof options.prompt === 'function') return options.prompt(request, signal)
          return { accepted: true }
        },
      }
  let agentStatus = options.agentStatus ?? 'idle'
  const ctx = {
    on(type, handler) {
      handlers.set(type, handler)
      return () => handlers.delete(type)
    },
    get(name) {
      if (name === 'sessionController') return controller
      if (name === 'agents') return { get: () => ({ agent: { status: agentStatus } }) }
      return undefined
    },
  }
  return {
    ctx,
    calls,
    emit(session, event) {
      const handler = handlers.get('session/event')
      if (typeof handler === 'function') return handler(session, event)
      return undefined
    },
    handlerCount: () => handlers.size,
    setAgentStatus(status) { agentStatus = status },
  }
}

async function waitFor(predicate, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (predicate()) return
    if (Date.now() >= deadline) break
    await delay(5)
  }
  assert.ok(predicate(), '等待条件超时')
}

const SESSION = { id: 'session-1', title: '测试会话' }

function turnEnd(reason) {
  return { type: 'turn/end', data: { turn: 1, reason } }
}

function userMessage(rpcId) {
  return {
    type: 'user/message',
    data: {
      role: 'user',
      content: [{ type: 'text', text: '请继续' }],
      source: { kind: 'user', rpcId },
    },
  }
}

test('classifyTurnFailure：真实 PI_AI_ERROR 退化错误可续跑；中止/上下文超限/非白名单错误不续跑', () => {
  const real = classifyTurnFailure(REAL_PI_ERROR)
  assert.equal(real.recoverable, true)
  assert.equal(real.transient, true)
  assert.equal(real.aborted, false)
  assert.equal(real.code, 'PI_AI_ERROR')
  assert.match(real.message, /acp-proxy: the turn degenerated again/)

  const aborted = classifyTurnFailure({ kind: 'aborted', reason: '用户停止' })
  assert.equal(aborted.recoverable, false)
  assert.equal(aborted.aborted, true)
  assert.equal(aborted.code, 'ABORTED')

  assert.equal(classifyTurnFailure({ kind: 'completed' }).recoverable, false)
  assert.equal(classifyTurnFailure({ kind: 'max-tokens' }).recoverable, false)
  assert.equal(classifyTurnFailure(null).recoverable, false)

  const overflow = classifyTurnFailure(CONTEXT_OVERFLOW)
  assert.equal(overflow.recoverable, false)
  assert.equal(overflow.code, 'PI_AI_ERROR')

  const deferred = classifyTurnFailure({
    kind: 'error',
    error: { code: 'PI_AI_ERROR', message: 'deferred response not supported' },
  })
  assert.equal(deferred.recoverable, false)

  for (const code of ['RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT', 'STREAM_CLOSED', 'EMPTY_RESPONSE']) {
    assert.equal(classifyTurnFailure({ kind: 'error', error: { code, message: 'x' } }).recoverable, true, code)
  }
  for (const code of ['AUTH', 'INVALID_REQUEST', 'CONTEXT_WINDOW_EXCEEDED', 'QUOTA_EXCEEDED', 'INVALID_TOOL_ARGUMENTS', 'UNKNOWN']) {
    assert.equal(classifyTurnFailure({ kind: 'error', error: { code, message: 'x' } }).recoverable, false, code)
  }

  const leaked = classifyTurnFailure({
    kind: 'error',
    error: { code: 'SERVER', message: 'upstream failed token=sk-1234567890abcdef' },
  })
  assert.equal(leaked.recoverable, true)
  assert.equal(leaked.message.includes('sk-1234567890abcdef'), false)
  assert.match(leaked.message, /已隐去/)
})

test('buildContinuationPrompt：带次数和断点核对要求，并做脱敏与截断', () => {
  const prompt = buildContinuationPrompt({
    attempt: 2,
    maxAttempts: 3,
    lastFailure: { code: 'PI_AI_ERROR', message: 'stream_error ' + 'x'.repeat(600) },
  })
  assert.match(prompt, /第 2\/3 次/)
  assert.match(prompt, /断点继续/)
  assert.match(prompt, /不要重复已完成/)
  assert.match(prompt, /PI_AI_ERROR/)
  assert.ok(prompt.length < 700)
})

test('可恢复错误按计划续跑：注入同会话、识别自己的消息、完成后标记已恢复并落盘', async () => {
  const file = tempStorageFile()
  const harness = makeHarness()
  const manager = createFailureRecoveryManager({
    ctx: harness.ctx,
    cfg: { failureRecoveryMaxAttempts: 2 },
    storageFile: file,
    baseDelayMs: 20,
    maxDelayMs: 40,
  })
  try {
    harness.emit(SESSION, turnEnd(REAL_PI_ERROR))
    const first = manager.overview()
    assert.equal(first.sessions.length, 1)
    assert.equal(first.sessions[0].status, 'scheduled')
    assert.equal(first.sessions[0].attempts, 1)
    assert.equal(first.sessions[0].lastFailure.code, 'PI_AI_ERROR')
    assert.ok(first.sessions[0].nextRetryAt > Date.now() - 1000)

    await waitFor(() => harness.calls.length === 1)
    const call = harness.calls[0]
    assert.equal(call.request.sessionId, SESSION.id)
    assert.equal(call.request.mode, 'queue')
    assert.ok(typeof call.request.requestId === 'string' && call.request.requestId.length > 10)
    assert.equal(call.request.content.length, 1)
    assert.equal(call.request.content[0].type, 'text')
    assert.match(call.request.content[0].text, /第 1\/2 次/)
    assert.match(call.request.content[0].text, /断点继续/)
    assert.ok(call.signal instanceof AbortSignal)

    await waitFor(() => manager.overview().sessions[0].status === 'sent')
    // 宿主跟随回显我们注入的用户消息：source.kind='user' 且 rpcId 等于我们的 requestId，不能当成人工接管。
    harness.emit(SESSION, userMessage(call.request.requestId))
    assert.equal(manager.overview().sessions[0].status, 'running')
    assert.equal(manager.overview().sessions[0].attempts, 1)

    harness.emit(SESSION, turnEnd({ kind: 'completed' }))
    const done = manager.overview()
    assert.equal(done.sessions[0].status, 'recovered')
    assert.equal(done.sessions[0].attempts, 0)
    assert.equal(done.sessions[0].lastRecovery.attempt, 1)
    assert.equal(done.sessions[0].lastRecovery.requestId, call.request.requestId)

    await manager.flush()
    const saved = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(saved.version, 1)
    assert.equal(saved.sessions[SESSION.id].status, 'recovered')
    assert.equal(saved.sessions[SESSION.id].lastRecovery.requestId, call.request.requestId)
  } finally {
    await manager.dispose()
  }
  assert.equal(harness.handlerCount(), 0)
})

test('连续失败达到上限后转 exhausted 并停止，不再发第 3 次', async () => {
  const harness = makeHarness()
  const manager = createFailureRecoveryManager({
    ctx: harness.ctx,
    cfg: { failureRecoveryMaxAttempts: 2 },
    baseDelayMs: 8,
    maxDelayMs: 16,
  })
  try {
    harness.emit(SESSION, turnEnd(REAL_PI_ERROR))
    await waitFor(() => harness.calls.length === 1)
    await waitFor(() => manager.overview().sessions[0].status === 'sent')

    harness.emit(SESSION, turnEnd(REAL_PI_ERROR))
    assert.equal(manager.overview().sessions[0].attempts, 2)
    await waitFor(() => harness.calls.length === 2)
    await waitFor(() => manager.overview().sessions[0].status === 'sent')

    harness.emit(SESSION, turnEnd(REAL_PI_ERROR))
    const exhausted = manager.overview()
    assert.equal(exhausted.sessions[0].status, 'exhausted')
    assert.equal(exhausted.sessions[0].attempts, 2)
    assert.equal(exhausted.totals.exhausted, 1)
    assert.match(exhausted.sessions[0].lastError, /等待人工处理/)
    assert.equal(manager._state.sessions[SESSION.id].pending, null)

    await delay(60)
    assert.equal(harness.calls.length, 2)
  } finally {
    await manager.dispose()
  }
})

test('人工发消息立刻取消等待中的续跑并重置计数', async () => {
  const harness = makeHarness()
  const manager = createFailureRecoveryManager({
    ctx: harness.ctx,
    cfg: { failureRecoveryMaxAttempts: 3 },
    baseDelayMs: 100,
    maxDelayMs: 200,
  })
  try {
    harness.emit(SESSION, turnEnd(REAL_PI_ERROR))
    assert.equal(manager.overview().sessions[0].status, 'scheduled')
    assert.equal(manager.overview().sessions[0].attempts, 1)

    harness.emit(SESSION, userMessage('human-request-1'))
    const after = manager.overview()
    assert.equal(after.sessions[0].status, 'cancelled')
    assert.equal(after.sessions[0].attempts, 0)
    assert.equal(after.totals.scheduled, 0)
    assert.equal(manager._state.sessions[SESSION.id].pending, null)

    await delay(160)
    assert.equal(harness.calls.length, 0)

    // 计数已重置：下一次失败重新从第 1 次算。
    harness.emit(SESSION, turnEnd(REAL_PI_ERROR))
    assert.equal(manager.overview().sessions[0].attempts, 1)
    assert.equal(manager.overview().sessions[0].status, 'scheduled')
  } finally {
    await manager.dispose()
  }
})

test('aborted 与不可恢复错误不续跑；繁忙或没有 sessionController 时也不会发', async () => {
  const harness = makeHarness()
  const manager = createFailureRecoveryManager({ ctx: harness.ctx, cfg: { failureRecoveryMaxAttempts: 3 }, baseDelayMs: 30 })
  try {
    harness.emit(SESSION, turnEnd(REAL_PI_ERROR))
    harness.emit(SESSION, turnEnd({ kind: 'aborted', reason: '用户停止' }))
    assert.equal(manager.overview().sessions[0].status, 'paused')
    assert.equal(manager.overview().sessions[0].attempts, 0)
    await delay(70)
    assert.equal(harness.calls.length, 0)

    harness.emit(SESSION, turnEnd(CONTEXT_OVERFLOW))
    assert.equal(manager.overview().sessions[0].status, 'unrecoverable')
    assert.equal(manager.overview().sessions[0].lastFailure.code, 'PI_AI_ERROR')
    await delay(70)
    assert.equal(harness.calls.length, 0)
  } finally {
    await manager.dispose()
  }

  const busyHarness = makeHarness({ agentStatus: 'running' })
  const busyManager = createFailureRecoveryManager({
    ctx: busyHarness.ctx,
    cfg: { failureRecoveryMaxAttempts: 3 },
    baseDelayMs: 8,
    maxDelayMs: 8,
  })
  try {
    busyHarness.emit(SESSION, turnEnd(REAL_PI_ERROR))
    await waitFor(() => busyManager.overview().sessions[0].status === 'cancelled')
    assert.match(busyManager.overview().sessions[0].lastError, /会话繁忙/)
    await delay(40)
    assert.equal(busyHarness.calls.length, 0)
  } finally {
    await busyManager.dispose()
  }

  const noControllerHarness = makeHarness({ noController: true })
  const noControllerManager = createFailureRecoveryManager({
    ctx: noControllerHarness.ctx,
    cfg: { failureRecoveryMaxAttempts: 3 },
    baseDelayMs: 8,
    maxDelayMs: 8,
  })
  try {
    noControllerHarness.emit(SESSION, turnEnd(REAL_PI_ERROR))
    await waitFor(() => noControllerManager.overview().sessions[0].status === 'failed')
    assert.match(noControllerManager.overview().sessions[0].lastError, /sessionController 服务不可用/)
    await delay(40)
    assert.equal(noControllerHarness.calls.length, 0)
  } finally {
    await noControllerManager.dispose()
  }

  const rejectHarness = makeHarness({ prompt: async () => { throw new Error('prompt rejected') } })
  const rejectManager = createFailureRecoveryManager({
    ctx: rejectHarness.ctx,
    cfg: { failureRecoveryMaxAttempts: 3 },
    baseDelayMs: 8,
    maxDelayMs: 8,
  })
  try {
    rejectHarness.emit(SESSION, turnEnd(REAL_PI_ERROR))
    await waitFor(() => rejectManager.overview().sessions[0].status === 'failed')
    assert.match(rejectManager.overview().sessions[0].lastError, /prompt rejected/)
    await delay(40)
    assert.equal(rejectHarness.calls.length, 1)
  } finally {
    await rejectManager.dispose()
  }
})

test('重启读取历史，但陈旧 pending 不补发；cancel 清除等待中的续跑并落盘', async () => {
  const file = tempStorageFile()
  const firstHarness = makeHarness()
  const first = createFailureRecoveryManager({
    ctx: firstHarness.ctx,
    cfg: { failureRecoveryMaxAttempts: 3 },
    storageFile: file,
    baseDelayMs: 5000,
    maxDelayMs: 5000,
  })
  firstHarness.emit(SESSION, turnEnd(REAL_PI_ERROR))
  assert.equal(first.overview().sessions[0].status, 'scheduled')
  // 另一个会话在上次进程里已注入但还没有等到完成的回显，重启后也不能一直显示「已注入/续跑中」。
  first._state.sessions['session-stale-sent'] = {
    ...first._state.sessions[SESSION.id],
    sessionId: 'session-stale-sent',
    title: '重启时仍显示已注入的会话',
    attempts: 1,
    status: 'sent',
    pending: null,
    nextRetryAt: null,
    lastRecovery: { attempt: 1, requestId: 'previous-request-id', at: Date.now() },
    history: [],
    updatedAt: Date.now() - 1000,
  }
  // 改一次标题触发落盘，让上面的陈旧会话进入同一次快照。
  first._recordEvent('session-stale-sent', { type: 'session/title', data: { title: '重启时仍显示已注入的会话（已改名）' } })
  await first.flush()
  const persisted = JSON.parse(readFileSync(file, 'utf8'))
  assert.ok(persisted.sessions[SESSION.id].pending !== null)

  // 模拟插件重启：新建 manager 读取同一个文件（不调用 first.dispose，保留 pending 供验证）。
  const secondHarness = makeHarness()
  const second = createFailureRecoveryManager({
    ctx: secondHarness.ctx,
    cfg: { failureRecoveryMaxAttempts: 3 },
    storageFile: file,
    baseDelayMs: 60,
    maxDelayMs: 120,
  })
  try {
    const restored = second.overview()
    const restoredPending = restored.sessions.find((item) => item.sessionId === SESSION.id)
    assert.ok(restoredPending, '应恢复上次等待续跑的会话')
    assert.equal(restoredPending.status, 'cancelled')
    assert.equal(restoredPending.attempts, 1)
    assert.equal(restoredPending.lastFailure.code, 'PI_AI_ERROR')
    assert.match(restoredPending.lastError, /插件重启/)
    assert.equal(restoredPending.nextRetryAt, null)
    const staleSent = restored.sessions.find((item) => item.sessionId === 'session-stale-sent')
    assert.ok(staleSent, '应保留上次进程的会话历史')
    assert.equal(staleSent.status, 'cancelled')
    assert.equal(staleSent.attempts, 1)
    assert.match(staleSent.lastError, /续跑状态未确认/)

    // 收掉旧实例（其计时器不能污染本测试）。第二个实例已改写同一文件，旧实例的收尾写属于并发冲突，
    // 统一存储层应拒绝它覆盖新数据；这里接受该拒绝并继续验证第二个实例的状态完好。
    await first.dispose().catch(() => {})
    await second.flush()

    secondHarness.emit(SESSION, turnEnd(REAL_PI_ERROR))
    assert.equal(second.overview().sessions[0].status, 'scheduled')
    assert.equal(second.overview().sessions[0].attempts, 2)

    const cancelled = second.cancel(SESSION.id, '测试取消')
    assert.equal(cancelled.status, 'cancelled')
    assert.equal(second.overview().sessions[0].attempts, 0)
    assert.equal(second.overview().sessions[0].nextRetryAt, null)

    await delay(150)
    assert.equal(secondHarness.calls.length, 0)

    await second.flush()
    const saved = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(saved.sessions[SESSION.id].status, 'cancelled')
    assert.equal(saved.sessions[SESSION.id].history.at(-1).type, 'cancelled')
  } finally {
    await first.dispose().catch(() => {})
    await second.dispose()
  }
})

test('禁用开关时不挂事件监听，也不预约续跑', async () => {
  const harness = makeHarness()
  const manager = createFailureRecoveryManager({
    ctx: harness.ctx,
    cfg: { failureRecoveryEnabled: false, failureRecoveryMaxAttempts: 3 },
    baseDelayMs: 10,
  })
  try {
    assert.equal(manager.overview().enabled, false)
    assert.equal(harness.handlerCount(), 0)
    manager._recordEvent(SESSION, turnEnd(REAL_PI_ERROR))
    assert.equal(manager.overview().sessions[0].status, 'unrecoverable')
    assert.match(manager.overview().sessions[0].lastError ?? '', /已关闭/)
    await delay(40)
    assert.equal(harness.calls.length, 0)
  } finally {
    await manager.dispose()
  }
})
