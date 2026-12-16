import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

// bao_subtask：按卡启动标准模式（可写）子任务并监管的完整闭环。
// 用本地清单后端（临时 store）+ 假 agents/agentPresets/sessions 服务跑真 apply()，
// 假 agents.create 记录建会话/挂预设/followup/steer/cancel，测试手动往会话事件流里推事件。
process.env.DSH_BAO_NO_SECRETS = '1'
const SANDBOX = mkdtempSync(join(tmpdir(), 'dsh-bao-subtask-'))
process.env.DSH_BAO_LOCAL_STORE = join(SANDBOX, 'store')
// 运行记录（subtasks.json）也落在临时目录，绝不污染真实 ~/.dsh 存储。
process.env.DSH_HOME = SANDBOX

const { apply } = await import('../lib/index.mjs')
const { createLocalBackend } = await import('../lib/backends/local.mjs')
const { parseReviewVerdict } = await import('../lib/subtask.mjs')

function mockCtx(services) {
  const tools = []
  const sections = []
  const routes = []
  const disposers = []
  const listeners = new Map()
  return {
    tools,
    sections,
    routes,
    disposers,
    emit(name, ...args) { for (const fn of listeners.get(name) ?? []) fn(...args) },
    ctx: {
      tools: { register(tool) { tools.push(tool); return () => {} } },
      systemPrompt: { section(section) { sections.push(section); return () => {} } },
      webServer: { register(route) { routes.push(route); return () => {} } },
      on(name, fn) {
        const list = listeners.get(name) ?? []
        list.push(fn)
        listeners.set(name, list)
        return () => { listeners.set(name, (listeners.get(name) ?? []).filter((item) => item !== fn)) }
      },
      effect(factory) {
        const dispose = factory()
        disposers.push(typeof dispose === 'function' ? dispose : () => {})
        return () => {}
      },
      logger: { info() {}, warn() {}, error() {}, debug() {} },
      get(name) { return services?.[name] },
    },
  }
}

function makeEnv(overrides = {}) {
  const log = { created: [], followups: [], steers: [], cancels: [], disposed: [], mounted: [] }
  const eventsBySession = new Map()
  const services = {
    agents: {
      async create(options) {
        log.created.push(options)
        eventsBySession.set(options.sessionId, [])
        return {
          agent: {
            followup(message) { log.followups.push({ sessionId: options.sessionId, message }) },
            steer(message) { log.steers.push({ sessionId: options.sessionId, message }) },
            cancel(cause) { log.cancels.push({ sessionId: options.sessionId, cause }) },
          },
          async dispose() { log.disposed.push(options.sessionId) },
        }
      },
    },
    agentPresets: {
      async resolve(id) { return id === 'standard' || id === 'bao' ? { id } : null },
      async mount(agentCtx, id) { log.mounted.push(id) },
    },
    sessions: {
      // 贴近真实宿主：Session 只暴露 snapshotEvents()，没有 `.events` 字段。
      get(id) {
        if (!eventsBySession.has(id)) return undefined
        return { snapshotEvents() { return eventsBySession.get(id).slice() } }
      },
    },
  }
  const mock = mockCtx(services)
  apply(mock.ctx, { backend: 'local', pollMinutes: 60, subtaskPollMs: 15, reviewPreset: 'bao', ...overrides })
  const tool = mock.tools.find((item) => item.name === 'bao_subtask')
  assert.ok(tool !== undefined, 'bao_subtask 工具未注册')
  return {
    mock,
    tool,
    log,
    services,
    eventsBySession,
    exec: (args) => tool.execute(args),
    emit: mock.emit,
    send: (sessionId, ...events) => { eventsBySession.get(sessionId).push(...events) },
    cleanup: async () => { for (const dispose of mock.disposers) await dispose() },
  }
}

const assistant = (content) => ({ type: 'assistant/message', data: { message: { content } } })
const textBlock = (text) => ({ type: 'text', text })
const toolCallBlock = (id, name, args) => ({ type: 'tool-call', id, name, arguments: JSON.stringify(args) })
const toolError = (toolCallId, message) => ({
  type: 'tool/result',
  data: { message: { isError: true, toolCallId, content: [{ type: 'text', text: message }] } },
})
const turnEnd = (kind = 'completed', extra = {}) => ({
  type: 'turn/end',
  data: { reason: kind === 'completed' ? { kind } : { kind, ...extra } },
})

async function waitFor(fn, { timeout = 5000, interval = 10, label = 'condition' } = {}) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const value = await fn()
    if (value) return value
    await new Promise((resolvePromise) => setTimeout(resolvePromise, interval))
  }
  throw new Error('waitFor 超时：' + label)
}

async function seedTask(overrides = {}) {
  return createLocalBackend().createTask({
    title: '测试卡',
    description: '验收标准：运行 node --test 全部通过',
    status: 'todo',
    ...overrides,
  })
}

function pushWorkerDone(env, sessionId, text) {
  env.send(sessionId, assistant([
    textBlock(text),
    toolCallBlock('c1', 'shell', { command: 'node --test test/*.test.mjs' }),
    toolCallBlock('c2', 'write', { file_path: 'lib/foo.mjs' }),
  ]))
  env.send(sessionId, toolError('c1', 'exit 1: 1 test failed'))
  env.send(sessionId, turnEnd('completed'))
}

function pushReviewDone(env, sessionId, text) {
  env.send(sessionId, assistant([textBlock(text)]))
  env.send(sessionId, turnEnd('completed'))
}

test('start：启动 standard 可写子任务 → 结果与证据回写 → 独立审核 PASS → 卡片 done', async () => {
  const env = makeEnv()
  try {
    const task = await seedTask({ title: '实现新功能' })
    const started = await env.exec({ action: 'start', task: task.identifier, cwd: SANDBOX, timeoutMinutes: 5 })
    assert.equal(started.ok, true)
    assert.equal(started.run.mode, 'standard')
    assert.equal(started.run.preset, 'standard')
    assert.equal(started.run.status, 'running')
    const workerSession = started.run.sessionId
    assert.match(workerSession, /^[0-9a-f-]{36}$/)

    assert.equal(env.log.created.length, 1)
    const created = env.log.created[0]
    assert.equal(created.sessionId, workerSession)
    assert.equal(created.meta.agentPreset, 'standard', '执行会话必须挂 standard 预设')
    assert.equal(created.meta.cwd, resolve(SANDBOX), '工作目录必须是解析后的绝对路径')
    assert.equal(typeof created.setup, 'function')
    await created.setup({ id: 'fake-agent-ctx' })
    assert.deepEqual(env.log.mounted, ['standard'])

    assert.equal(env.log.followups.length, 1)
    const sent = env.log.followups[0]
    assert.equal(sent.sessionId, workerSession)
    assert.equal(sent.message.role, 'user')
    assert.equal(sent.message.source.kind, 'user')
    const prompt = sent.message.content[0].text
    assert.match(prompt, /实现新功能/)
    assert.match(prompt, /验收标准/)
    assert.ok(prompt.includes('工作目录：' + resolve(SANDBOX)), '提示里应写清工作目录绝对路径')
    assert.match(prompt, /不要自行判定通过/)
    assert.equal((await createLocalBackend().getTask(task.id)).status, 'in_progress')

    env.send(workerSession, assistant([
      textBlock('已完成：新增 foo 模块并通过全部测试'),
      toolCallBlock('c1', 'shell', { command: 'node --test test/*.test.mjs' }),
      toolCallBlock('c2', 'write', { file_path: 'lib/foo.mjs' }),
    ]))
    env.send(workerSession, toolError('c1', '1 test failed'))
    env.send(workerSession, turnEnd('completed'))

    await waitFor(() => env.log.created.length === 2, { label: '独立审核会话被创建' })
    const reviewSession = env.log.created[1].sessionId
    assert.notEqual(reviewSession, workerSession, '审核会话必须是独立新会话')
    assert.equal(env.log.created[1].meta.agentPreset, 'bao', '默认审核预设为只读 bao')
    assert.equal(env.log.created[1].meta.cwd, resolve(SANDBOX))
    assert.equal(env.log.created[1].meta.agentPreset !== 'standard', true)
    assert.equal((await createLocalBackend().getTask(task.id)).status, 'in_review')

    const during = await env.exec({ action: 'status', task: task.identifier })
    assert.ok(['awaiting_review', 'reviewing'].includes(during.run.status), during.run.status)
    assert.equal(during.run.cardStatus, 'in_review')

    let comments = await createLocalBackend().getComments(task.id)
    let bodies = comments.map((comment) => comment.body).join('\n')
    assert.match(bodies, /标准模式子任务结果/)
    assert.match(bodies, /已完成：新增 foo 模块/)
    assert.match(bodies, new RegExp(workerSession))
    assert.match(bodies, /lib\/foo\.mjs/)
    assert.match(bodies, /node --test/)
    assert.match(bodies, /1 test failed/)

    const reviewFollowup = env.log.followups.find((item) => item.sessionId === reviewSession)
    assert.ok(reviewFollowup !== undefined, '审核会话应收到审核提示')
    const reviewPrompt = reviewFollowup.message.content[0].text
    assert.match(reviewPrompt, /独立审核/)
    assert.match(reviewPrompt, /只读审查/)
    assert.match(reviewPrompt, /已完成：新增 foo 模块/)
    assert.match(reviewPrompt, /REVIEW: PASS/)
    assert.match(reviewPrompt, /1 test failed/)

    pushReviewDone(env, reviewSession, '核对无误，测试通过。\nREVIEW: PASS')
    await waitFor(async () => (await env.exec({ action: 'status', runId: started.run.runId })).run.status === 'passed', { label: '审核通过' })
    assert.equal((await createLocalBackend().getTask(task.id)).status, 'done')

    comments = await createLocalBackend().getComments(task.id)
    bodies = comments.map((comment) => comment.body).join('\n')
    assert.match(bodies, /独立审核结论：通过/)
    assert.match(bodies, /REVIEW: PASS/)
    assert.ok(env.log.disposed.includes(workerSession), '执行会话句柄应释放')
    assert.ok(env.log.disposed.includes(reviewSession), '审核会话句柄应释放')

    const out = await env.exec({ action: 'output', task: task.identifier })
    assert.match(out.output, /已完成：新增 foo 模块/)
    assert.deepEqual(out.files, ['lib/foo.mjs'])
    assert.deepEqual(out.commands, ['node --test test/*.test.mjs'])
    assert.equal(out.toolErrors[0].tool, 'shell')
    assert.match(out.reviewText, /REVIEW: PASS/)
  } finally {
    await env.cleanup()
  }
})

test('审核 CHANGES → correct → rerun 带入审核意见/纠正/上次证据 → 重跑通过', async () => {
  const env = makeEnv()
  try {
    const task = await seedTask({ title: '需要返工的卡' })
    const started = await env.exec({ action: 'start', task: task.identifier, cwd: SANDBOX, autoReview: false })
    const worker1 = started.run.sessionId
    pushWorkerDone(env, worker1, '已完成初版')
    await waitFor(async () => (await env.exec({ action: 'status', runId: started.run.runId })).run.status === 'awaiting_review', { label: '执行完成等待审核' })
    assert.equal(env.log.created.length, 1, 'autoReview=false 时不自动建审核会话')
    assert.equal((await createLocalBackend().getTask(task.id)).status, 'in_review')

    const reviewing = await env.exec({ action: 'review', task: task.identifier })
    assert.equal(reviewing.ok, true)
    const review1 = env.log.created[1].sessionId
    assert.notEqual(review1, worker1)
    assert.equal(reviewing.run.status, 'reviewing')
    assert.equal(reviewing.run.review.auto, false)

    pushReviewDone(env, review1, '缺少对 foo 的断言。\n- 补一个断言用例\nREVIEW: CHANGES')
    await waitFor(async () => (await env.exec({ action: 'status', runId: started.run.runId })).run.status === 'changes_requested', { label: '审核退回' })
    assert.equal((await createLocalBackend().getTask(task.id)).status, 'in_progress')
    let bodies = (await createLocalBackend().getComments(task.id)).map((comment) => comment.body).join('\n')
    assert.match(bodies, /退回修改/)
    assert.match(bodies, /缺少对 foo 的断言/)

    const corrected = await env.exec({ action: 'correct', task: task.identifier, text: '请补上 foo 的断言并重新跑测试' })
    assert.equal(corrected.delivered, 'queued')
    assert.equal(env.log.steers.length, 0)

    const rerun = await env.exec({
      action: 'rerun',
      task: task.identifier,
      note: '这次先跑最小测试集',
      autoReview: true,
      timeoutSeconds: 5,
    })
    assert.equal(rerun.ok, true)
    assert.equal(rerun.action, 'rerun')
    assert.equal(rerun.run.attempt, 2)
    assert.notEqual(rerun.run.runId, started.run.runId)
    assert.equal(rerun.run.status, 'running')
    assert.equal(env.log.created.length, 3)
    const worker2 = rerun.run.sessionId
    assert.notEqual(worker2, worker1)
    const prompt2 = env.log.followups.find((item) => item.sessionId === worker2).message.content[0].text
    assert.match(prompt2, /上一次尝试的结果与证据/)
    assert.match(prompt2, /已完成初版/)
    assert.match(prompt2, /lib\/foo\.mjs/)
    assert.match(prompt2, /缺少对 foo 的断言/)
    assert.match(prompt2, /请补上 foo 的断言并重新跑测试/)
    assert.match(prompt2, /这次先跑最小测试集/)
    assert.equal((await createLocalBackend().getTask(task.id)).status, 'in_progress')

    const prevStatus = await env.exec({ action: 'status', runId: started.run.runId })
    assert.equal(prevStatus.run.status, 'changes_requested')
    assert.equal(prevStatus.run.supersededBy, rerun.run.runId)

    pushWorkerDone(env, worker2, '已补断言并通过')
    await waitFor(() => env.log.created.length === 4, { label: '重跑后的独立审核会话' })
    const review2 = env.log.created[3].sessionId
    assert.notEqual(review2, worker2)
    assert.notEqual(review2, review1)
    pushReviewDone(env, review2, '断言完整，测试通过。\nREVIEW: PASS')
    await waitFor(async () => (await env.exec({ action: 'status', runId: rerun.run.runId })).run.status === 'passed', { label: '重跑通过' })
    assert.equal((await createLocalBackend().getTask(task.id)).status, 'done')
    bodies = (await createLocalBackend().getComments(task.id)).map((comment) => comment.body).join('\n')
    assert.match(bodies, /补上 foo 的断言并重新跑测试/)
    assert.match(bodies, /独立审核结论：通过/)
  } finally {
    await env.cleanup()
  }
})

test('correct 执行中实时 steer → pause 取消会话并回写评论 → rerun 恢复', async () => {
  const env = makeEnv()
  try {
    const task = await seedTask({ title: '会被纠正的卡' })
    const started = await env.exec({ action: 'start', task: task.identifier, cwd: SANDBOX, autoReview: false, timeoutMinutes: 10 })
    const worker1 = started.run.sessionId

    const corrected = await env.exec({ action: 'correct', runId: started.run.runId, text: '别改前端，只改后端接口' })
    assert.equal(corrected.ok, true)
    assert.equal(corrected.delivered, 'steered')
    assert.equal(env.log.steers.length, 1)
    assert.equal(env.log.steers[0].sessionId, worker1)
    assert.match(env.log.steers[0].message.content[0].text, /小宝纠正/)
    assert.match(env.log.steers[0].message.content[0].text, /只改后端接口/)
    let bodies = (await createLocalBackend().getComments(task.id)).map((comment) => comment.body).join('\n')
    assert.match(bodies, /子任务纠正/)
    assert.match(bodies, /别改前端/)

    env.send(worker1, assistant([textBlock('正在改前端组件…')]))
    const paused = await env.exec({ action: 'pause', task: task.identifier, reason: '跑偏了，先停' })
    assert.equal(paused.ok, true)
    assert.equal(paused.run.status, 'paused')
    assert.equal(env.log.cancels.length, 1)
    assert.equal(env.log.cancels[0].sessionId, worker1)
    assert.match(env.log.cancels[0].cause.reason, /跑偏了/)
    assert.ok(env.log.disposed.includes(worker1))
    bodies = (await createLocalBackend().getComments(task.id)).map((comment) => comment.body).join('\n')
    assert.match(bodies, /子任务已暂停/)
    assert.match(bodies, /跑偏了，先停/)
    assert.match(bodies, /正在改前端组件/)

    const again = await env.exec({ action: 'pause', task: task.identifier })
    assert.equal(again.already, true)
    assert.equal(env.log.cancels.length, 1)

    const out = await env.exec({ action: 'output', runId: started.run.runId })
    assert.match(out.output, /正在改前端组件/)

    const rerun = await env.exec({ action: 'rerun', runId: started.run.runId, timeoutSeconds: 10 })
    assert.equal(rerun.ok, true)
    assert.equal(rerun.run.attempt, 2)
    assert.equal(env.log.created.length, 2)
    const worker2 = rerun.run.sessionId
    assert.notEqual(worker2, worker1)
    const prompt2 = env.log.followups.find((item) => item.sessionId === worker2).message.content[0].text
    assert.match(prompt2, /监管纠正/)
    assert.match(prompt2, /别改前端，只改后端接口/)
    assert.match(prompt2, /正在改前端组件/)
    assert.equal((await createLocalBackend().getTask(task.id)).status, 'in_progress')
  } finally {
    await env.cleanup()
  }
})

test('超时自动暂停并回写证据；correct 后 rerun 可恢复', async () => {
  const env = makeEnv()
  try {
    const task = await seedTask({ title: '会超时的卡' })
    const started = await env.exec({ action: 'start', task: task.identifier, cwd: SANDBOX, autoReview: false, timeoutSeconds: 0.08 })
    const worker1 = started.run.sessionId
    env.send(worker1, assistant([textBlock('超时前只改到一半…')]))

    await waitFor(async () => (await env.exec({ action: 'status', runId: started.run.runId })).run.status === 'timed_out', { label: '超时自动暂停' })
    assert.equal(env.log.cancels.length, 1)
    assert.equal(env.log.cancels[0].sessionId, worker1)
    assert.match(env.log.cancels[0].cause.reason, /超时/)
    assert.ok(env.log.disposed.includes(worker1))
    const bodies = (await createLocalBackend().getComments(task.id)).map((comment) => comment.body).join('\n')
    assert.match(bodies, /子任务超时已暂停/)
    assert.match(bodies, /超时前只改到一半/)
    assert.match(bodies, /超时前最新输出/)
    assert.equal((await createLocalBackend().getTask(task.id)).status, 'in_progress')

    const corrected = await env.exec({ action: 'correct', task: task.identifier, text: '先缩小范围跑通单测' })
    assert.equal(corrected.delivered, 'queued')
    const rerun = await env.exec({ action: 'rerun', task: task.identifier, timeoutSeconds: 5, autoReview: false })
    assert.equal(rerun.ok, true)
    assert.equal(rerun.run.attempt, 2)
    assert.equal(rerun.run.status, 'running')
    const worker2 = rerun.run.sessionId
    assert.notEqual(worker2, worker1)
    const prompt2 = env.log.followups.find((item) => item.sessionId === worker2).message.content[0].text
    assert.match(prompt2, /超时前只改到一半/)
    assert.match(prompt2, /先缩小范围跑通单测/)
    assert.match(prompt2, /上次|上一次尝试的结果与证据/)
    pushWorkerDone(env, worker2, '收窄范围后通过单测')
    await waitFor(async () => (await env.exec({ action: 'status', runId: rerun.run.runId })).run.status === 'awaiting_review', { label: '重跑完成' })
  } finally {
    await env.cleanup()
  }
})

test('accept：独立审核没通过时，没有用户明确授权绝不验收；授权后进 done', async () => {
  const env = makeEnv()
  try {
    const task = await seedTask({ title: '等授权的卡' })
    const started = await env.exec({ action: 'start', task: task.identifier, cwd: SANDBOX, autoReview: false })
    pushWorkerDone(env, started.run.sessionId, '已完成，请验收')
    await waitFor(async () => (await env.exec({ action: 'status', runId: started.run.runId })).run.status === 'awaiting_review', { label: '等待审核' })
    assert.equal((await createLocalBackend().getTask(task.id)).status, 'in_review')

    await assert.rejects(() => env.exec({ action: 'accept', task: task.identifier }), /必须由独立审核会话判定通过/)
    await assert.rejects(() => env.exec({ action: 'accept', task: task.identifier, authorizedByUser: true }), /必须由用户明确授权/)
    await assert.rejects(() => env.exec({ action: 'accept', task: task.identifier, authorizedByUser: false, authorization: '授权你验收' }), /必须由用户明确授权/)
    assert.equal((await env.exec({ action: 'status', runId: started.run.runId })).run.status, 'awaiting_review')
    assert.equal((await createLocalBackend().getTask(task.id)).status, 'in_review')

    const authorization = '你来验收，我授权你直接通过'
    const accepted = await env.exec({ action: 'accept', task: task.identifier, authorizedByUser: true, authorization })
    assert.equal(accepted.ok, true)
    assert.equal(accepted.run.status, 'accepted')
    assert.equal(accepted.run.acceptance.authorizedByUser, true)
    assert.equal(accepted.run.acceptance.authorization, authorization)
    assert.equal((await createLocalBackend().getTask(task.id)).status, 'done')
    const bodies = (await createLocalBackend().getComments(task.id)).map((comment) => comment.body).join('\n')
    assert.match(bodies, /用户明确授权/)
    assert.match(bodies, new RegExp(authorization))

    const again = await env.exec({ action: 'accept', task: task.identifier, authorizedByUser: true, authorization })
    assert.equal(again.already, true)
  } finally {
    await env.cleanup()
  }
})

test('独立审核没有明确结论 → review_error 不自动通过；手动重审可恢复通过', async () => {
  const env = makeEnv()
  try {
    const task = await seedTask({ title: '审核结论含糊的卡' })
    const started = await env.exec({ action: 'start', task: task.identifier, cwd: SANDBOX })
    pushWorkerDone(env, started.run.sessionId, '执行完成')
    await waitFor(() => env.log.created.length === 2, { label: '自动发起独立审核' })
    const review1 = env.log.created[1].sessionId
    pushReviewDone(env, review1, '看起来差不多，应该可以吧。')
    await waitFor(async () => (await env.exec({ action: 'status', runId: started.run.runId })).run.status === 'review_error', { label: '审核无结论' })
    let status = await env.exec({ action: 'status', runId: started.run.runId })
    assert.equal(status.run.review.verdict, 'error')
    assert.equal(status.run.cardStatus, 'in_review')
    assert.equal((await createLocalBackend().getTask(task.id)).status, 'in_review', '审核无结论绝不能自动进 done')
    let bodies = (await createLocalBackend().getComments(task.id)).map((comment) => comment.body).join('\n')
    assert.match(bodies, /独立审核未完成/)
    assert.match(bodies, /REVIEW: PASS 或 REVIEW: CHANGES/)

    const retried = await env.exec({ action: 'review', runId: started.run.runId })
    assert.equal(retried.ok, true)
    assert.equal(retried.run.status, 'reviewing')
    const review2 = env.log.created[2].sessionId
    assert.notEqual(review2, review1)
    assert.notEqual(review2, started.run.sessionId)
    pushReviewDone(env, review2, '复核通过。\nREVIEW: PASS')
    await waitFor(async () => (await env.exec({ action: 'status', runId: started.run.runId })).run.status === 'passed', { label: '重审通过' })
    assert.equal((await createLocalBackend().getTask(task.id)).status, 'done')
    bodies = (await createLocalBackend().getComments(task.id)).map((comment) => comment.body).join('\n')
    assert.match(bodies, /独立审核结论：通过/)
  } finally {
    await env.cleanup()
  }
})

test('独立审核超时 → review_error，卡片不进 done', async () => {
  const env = makeEnv({ subtaskReviewTimeoutMs: 80 })
  try {
    const task = await seedTask({ title: '审核会超时的卡' })
    const started = await env.exec({ action: 'start', task: task.identifier, cwd: SANDBOX })
    pushWorkerDone(env, started.run.sessionId, '执行完成')
    await waitFor(() => env.log.created.length === 2, { label: '自动发起独立审核' })
    const review = env.log.created[1].sessionId
    await waitFor(async () => (await env.exec({ action: 'status', runId: started.run.runId })).run.status === 'review_error', { label: '审核超时', timeout: 4000 })
    const status = await env.exec({ action: 'status', runId: started.run.runId })
    assert.match(status.run.error, /独立审核超时/)
    assert.equal(status.run.review.verdict, null)
    assert.equal((await createLocalBackend().getTask(task.id)).status, 'in_review')
    assert.ok(env.log.cancels.some((item) => item.sessionId === review), '超时应取消审核会话')
    const bodies = (await createLocalBackend().getComments(task.id)).map((comment) => comment.body).join('\n')
    assert.match(bodies, /独立审核未完成/)
  } finally {
    await env.cleanup()
  }
})

test('启动校验：mode 只收 standard；缺工作目录/卡不存在/done 卡/重复启动都有明确报错', async () => {
  const env = makeEnv()
  try {
    const task = await seedTask({ title: '校验用的卡' })
    await assert.rejects(() => env.exec({ action: 'start', task: task.identifier, cwd: SANDBOX, mode: 'readonly' }), /仅支持 standard/)
    await assert.rejects(() => env.exec({ action: 'start', task: task.identifier }), /缺少工作目录/)
    await assert.rejects(() => env.exec({ action: 'start', task: 'LOCAL-999', cwd: SANDBOX }), /没找到卡/)
    await assert.rejects(() => env.exec({ action: 'start', task: task.identifier, cwd: join(SANDBOX, 'no-such-dir') }), /工作目录不存在/)

    const doneTask = await seedTask({ title: '已经做完的卡', status: 'done' })
    await assert.rejects(() => env.exec({ action: 'start', task: doneTask.identifier, cwd: SANDBOX }), /不再启动子任务/)

    const started = await env.exec({ action: 'start', task: task.identifier, cwd: SANDBOX, autoReview: false })
    await assert.rejects(() => env.exec({ action: 'start', task: task.identifier, cwd: SANDBOX }), /已有进行中的子任务/)
    assert.equal(env.log.created.length, 1)
    assert.equal(started.run.status, 'running')
    await assert.rejects(() => env.exec({ action: 'start', task: task.identifier, cwd: SANDBOX, mode: 'standard', timeoutSeconds: 1 }), /已有进行中的子任务/)
    await assert.rejects(() => env.exec({ action: 'start', task: task.identifier, cwd: SANDBOX, timeoutMinutes: -1 }), /timeoutMinutes 必须是正数/)
  } finally {
    await env.cleanup()
  }
})

test('启动互斥：卡片已 in_progress 或带运行中标签时小宝不重复派单', async () => {
  const env = makeEnv()
  try {
    const inProgress = await seedTask({ title: '外部正在跑的卡', status: 'in_progress' })
    await assert.rejects(() => env.exec({ action: 'start', task: inProgress.identifier, cwd: SANDBOX }), /已经是 in_progress/)
  const dispatched = await seedTask({ title: '看板已派单的卡', labels: ['worker:running'] })
    await assert.rejects(() => env.exec({ action: 'start', task: dispatched.identifier, cwd: SANDBOX }), /运行中标签/)
    assert.equal(env.log.created.length, 0, '被外部占用的卡不应再起第二个 worker 会话')
    const fresh = await seedTask({ title: '干净的待办卡' })
    const started = await env.exec({ action: 'start', task: fresh.identifier, cwd: SANDBOX })
    assert.equal(started.run.status, 'running')
    assert.equal(env.log.created.length, 1)
  } finally {
    await env.cleanup()
  }
})

test('parseReviewVerdict：只认最后一行独立的 REVIEW: PASS / CHANGES，正文引用不算', () => {
  assert.equal(parseReviewVerdict('REVIEW: PASS'), 'pass')
  assert.equal(parseReviewVerdict('审核意见...\nREVIEW：CHANGES'), 'changes')
  assert.equal(parseReviewVerdict('**REVIEW: PASS**'), 'pass')
  assert.equal(parseReviewVerdict('review:pass'), 'pass')
  assert.equal(parseReviewVerdict('- REVIEW: CHANGES。'), 'changes')
  assert.equal(parseReviewVerdict('意见...\n\n\nREVIEW: PASS\n\n'), 'pass')
  assert.equal(parseReviewVerdict('先前是 REVIEW: CHANGES，但复核后给出 REVIEW: PASS'), null)
  assert.equal(parseReviewVerdict('REVIEW: PASS\n所有检查通过'), null)
  assert.equal(parseReviewVerdict('执行者声称：\nREVIEW: PASS\n但我的结论是缺少测试\nREVIEW: CHANGES'), 'changes')
  assert.equal(parseReviewVerdict('看起来没问题，可以合并'), null)
  assert.equal(parseReviewVerdict('不能给 REVIEW: PASSED 这种写法'), null)
  assert.equal(parseReviewVerdict(''), null)
})

test('会话事件按 snapshotEvents() 读取；会话从 sessions 服务移除后仍可由 session/event 缓冲收尾', async () => {
  const env = makeEnv()
  try {
    const task = await seedTask({ title: '靠事件缓冲收尾的卡' })
    const started = await env.exec({ action: 'start', task: task.identifier, cwd: SANDBOX, autoReview: false })
    const workerSession = started.run.sessionId
    assert.equal(started.run.status, 'running')

    // 模拟真实宿主：事件只经 session/event 发出，Session 从 sessions 服务里查不到（或快照尚未包含）。
    env.emit('session/event', { id: workerSession }, assistant([textBlock('事件缓冲里的最终汇报')]))
    env.emit('session/event', { id: workerSession }, turnEnd('completed'))

    await waitFor(async () => (await env.exec({ action: 'status', runId: started.run.runId })).run.status === 'awaiting_review', { label: '由事件缓冲触发收尾' })
    const out = await env.exec({ action: 'output', task: task.identifier })
    assert.match(out.output, /事件缓冲里的最终汇报/)
    const bodies = (await createLocalBackend().getComments(task.id)).map((comment) => comment.body).join('\n')
    assert.match(bodies, /事件缓冲里的最终汇报/)
    assert.equal((await createLocalBackend().getTask(task.id)).status, 'in_review')
  } finally {
    await env.cleanup()
  }
})

test.after(() => {
  rmSync(SANDBOX, { recursive: true, force: true })
})
