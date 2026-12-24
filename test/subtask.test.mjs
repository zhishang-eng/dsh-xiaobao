import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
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
const { archiveStats, readArchivedRuns } = await import('../lib/subtask-archive.mjs')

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

function makeEnv(overrides = {}, options = {}) {
  const log = { created: [], followups: [], steers: [], cancels: [], disposed: [], mounted: [] }
  // askHostUser 的宿主替身：默认对确认卡选第一个选项（即「批准」/「确认验收」），
  // 测试可用 env.setAnswerHandler 模拟打回、暂不验收、等待超时或任意 selected。
  const asks = []
  let answerHandler = (question) => [question.options?.[0]?.label ?? '']
  const userQuestions = {
    asks,
    setHandler(fn) { answerHandler = fn },
    async ask(request) {
      asks.push(request)
      const question = request.questions?.[0] ?? {}
      const result = await answerHandler(question, request)
      if (result && typeof result === 'object' && !Array.isArray(result)) return result
      return { answers: [{ id: question.id, selected: Array.isArray(result) ? result : [result] }] }
    },
  }
  userQuestions.askTimed = async (request, callId, timeoutMs) => {
    asks.push(request)
    const question = request.questions?.[0] ?? {}
    const result = await answerHandler(question, request)
    if (result && typeof result === 'object' && !Array.isArray(result)) {
      return result.pending === true ? { pending: true } : result
    }
    return { answers: [{ id: question.id, selected: Array.isArray(result) ? result : [result] }] }
  }
  const eventsBySession = new Map()
  const services = {
    ...(options.userQuestions === false ? {} : { userQuestions }),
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
  apply(mock.ctx, {
    backend: 'local', pollMinutes: 60, subtaskPollMs: 15, reviewPreset: 'bao', subtaskAllowedRoots: [SANDBOX],
    // 本文件多数用例验证「执行 → 自动审核 → 回写」重流程，显式打开旧默认；
    // 想验证未配置时的新默认（不自动起审核）用 options.rawDefaults。
    ...(options.rawDefaults ? {} : { subtaskAutoReview: true }),
    ...overrides,
  })
  const tool = mock.tools.find((item) => item.name === 'bao_subtask')
  assert.ok(tool !== undefined, 'bao_subtask 工具未注册')
  return {
    mock,
    tool,
    log,
    services,
    eventsBySession,
    asks,
    userQuestions,
    setAnswerHandler: (fn) => userQuestions.setHandler(fn),
    exec: (args, exec = { agent: { id: 'test-root-session' }, callId: 'call-test' }) => tool.execute(args, exec),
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
  const backend = createLocalBackend()
  const task = await backend.createTask({
    title: '测试卡',
    description: '验收标准：运行 node --test 全部通过',
    status: 'todo',
    ...overrides,
  })
  // 默认给测试卡补一份待宿主确认的简报，写范围覆盖整个沙箱工作区；
  // 是否批准由 makeEnv 注入的宿主 userQuestions 替身决定，卡片评论本身不算批准。
  await backend.addComment(task.id, [
    '<!-- dsh-brief:v1 -->',
    '需求已澄清，以下是批准前的任务简报：',
    '```json',
    JSON.stringify({
      goal: '完成测试卡要求的功能并验证',
      deliverables: ['可运行的实现与通过的测试'],
      acceptance: ['运行 node --test 全部通过'],
      writeScopes: ['.'],
    }, null, 2),
    '```',
  ].join('\n'))
  return task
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
  const env = makeEnv({ subtaskTimeoutAutoContinue: false })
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

test('v0.22 accept：只认宿主确认卡里的「确认验收」，模型传授权参数不算；确认后进 done', async () => {
  const env = makeEnv()
  try {
    const task = await seedTask({ title: '等授权的卡' })
    const started = await env.exec({ action: 'start', task: task.identifier, cwd: SANDBOX, autoReview: false })
    pushWorkerDone(env, started.run.sessionId, '已完成，请验收')
    await waitFor(async () => (await env.exec({ action: 'status', runId: started.run.runId })).run.status === 'awaiting_review', { label: '等待审核' })
    assert.equal((await createLocalBackend().getTask(task.id)).status, 'in_review')

    // 宿主确认卡被用户暂不验收：即使模型伪造 authorizedByUser / authorization 也不算数。
    env.setAnswerHandler(() => ['暂不验收'])
    const asksBefore = env.asks.length
    await assert.rejects(
      () => env.exec({ action: 'accept', task: task.identifier, authorizedByUser: true, authorization: '你来验收，我授权你直接通过' }),
      /用户未确认验收/,
    )
    assert.equal(env.asks.length, asksBefore + 1)
    const acceptQuestion = env.asks.at(-1).questions[0]
    assert.equal(acceptQuestion.id, 'accept_delivery')
    assert.equal(acceptQuestion.options[0].label, '确认验收')
    assert.match(acceptQuestion.detail, /独立审核结论/)
    // 宿主确认卡超时未答：保持原状态。
    env.setAnswerHandler(() => ({ pending: true }))
    await assert.rejects(() => env.exec({ action: 'accept', task: task.identifier }), /等待用户确认验收超时/)
    // 缺少宿主交互上下文：不能代替用户确认。
    env.setAnswerHandler(() => ['确认验收'])
    await assert.rejects(() => env.exec({ action: 'accept', task: task.identifier }, {}), /缺少宿主工具调用的交互上下文/)
    assert.equal((await env.exec({ action: 'status', runId: started.run.runId })).run.status, 'awaiting_review')
    assert.equal((await createLocalBackend().getTask(task.id)).status, 'in_review')

    // 用户在宿主确认卡中明确选择「确认验收」才放行；模型残留的旧参数被忽略。
    const accepted = await env.exec({ action: 'accept', task: task.identifier })
    assert.equal(accepted.ok, true)
    assert.equal(accepted.run.status, 'accepted')
    assert.equal(accepted.run.acceptance.confirmedBy, 'host-userQuestions')
    assert.equal(accepted.run.acceptance.authorizedByUser, undefined)
    assert.equal(accepted.run.acceptance.authorization, undefined)
    assert.equal((await createLocalBackend().getTask(task.id)).status, 'done')
    const bodies = (await createLocalBackend().getComments(task.id)).map((comment) => comment.body).join('\n')
    assert.match(bodies, /宿主 userQuestions 确认卡/)
    assert.match(bodies, /确认来源：host-userQuestions/)
    assert.match(bodies, /确认验收/)

    const asksAfter = env.asks.length
    const again = await env.exec({ action: 'accept', task: task.identifier })
    assert.equal(again.already, true)
    assert.equal(env.asks.length, asksAfter, '已验收后的重复调用不再打扰用户')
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

test('v0.22 cwd 限制：项目外、.. 穿越、符号链接/junction 逃逸都拒绝；管理员允许根可放行', async () => {
  const outside = mkdtempSync(join(tmpdir(), 'dsh-bao-outside-'))
  const link = join(SANDBOX, 'escape-link')
  let env = null
  let allowedEnv = null
  try {
    const task = await seedTask({ title: '限制工作目录的卡' })
    env = makeEnv()
    await assert.rejects(
      () => env.exec({ action: 'start', task: task.identifier, cwd: outside, autoReview: false }),
      /工作目录不在允许范围内/,
    )
    await assert.rejects(
      () => env.exec({ action: 'start', task: task.identifier, cwd: SANDBOX + '/store/..', autoReview: false }),
      /不允许包含 \.\. 路径穿越/,
    )
    symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir')
    await assert.rejects(
      () => env.exec({ action: 'start', task: task.identifier, cwd: link, autoReview: false }),
      /工作目录不在允许范围内/,
    )
    assert.equal(env.log.created.length, 0, '被拒绝的 cwd 不得创建任何执行会话')
    assert.equal((await createLocalBackend().getTask(task.id)).status, 'todo')
    await env.cleanup()
    env = null

    // 管理员把外部目录加入 subtaskAllowedRoots 后，该目录及其子目录可启动。
    allowedEnv = makeEnv({ subtaskAllowedRoots: [SANDBOX, outside] })
    const allowedTask = await seedTask({ title: '管理员允许目录的卡' })
    const started = await allowedEnv.exec({ action: 'start', task: allowedTask.identifier, cwd: outside, autoReview: false })
    assert.equal(started.ok, true)
    assert.equal(started.run.cwd, outside)
    assert.equal(allowedEnv.log.created.length, 1)
  } finally {
    if (env !== null) await env.cleanup()
    if (allowedEnv !== null) await allowedEnv.cleanup()
    try { rmSync(link, { recursive: true, force: true }) } catch {}
    rmSync(outside, { recursive: true, force: true })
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

test('delete：只删非执行中的运行记录，不改卡片/评论/文件，并修好重跑链引用与落盘', async () => {
  const env = makeEnv()
  const storeFile = join(SANDBOX, 'storages', 'dsh-bao', 'subtasks.json')
  const readPersisted = () => JSON.parse(readFileSync(storeFile, 'utf8')).runs
  try {
    const task = await seedTask({ title: '要清理旧记录的任务' })
    const first = await env.exec({ action: 'start', task: task.identifier, cwd: SANDBOX, autoReview: false })
    const run1 = first.run.runId
    await assert.rejects(() => env.exec({ action: 'delete', runId: run1 }), /正在执行或审核中.*请先暂停/)
    await env.exec({ action: 'pause', runId: run1, reason: '稍后再干' })

    // 按卡号删除同样可用；但执行中的运行必须拒绝，暂停后才能删。
    const live = await seedTask({ title: '正在跑的任务' })
    const active = await env.exec({ action: 'start', task: live.identifier, cwd: SANDBOX, autoReview: false })
    await assert.rejects(() => env.exec({ action: 'delete', task: live.identifier }), /正在执行或审核中.*请先暂停/)
    await env.exec({ action: 'pause', runId: active.run.runId, reason: '测试暂停' })
    const removedLive = await env.exec({ action: 'delete', task: live.identifier })
    assert.equal(removedLive.ok, true)
    assert.equal(removedLive.deletedRunId, active.run.runId)
    assert.equal((await env.exec({ action: 'status' })).runs.some((run) => run.runId === active.run.runId), false)

    const second = await env.exec({ action: 'rerun', task: task.identifier, note: '第二轮' })
    const run2 = second.run.runId
    await env.exec({ action: 'pause', runId: run2, reason: '再停一下' })
    const third = await env.exec({ action: 'rerun', task: task.identifier, note: '第三轮' })
    const run3 = third.run.runId
    assert.equal(third.run.attempt, 3)
    const cardBefore = await createLocalBackend().getTask(task.id)

    // 执行中的 attempt 3 仍受保护；删掉中间的 attempt 2 后，链从 1 直连 3。
    await assert.rejects(() => env.exec({ action: 'delete', runId: run3 }), /正在执行或审核中.*请先暂停/)
    const pausedThird = await env.exec({ action: 'pause', runId: run3, reason: '测试删除链' })
    assert.equal(pausedThird.run.status, 'paused')
    const commentsBefore = await createLocalBackend().getComments(task.id)
    const removed = await env.exec({ action: 'delete', runId: run2 })
    assert.equal(removed.ok, true)
    assert.equal(removed.action, 'delete')
    assert.equal(removed.deletedRunId, run2)
    assert.equal(removed.taskIdentifier, task.identifier)

    const listed = await env.exec({ action: 'status' })
    const ownIds = [run1, run2, run3]
    assert.deepEqual(listed.runs.filter((run) => ownIds.includes(run.runId)).map((run) => run.runId).sort(), [run1, run3].sort())
    await assert.rejects(() => env.exec({ action: 'status', runId: run2 }), /没找到/)

    let persisted = readPersisted().filter((run) => ownIds.includes(run.runId))
    assert.deepEqual(persisted.map((run) => run.runId).sort(), [run1, run3].sort())
    const saved1 = persisted.find((run) => run.runId === run1)
    const saved3 = persisted.find((run) => run.runId === run3)
    assert.equal(saved1.supersededBy, run3, '被删记录前一条应改指向后一条')
    assert.equal(saved3.previousRunId, run1, '被删记录后一条应改指向前一条')

    const cardAfter = await createLocalBackend().getTask(task.id)
    assert.equal(cardAfter.status, cardBefore.status, '删记录不改变任务卡状态')
    assert.equal(cardAfter.title, cardBefore.title)
    assert.deepEqual(await createLocalBackend().getComments(task.id), commentsBefore, '删记录不删卡片评论')

    await env.exec({ action: 'delete', runId: run1 })
    await env.exec({ action: 'delete', runId: run3 })
    const empty = await env.exec({ action: 'status' })
    assert.equal(empty.runs.some((run) => run.taskId === task.id), false)
    assert.equal(readPersisted().some((run) => run.runId === run1 || run.runId === run3), false)
    assert.equal((await createLocalBackend().getTask(task.id)).status, cardBefore.status)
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

test('v0.22 缺简报：不打扰用户，独立审核 PASS 仍 scope_unverified，留在 in_review 并写范围护栏证据', async () => {
  const env = makeEnv()
  try {
    const backend = createLocalBackend()
    const task = await backend.createTask({
      title: '未深化简报的卡',
      description: '验收标准：运行 node --test 全部通过',
      status: 'todo',
    })
    const started = await env.exec({ action: 'start', task: task.identifier, cwd: SANDBOX, autoReview: true })
    assert.equal(started.ok, true)
    assert.equal(started.run.briefStatus, 'missing')
    assert.equal(env.asks.length, 0, '没有简报时不应发审批确认卡')
    pushWorkerDone(env, started.run.sessionId, '执行完成，等待独立审核')
    await waitFor(() => env.log.created.length === 2, { label: '自动发起独立审核' })
    const reviewSession = env.log.created[1].sessionId
    pushReviewDone(env, reviewSession, '独立复核通过。\nREVIEW: PASS')
    await waitFor(async () => (await env.exec({ action: 'status', runId: started.run.runId })).run.status === 'scope_unverified', { label: '范围未核实' })

    const out = await env.exec({ action: 'status', runId: started.run.runId })
    assert.equal(out.run.status, 'scope_unverified')
    assert.equal(out.run.briefStatus, 'missing')
    assert.equal(out.run.scope.status, 'unverified')
    assert.equal((await backend.getTask(task.id)).status, 'in_review', '未核实范围不能把卡片移入 done')
    const bodies = (await backend.getComments(task.id)).map((comment) => comment.body).join('\n')
    assert.match(bodies, /范围护栏未通过（范围未核实）/)
    assert.match(bodies, /没有已确认的任务简报/)
    assert.match(bodies, /不会自动移入 done/)
  } finally {
    await env.cleanup()
  }
})

test('v0.22 宿主批准简报注入 + 执行中实时进度评论 + 范围内 PASS → done', async () => {
  const env = makeEnv({ subtaskProgressMs: 60000 })
  try {
    const backend = createLocalBackend()
    const task = await seedTask({ title: '注入简报与实时进度' })
    const started = await env.exec({ action: 'start', task: task.identifier, cwd: SANDBOX, autoReview: true })
    assert.equal(started.ok, true)
    assert.equal(started.run.briefStatus, 'approved')
    assert.equal(env.asks.length, 1, '启动前必须发宿主 userQuestions 确认卡')
    assert.equal(env.asks[0].questions[0].id, 'approve_brief')
    assert.equal(env.asks[0].questions[0].options[0].label, '批准')
    assert.match(env.asks[0].questions[0].detail, /完成测试卡要求的功能并验证/)
    const workerPrompt = env.log.followups.find((item) => item.sessionId === started.run.sessionId).message.content[0].text
    assert.match(workerPrompt, /已确认任务简报/)
    assert.match(workerPrompt, /完成测试卡要求的功能并验证/)
    assert.match(workerPrompt, /范围纪律/)

    // 只有中间助手文本和写入调用、没有回合结束：应写入实时进度评论，但不启动审核。
    env.send(started.run.sessionId, assistant([
      toolCallBlock('p1', 'write', { file_path: 'lib/foo.mjs', content: 'export const ok = true' }),
    ]))
    env.send(started.run.sessionId, assistant([textBlock('正在实现范围护栏并检查测试')]))
    await waitFor(async () => {
      const bodies = (await backend.getComments(task.id)).map((comment) => comment.body).join('\n')
      return bodies.includes('子任务实时进度') && bodies.includes('正在实现范围护栏并检查测试') && bodies.includes('lib/foo.mjs')
    }, { label: '实时进度评论写入' })
    assert.equal(env.log.created.length, 1, '中间进度不触发独立审核')
    const progressBody = (await backend.getComments(task.id)).map((comment) => comment.body).find((body) => body.includes('子任务实时进度'))
    assert.match(progressBody, /<!-- bao:subtask-progress run=/)
    assert.match(progressBody, /不是最终结果/)

    pushWorkerDone(env, started.run.sessionId, '执行完成：测试通过')
    await waitFor(() => env.log.created.length === 2, { label: '独立审核会话' })
    const reviewSession = env.log.created[1].sessionId
    await waitFor(() => env.log.followups.some((item) => item.sessionId === reviewSession), { label: '审核提示词已发送' })
    const reviewPrompt = env.log.followups.find((item) => item.sessionId === reviewSession).message.content[0].text
    assert.match(reviewPrompt, /已确认任务简报/)
    assert.match(reviewPrompt, /完成测试卡要求的功能并验证/)
    pushReviewDone(env, reviewSession, '复核通过。\nREVIEW: PASS')
    await waitFor(async () => (await env.exec({ action: 'status', runId: started.run.runId })).run.status === 'passed', { label: '范围内审核通过' })

    const out = await env.exec({ action: 'status', runId: started.run.runId })
    assert.equal(out.run.briefStatus, 'approved')
    assert.equal(out.run.scope.status, 'ok')
    assert.ok(out.run.scope.checked >= 1)
    assert.equal((await backend.getTask(task.id)).status, 'done')
    const bodies = (await backend.getComments(task.id)).map((comment) => comment.body).join('\n')
    assert.match(bodies, /执行进度/)
    assert.match(bodies, /独立审核结论：通过/)
  } finally {
    await env.cleanup()
  }
})

test('v0.22 用户打回简报：不创建会话与运行记录；修订简报后重新请用户确认', async () => {
  const env = makeEnv()
  try {
    const backend = createLocalBackend()
    const task = await seedTask({ title: '被打回的简报' })
    env.setAnswerHandler(() => ['打回'])
    await assert.rejects(
      () => env.exec({ action: 'start', task: task.identifier, cwd: SANDBOX }),
      /用户未批准这份任务简报，未启动执行/,
    )
    assert.equal(env.asks.length, 1)
    assert.equal(env.asks[0].questions[0].id, 'approve_brief')
    assert.equal(env.asks[0].questions[0].options[1].label, '打回')
    assert.equal(env.log.created.length, 0, '用户打回后绝不能创建执行会话')
    assert.equal(env.log.followups.length, 0)
    assert.equal((await backend.getTask(task.id)).status, 'todo')
    await assert.rejects(() => env.exec({ action: 'status', task: task.identifier }), '打回后不应留下半成品运行记录')

    // 补一份修订简报；旧简报被打回、没有审批记录，新简报必须重新请用户确认。
    await backend.addComment(task.id, [
      '<!-- dsh-brief:v1 -->',
      '按打回意见修订：只做范围护栏。',
      '```json',
      JSON.stringify({
        goal: '修订后目标：只做范围护栏',
        deliverables: ['lib/subtask-scope.mjs 的范围校验'],
        acceptance: ['node --test 全部通过'],
        writeScopes: ['lib/'],
      }, null, 2),
      '```',
    ].join('\n'))
    env.setAnswerHandler(() => ['批准'])
    const started = await env.exec({ action: 'start', task: task.identifier, cwd: SANDBOX, autoReview: false })
    assert.equal(started.ok, true)
    assert.equal(env.asks.length, 2, '修订后的简报要再次请用户确认')
    assert.match(env.asks[1].questions[0].detail, /修订后目标：只做范围护栏/)
    assert.equal(started.run.briefStatus, 'approved')
    assert.equal(typeof started.run.briefCommentId, 'string')
    assert.deepEqual(started.run.writeScopes, ['lib/'])
    const prompt = env.log.followups.find((item) => item.sessionId === started.run.sessionId).message.content[0].text
    assert.equal(prompt.includes('修订后目标：只做范围护栏'), true)
  } finally {
    await env.cleanup()
  }
})

test('v0.25 看板已批准简报：与需求翻译层共享批准，不再重复弹确认卡', async () => {
  const env = makeEnv()
  try {
    const backend = createLocalBackend()
    const task = await seedTask({ title: '看板已批准的卡', labels: ['intake:approved'] })
    const approvalComment = (sessionId) => [
      '<!-- dsh-approval:v1 -->',
      '### 批准记录',
      '人类已在看板确认：批准按该任务简报执行。',
      '```json',
      JSON.stringify({ sessionId, at: new Date().toISOString() }, null, 2),
      '```',
    ].join('\n')
    await backend.addComment(task.id, approvalComment('intake-board-session'), {
      authorName: '需求翻译官',
      authorId: 'dsh-intake',
      threadId: 'intake-board-session',
    })
    const started = await env.exec({ action: 'start', task: task.identifier, cwd: SANDBOX, autoReview: false })
    assert.equal(started.ok, true)
    assert.equal(started.run.briefStatus, 'approved')
    assert.equal(started.run.briefWarning, null)
    assert.equal(env.asks.length, 0, '看板已确认过的人类批准，不应让用户在小宝这里重复确认')

    // 只有带作者身份的需求翻译层评论才算；小宝自己写的同样记录仍要请用户确认。
    env.setAnswerHandler(() => ['打回'])
    const spoof = await seedTask({ title: '小宝自写批准不算', labels: ['intake:approved'] })
    await backend.addComment(spoof.id, approvalComment('fake-session'))
    await assert.rejects(
      () => env.exec({ action: 'start', task: spoof.identifier, cwd: SANDBOX, autoReview: false }),
      /用户未批准这份任务简报，未启动执行/,
    )
    assert.equal(env.asks.length, 1)
    assert.equal(env.log.created.length, 1, '未批准的卡不能启动执行')

    // 评论作者正确但卡片没有 intake:approved 标签（批准可能已被撤销/还没落卡）也不放行。
    const unlabeled = await seedTask({ title: '批准记录未落卡' })
    await backend.addComment(unlabeled.id, approvalComment('intake-board-session'), {
      authorName: '需求翻译官',
      authorId: 'dsh-intake',
    })
    await assert.rejects(
      () => env.exec({ action: 'start', task: unlabeled.identifier, cwd: SANDBOX, autoReview: false }),
      /用户未批准这份任务简报，未启动执行/,
    )
    assert.equal(env.asks.length, 2)
    assert.equal(env.log.created.length, 1)
  } finally {
    await env.cleanup()
  }
})

test('v0.22 改简报后旧审批失效：同一张卡必须重新确认；同版本重跑复用账本不重复打扰', async () => {
  const env = makeEnv({ subtaskProgressMs: 60000 })
  try {
    const backend = createLocalBackend()
    const task = await seedTask({ title: '简报改版的卡' })
    const started = await env.exec({ action: 'start', task: task.identifier, cwd: SANDBOX, autoReview: false })
    assert.equal(started.ok, true)
    assert.equal(env.asks.length, 1)
    await env.exec({ action: 'pause', runId: started.run.runId, reason: '改简报' })

    // 用户改写简报：新评论 ID + 新正文哈希 → 之前的批准失效。
    await backend.addComment(task.id, [
      '<!-- dsh-brief:v1 -->',
      '改版简报：只改 lib/。',
      '```json',
      JSON.stringify({
        goal: '改版后目标：只改 lib/',
        deliverables: ['lib/ 内的实现'],
        acceptance: ['node --test 全部通过'],
        writeScopes: ['lib/'],
      }, null, 2),
      '```',
    ].join('\n'))
    env.setAnswerHandler(() => ['打回'])
    await assert.rejects(
      () => env.exec({ action: 'rerun', runId: started.run.runId }),
      /用户未批准这份任务简报，未启动执行/,
    )
    assert.equal(env.asks.length, 2, '新简报必须重新请用户确认')
    assert.match(env.asks[1].questions[0].detail, /改版后目标：只改 lib\//)
    assert.equal(env.log.created.length, 1, '新简报未确认前不得启动新的执行会话')
    assert.equal((await env.exec({ action: 'status', runId: started.run.runId })).run.status, 'paused')

    env.setAnswerHandler(() => ['批准'])
    const rerun = await env.exec({ action: 'rerun', runId: started.run.runId })
    assert.equal(rerun.ok, true)
    assert.equal(rerun.run.status, 'running')
    assert.equal(rerun.run.briefStatus, 'approved')
    assert.equal(typeof rerun.run.briefCommentId, 'string')
    assert.deepEqual(rerun.run.writeScopes, ['lib/'])
    assert.equal(env.asks.length, 3)
    assert.equal(env.log.created.length, 2)
    const rerunPrompt = env.log.followups.find((item) => item.sessionId === rerun.run.sessionId).message.content[0].text
    assert.equal(rerunPrompt.includes('改版后目标：只改 lib/'), true)

    // 暂停后原样重跑同一版简报：命中账本，不再发确认卡。
    await env.exec({ action: 'pause', runId: rerun.run.runId, reason: '验证账本复用' })
    const rerun2 = await env.exec({ action: 'rerun', runId: rerun.run.runId })
    assert.equal(rerun2.ok, true)
    assert.equal(rerun2.run.status, 'running')
    assert.equal(env.asks.length, 3, '同一版已确认简报重跑不应再次打扰用户')
    assert.equal(rerun2.run.briefCommentId, rerun.run.briefCommentId)
    const rerun2Prompt = env.log.followups.find((item) => item.sessionId === rerun2.run.sessionId).message.content[0].text
    assert.equal(rerun2Prompt.includes('改版后目标：只改 lib/'), true)
  } finally {
    await env.cleanup()
  }
})

test('v0.22 缺少 userQuestions 服务或交互上下文：有简报时 fail-closed，不启动执行', async () => {
  const envNoService = makeEnv({}, { userQuestions: false })
  try {
    const backend = createLocalBackend()
    const task = await seedTask({ title: '没有交互服务的卡' })
    await assert.rejects(
      () => envNoService.exec({ action: 'start', task: task.identifier, cwd: SANDBOX }),
      /当前宿主未提供 userQuestions 交互服务/,
    )
    assert.equal(envNoService.log.created.length, 0)
    assert.equal((await backend.getTask(task.id)).status, 'todo')
  } finally {
    await envNoService.cleanup()
  }
  const env = makeEnv()
  try {
    const backend = createLocalBackend()
    const task = await seedTask({ title: '没有调用上下文的卡' })
    await assert.rejects(
      () => env.exec({ action: 'start', task: task.identifier, cwd: SANDBOX }, null),
      /缺少宿主工具调用的交互上下文/,
    )
    assert.equal(env.asks.length, 0)
    assert.equal(env.log.created.length, 0)
    assert.equal((await backend.getTask(task.id)).status, 'todo')
  } finally {
    await env.cleanup()
  }
})

test('v0.20 实时进度：纯计数/命令滚动不刷评论，新文本或真实写入才追加', async () => {
  const env = makeEnv({ subtaskProgressMs: 0 })
  try {
    const backend = createLocalBackend()
    const task = await seedTask({ title: '实时进度去重' })
    const started = await env.exec({ action: 'start', task: task.identifier, cwd: SANDBOX, autoReview: false })
    assert.equal(started.ok, true)
    const runId = started.run.runId
    const sessionId = started.run.sessionId
    const progressBodies = async () => (await backend.getComments(task.id))
      .map((comment) => comment.body)
      .filter((body) => body.includes('子任务实时进度'))

    env.send(sessionId, assistant([toolCallBlock('p1', 'shell', { command: 'node -v' })]))
    await waitFor(async () => {
      const bodies = await progressBodies()
      return bodies.length === 1 && bodies[0].includes('最近调用工具：`shell`')
    }, { label: '首次无文本进度评论' })

    // 仅助手消息/工具调用计数增长、命令滚动：liveProgress 要更新，评论不能增加。
    env.send(sessionId, assistant([toolCallBlock('p2', 'shell', { command: 'node -p 1+1' })]))
    await waitFor(async () => {
      const out = await env.exec({ action: 'status', runId })
      return out.run.liveProgress?.toolCalls === 2
    }, { label: 'liveProgress 刷新到 2 次工具调用' })
    assert.equal((await progressBodies()).length, 1, '纯计数/命令滚动不追加评论')
    const mid = await env.exec({ action: 'status', runId })
    assert.equal(mid.run.progressComments, 1)

    // 新的非空助手文本是阶段变化，应追加（工具调用前后的旁白不算，纯文本回复才算）。
    env.send(sessionId, assistant([textBlock('先跑一下测试命令'), toolCallBlock('p3', 'shell', { command: 'node --test' })]))
    env.send(sessionId, assistant([textBlock('进入验证阶段')]))
    await waitFor(async () => {
      const bodies = await progressBodies()
      return bodies.length === 2 && bodies.some((body) => body.includes('进入验证阶段'))
    }, { label: '新文本进度评论' })

    // 已有文本后继续滚命令：不重复贴同一段文本。
    env.send(sessionId, assistant([toolCallBlock('p4', 'shell', { command: 'echo still running' })]))
    await waitFor(async () => {
      const out = await env.exec({ action: 'status', runId })
      return out.run.liveProgress?.toolCalls === 4
    }, { label: 'liveProgress 刷新到 4 次工具调用' })
    assert.equal((await progressBodies()).length, 2)

    // 新的真实写入目标是产物里程碑，应追加。
    env.send(sessionId, assistant([toolCallBlock('p5', 'write', { file_path: 'lib/new-file.mjs', content: 'export const ok = true' })]))
    await waitFor(async () => {
      const bodies = await progressBodies()
      return bodies.length === 3 && bodies.some((body) => body.includes('lib/new-file.mjs'))
    }, { label: '新文件进度评论' })
  } finally {
    await env.cleanup()
  }
})

test('v0.19 写入越界：PASS 变 review_error 且留在 in_review；更新已批准 writeScopes 后重审通过', async () => {
  const env = makeEnv({ subtaskProgressMs: 60000 })
  try {
    const backend = createLocalBackend()
    const task = await seedTask({ title: '越界改动的卡' })
    await backend.addComment(task.id, [
      '<!-- dsh-brief:v1 -->',
      '用户修订简报：只在 src/ 内改动。',
      '```json',
      JSON.stringify({
        goal: '只在 src 内实现范围护栏',
        deliverables: ['src 内实现'],
        acceptance: ['node --test 全部通过'],
        writeScopes: ['src/'],
      }, null, 2),
      '```',
    ].join('\n'))
    const started = await env.exec({ action: 'start', task: task.identifier, cwd: SANDBOX, autoReview: true })
    assert.equal(started.ok, true)
    assert.equal(started.run.briefStatus, 'approved')
    assert.deepEqual(started.run.writeScopes, ['src/'])
    pushWorkerDone(env, started.run.sessionId, '执行完成：写入了 lib/foo.mjs')
    await waitFor(() => env.log.created.length === 2, { label: '独立审核会话' })
    const reviewSession = env.log.created[1].sessionId
    pushReviewDone(env, reviewSession, '独立复核通过。\nREVIEW: PASS')
    await waitFor(async () => (await env.exec({ action: 'status', runId: started.run.runId })).run.status === 'review_error', { label: '越界拦截' })

    const out = await env.exec({ action: 'status', runId: started.run.runId })
    assert.equal(out.run.status, 'review_error')
    assert.equal(out.run.scope.status, 'violation')
    assert.equal(out.run.scope.violations[0].path, 'lib/foo.mjs')
    assert.equal(out.run.scope.violations[0].reason, 'outside_write_scopes')
    assert.match(out.run.error, /不在已批准 writeScopes 内/)
    assert.equal((await backend.getTask(task.id)).status, 'in_review')
    let bodies = (await backend.getComments(task.id)).map((comment) => comment.body).join('\n')
    assert.match(bodies, /范围护栏未通过（检测到越界）/)
    assert.match(bodies, /lib\/foo\.mjs/)
    assert.match(bodies, /保留在 in_review/)

    // 用户补充批准扩大 writeScopes 后手动重审，同一执行证据通过范围核对。
    await backend.addComment(task.id, [
      '<!-- dsh-brief:v1 -->',
      '用户修订简报：允许在项目工作区内改动。',
      '```json',
      JSON.stringify({
        goal: '在项目工作区内实现范围护栏',
        deliverables: ['实现与测试'],
        acceptance: ['node --test 全部通过'],
        writeScopes: ['.'],
      }, null, 2),
      '```',
    ].join('\n'))
    await backend.addComment(task.id, '用户批准放行：按最新简报执行。')
    const retried = await env.exec({ action: 'review', runId: started.run.runId })
    assert.equal(retried.ok, true)
    assert.equal(retried.run.status, 'reviewing')
    const reviewSession2 = env.log.created[2].sessionId
    pushReviewDone(env, reviewSession2, '复核通过。\nREVIEW: PASS')
    await waitFor(async () => (await env.exec({ action: 'status', runId: started.run.runId })).run.status === 'passed', { label: '补充批准后重审通过' })
    const finalOut = await env.exec({ action: 'status', runId: started.run.runId })
    assert.equal(finalOut.run.scope.status, 'ok')
    assert.deepEqual(finalOut.run.writeScopes, ['.'])
    assert.equal((await backend.getTask(task.id)).status, 'done')
    bodies = (await backend.getComments(task.id)).map((comment) => comment.body).join('\n')
    assert.match(bodies, /独立审核结论：通过/)
  } finally {
    await env.cleanup()
  }
})

test('v0.19 归档：超过 50 条记录只归档最旧的已暂停 run，保留最新；重复 status 不重复归档', async () => {
  const env = makeEnv({ subtaskPollMs: 60000 })
  try {
    const archiveFile = join(SANDBOX, 'storages', 'dsh-bao', 'subtasks-archive.jsonl')
    const before = await env.exec({ action: 'status' })
    const beforeTotal = Number(/当前共记录 (\d+)/.exec(before.summary)[1])
    const archivedBefore = before.archive.count
    const created = []
    for (let i = 0; i < 51; i += 1) {
      const task = await seedTask({ title: '归档测试卡 ' + i })
      const started = await env.exec({ action: 'start', task: task.identifier, cwd: SANDBOX, autoReview: false })
      assert.equal(started.ok, true)
      const paused = await env.exec({ action: 'pause', runId: started.run.runId, reason: '归档测试' })
      assert.equal(paused.run.status, 'paused')
      created.push(started.run.runId)
    }

    const first = await env.exec({ action: 'status' })
    const expectedArchived = archivedBefore + beforeTotal + 51 - 50
    assert.equal(first.archive.count, expectedArchived)
    const archived = readArchivedRuns(archiveFile)
    assert.equal(archived.length, expectedArchived)
    assert.ok(archived.some((run) => run.runId === created[0]))
    assert.equal(archived.at(-1).runId, created[0], '最旧的当次运行应最后追加进归档')
    assert.ok(first.runs.every((run) => run.runId !== created[0]))
    assert.ok(first.runs.some((run) => run.runId === created[50]))

    const second = await env.exec({ action: 'status' })
    assert.equal(second.archive.count, expectedArchived)
    assert.equal(readArchivedRuns(archiveFile).length, expectedArchived)
    assert.ok(second.runs.some((run) => run.runId === created[50]))
    const stats = archiveStats(archiveFile)
    assert.equal(stats.count, expectedArchived)
    assert.equal(typeof stats.lastArchivedAt, 'string')
  } finally {
    await env.cleanup()
  }
})

test.after(() => {
  rmSync(SANDBOX, { recursive: true, force: true })
})

test('超时自动续跑：从断点继续，达到上限后停止，不无限重试', async () => {
  const env = makeEnv({ subtaskTimeoutAutoContinue: true, subtaskTimeoutMaxContinuations: 1, subtaskTimeoutContinueDelayMs: 30 })
  try {
    const task = await seedTask({ title: '分阶段续跑的卡' })
    const started = await env.exec({ action: 'start', task: task.identifier, cwd: SANDBOX, autoReview: false, timeoutSeconds: 0.12 })
    env.send(started.run.sessionId, assistant([textBlock('阶段小结：已完成探查，改了 a.mjs，下一步改 b.mjs')]))

    await waitFor(() => env.log.created.length === 2, { label: '自动续跑启动第二个会话' })
    const secondSession = env.log.created[1].sessionId
    const prompt = env.log.followups.find((item) => item.sessionId === secondSession).message.content[0].text
    assert.match(prompt, /分阶段推进/)
    assert.match(prompt, /超时续跑/)
    assert.match(prompt, /第 1 次自动续跑/)
    assert.match(prompt, /阶段小结：已完成探查/)

    const first = (await env.exec({ action: 'status', runId: started.run.runId })).run
    assert.equal(first.status, 'timed_out')
    assert.equal(first.timeoutContinuePending, false)
    assert.match(first.error, /已自动续跑/)

    const all = await env.exec({ action: 'status' })
    assert.equal(all.runs.filter((run) => run.taskId === task.id).length, 2)
    const second = all.runs.find((run) => run.sessionId === secondSession)
    assert.equal(second.attempt, 2)
    assert.equal(second.timeoutContinuations, 1)
    assert.equal(second.autoContinuedFrom, started.run.runId)

    await waitFor(async () => {
      const current = (await env.exec({ action: 'status', runId: second.runId })).run
      return current.status === 'timed_out' && current.timeoutContinuePending === false
    }, { label: '第二次超时且不再续跑' })
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 160))
    assert.equal(env.log.created.length, 2, '达到自动续跑上限后不应再启动第三个会话')

    const bodies = (await createLocalBackend().getComments(task.id)).map((comment) => comment.body).join('\n')
    assert.match(bodies, /计划：将在 .*自动从断点续跑/)
    assert.match(bodies, /已达自动续跑上限/)
  } finally {
    await env.cleanup()
  }
})

test('超时等待自动续跑期间 pause：取消等待中的续跑，不再新建会话', async () => {
  const env = makeEnv({ subtaskTimeoutAutoContinue: true, subtaskTimeoutMaxContinuations: 2, subtaskTimeoutContinueDelayMs: 250 })
  try {
    const task = await seedTask({ title: '暂停取消续跑的卡' })
    const started = await env.exec({ action: 'start', task: task.identifier, cwd: SANDBOX, autoReview: false, timeoutSeconds: 0.06 })
    await waitFor(async () => {
      const run = (await env.exec({ action: 'status', runId: started.run.runId })).run
      return run.status === 'timed_out' && run.timeoutContinuePending === true
    }, { label: '等待自动续跑' })

    const paused = await env.exec({ action: 'pause', runId: started.run.runId })
    assert.equal(paused.canceledAutoContinue, true)
    assert.equal(paused.run.timeoutContinuePending, false)
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 360))
    assert.equal(env.log.created.length, 1)
    const final = (await env.exec({ action: 'status', runId: started.run.runId })).run
    assert.equal(final.status, 'timed_out')
    assert.match(final.error, /自动续跑已取消/)
  } finally {
    await env.cleanup()
  }
})

test('超时等待自动续跑期间手动 rerun：取消旧续跑，不重复起会话', async () => {
  const env = makeEnv({ subtaskTimeoutAutoContinue: true, subtaskTimeoutMaxContinuations: 2, subtaskTimeoutContinueDelayMs: 250 })
  try {
    const task = await seedTask({ title: '手动重跑取消续跑的卡' })
    const started = await env.exec({ action: 'start', task: task.identifier, cwd: SANDBOX, autoReview: false, timeoutSeconds: 0.06 })
    await waitFor(async () => {
      const run = (await env.exec({ action: 'status', runId: started.run.runId })).run
      return run.status === 'timed_out' && run.timeoutContinuePending === true
    }, { label: '等待自动续跑' })

    const rerun = await env.exec({ action: 'rerun', task: task.identifier, timeoutSeconds: 5, autoReview: false })
    assert.equal(rerun.ok, true)
    assert.equal(rerun.run.attempt, 2)
    assert.equal(rerun.run.timeoutContinuations, 0)
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 360))
    assert.equal(env.log.created.length, 2)
    const first = (await env.exec({ action: 'status', runId: started.run.runId })).run
    assert.match(first.error, /自动续跑已取消/)
  } finally {
    await env.cleanup()
  }
})

test('持久化保留超时续跑计数与来源运行', async () => {
  const { serializeRun, loadPersistedRuns } = await import('../lib/subtask-store.mjs')
  const { writeFileSync } = await import('node:fs')
  const payload = serializeRun({
    runId: 'sub-x',
    taskId: 't1',
    taskIdentifier: 'T-1',
    taskTitle: '续跑持久化',
    cwd: SANDBOX,
    mode: 'standard',
    preset: 'standard',
    timeoutMs: 60000,
    timeoutMinutes: 1,
    timeoutContinuations: 2,
    autoContinuedFrom: 'sub-prev',
    autoContinuationCanceled: false,
    autoContinuationDueAt: 123456789,
    attempt: 3,
    autoReview: false,
    createdAt: 1,
    status: 'timed_out',
    warnings: [],
    corrections: [],
  })
  assert.equal(payload.timeoutContinuations, 2)
  assert.equal(payload.autoContinuedFrom, 'sub-prev')
  assert.equal(payload.autoContinuationCanceled, false)
  assert.equal(payload.autoContinuationDueAt, 123456789)
  const file = join(SANDBOX, 'roundtrip-subtasks.json')
  writeFileSync(file, JSON.stringify({ version: 1, runs: [payload] }), 'utf8')
  const runs = new Map()
  const runsByTask = new Map()
  const emitted = new Map()
  loadPersistedRuns(file, { runs, runsByTask, emitted, defaultReviewTimeoutMs: 1000 })
  const restored = runs.get('sub-x')
  assert.equal(restored.timeoutContinuations, 2)
  assert.equal(restored.autoContinuedFrom, 'sub-prev')
  assert.equal(restored.autoContinuationCanceled, false)
  assert.equal(restored.autoContinuationDueAt, 123456789)
})

test('超时等待自动续跑时插件重载：按落盘到期时间恢复，不误标取消', async () => {
  const delayMs = 500
  const env1 = makeEnv({ subtaskTimeoutAutoContinue: true, subtaskTimeoutMaxContinuations: 1, subtaskTimeoutContinueDelayMs: delayMs })
  let env2 = null
  try {
    const task = await seedTask({ title: '重载后继续的卡' })
    const started = await env1.exec({ action: 'start', task: task.identifier, cwd: SANDBOX, autoReview: false, timeoutSeconds: 0.06 })
    env1.send(started.run.sessionId, assistant([textBlock('阶段小结：重载前已完成探查，下一步改 b.mjs')]))
    await waitFor(async () => {
      const run = (await env1.exec({ action: 'status', runId: started.run.runId })).run
      return run.status === 'timed_out' && run.timeoutContinuePending === true
    }, { label: '等待重载前的自动续跑' })

    await env1.cleanup()
    const persisted = JSON.parse(readFileSync(join(SANDBOX, 'storages', 'dsh-bao', 'subtasks.json'), 'utf8'))
    const saved = persisted.runs.find((run) => run.runId === started.run.runId)
    assert.ok(saved, '重载前运行记录应已落盘')
    assert.equal(saved.status, 'timed_out')
    assert.equal(saved.autoContinuationCanceled, false)
    assert.ok(Number.isFinite(saved.autoContinuationDueAt), '等待中的到期时间应随记录落盘')
    assert.equal(env1.log.created.length, 1)

    env2 = makeEnv({ subtaskTimeoutAutoContinue: true, subtaskTimeoutMaxContinuations: 1, subtaskTimeoutContinueDelayMs: delayMs })
    await waitFor(() => env2.log.created.length === 1, { label: '重载后自动恢复等待中的续跑' })
    const resumedPrompt = env2.log.followups.find((item) => item.sessionId === env2.log.created[0].sessionId).message.content[0].text
    assert.match(resumedPrompt, /第 1 次自动续跑/)
    assert.match(resumedPrompt, /阶段小结：重载前已完成探查/)

    const resumed = (await env2.exec({ action: 'status', task: task.identifier })).run
    assert.equal(resumed.status, 'running')
    assert.equal(resumed.attempt, 2)
    assert.equal(resumed.autoContinuedFrom, started.run.runId)
    const old = (await env2.exec({ action: 'status', runId: started.run.runId })).run
    assert.equal(old.status, 'timed_out')
    assert.equal(old.timeoutContinuePending, false)
    assert.match(old.error, /已自动续跑/)
  } finally {
    if (env2 !== null) await env2.cleanup()
  }
})

// ── v0.21：真子智能体并行编排 / 父回合 yield 不算完成 / 时限收紧 ──

const { analyzeSubagents } = await import('../lib/subtask-parallel.mjs')
const { buildWorkerPrompt: buildPromptForTest, DEFAULT_TIMEOUT_MINUTES: DEFAULT_T_MIN, MAX_TIMEOUT_MS: MAX_T_MS, MAX_AUTO_CONTINUATIONS: MAX_AUTO_C, resolveTimeoutMs: resolveT } = await import('../lib/subtask-render.mjs')

const toolResult = (toolCallId, payload) => ({
  type: 'tool/result',
  data: { message: { isError: false, toolCallId, content: [{ type: 'text', text: typeof payload === 'string' ? payload : JSON.stringify(payload) }] } },
})
const settledNotice = (name, stopReason = 'completed', text = '') => ({
  type: 'user/message',
  data: {
    source: { kind: 'subagent-settled', stopReason },
    message: { content: [{ type: 'text', text: text === '' ? 'Background subagent ' + name + ' settled (' + stopReason + ').' : text }] },
  },
})
const parallelCalls = () => assistant([
  toolCallBlock('call-alpha', 'subagent', { name: 'alpha', prompt: '调研模块 A' }),
  toolCallBlock('call-beta', 'subagent_fork', { name: 'beta', prompt: '实现模块 B' }),
])

test('analyzeSubagents：并行激活、逐个结算、父回合 yield 与新回合处理结算通知', () => {
  const events = [
    parallelCalls(),
    toolResult('call-alpha', { kind: 'activation', name: 'alpha' }),
    toolResult('call-beta', { kind: 'activation', name: 'beta' }),
    assistant([textBlock('已同时派出两个子智能体，等它们结算后汇总。')]),
    turnEnd('completed'), // 父回合 yield
  ]
  const yielded = analyzeSubagents(events)
  assert.equal(yielded.started, 2)
  assert.equal(yielded.settled, 0)
  assert.deepEqual(yielded.active, ['alpha', 'beta'])
  assert.equal(yielded.waitingForSubagents, true, '子智能体仍活跃时父回合结束不能算完成')

  events.push(settledNotice('alpha', 'completed'))
  const oneDone = analyzeSubagents(events)
  assert.deepEqual(oneDone.active, ['beta'])
  assert.equal(oneDone.settled, 1)
  assert.equal(oneDone.waitingForSubagents, true, '还有一个在跑')

  events.push(settledNotice('beta', 'error'))
  const allSettledLate = analyzeSubagents(events)
  assert.deepEqual(allSettledLate.active, [])
  assert.equal(allSettledLate.settled, 2)
  assert.equal(allSettledLate.failed, 1, 'stopReason=error 计为失败')
  assert.equal(allSettledLate.waitingForSubagents, true, '结算通知晚于父回合结束，必须等父回合新开一轮处理')

  events.push(assistant([textBlock('汇总：alpha 完成，beta 失败，已跳过 beta 相关部分。')]), turnEnd('completed'))
  const processed = analyzeSubagents(events)
  assert.equal(processed.waitingForSubagents, false, '父回合处理完结算后才是真完成')
  assert.equal(processed.failed, 1)

  // send_message 续聊已结算的子智能体会重新激活，之后还要再等一次结算与父回合处理。
  events.push(
    assistant([toolCallBlock('call-resume', 'send_message', { agent: 'alpha', message: '补一个对比实验' })]),
    toolResult('call-resume', { ok: true }),
  )
  const resumed = analyzeSubagents(events)
  assert.deepEqual(resumed.active, ['alpha'])
  assert.equal(resumed.resumed, 1)
  assert.equal(resumed.waitingForSubagents, true)

  events.push(settledNotice('alpha', 'completed'), assistant([textBlock('补充实验结果已合并。')]), turnEnd('completed'))
  assert.equal(analyzeSubagents(events).waitingForSubagents, false)
})

test('analyzeSubagents：兼容渲染文本启动结果，识别不了的结算通知不吞掉等待态', () => {
  const events = [
    assistant([toolCallBlock('c1', 'subagent', { name: 'gamma' })]),
    toolResult('c1', 'started subagent gamma'),
    assistant([toolCallBlock('c2', 'subagent', { name: 'delta' })]),
    toolResult('c2', JSON.stringify({ kind: 'activation', name: 'delta' })),
  ]
  const started = analyzeSubagents(events)
  assert.deepEqual(started.active, ['gamma', 'delta'])
  assert.equal(started.started, 2)

  events.push(turnEnd('completed'), { type: 'user/message', data: { source: { kind: 'subagent-settled', stopReason: 'completed' }, message: { content: [{ type: 'text', text: 'Something settled.' }] } } })
  const unknown = analyzeSubagents(events)
  assert.deepEqual(unknown.active, ['gamma', 'delta'], '多个子智能体并行时，认不出是谁的结算通知不能误结掉任何一个')
  assert.equal(unknown.settled, 0)
  assert.equal(unknown.unmatchedSettlements, 1)
  assert.equal(unknown.waitingForSubagents, true)
})

test('并行子智能体：父回合 yield 后不起审核，等全部结算且父回合汇总后才进 in_review 与审核', async () => {
  const env = makeEnv({ subtaskAutoReview: true })
  try {
    const task = await seedTask({ title: '并行子智能体的卡' })
    const started = await env.exec({ action: 'start', task: task.identifier, cwd: SANDBOX })
    const sessionId = started.run.sessionId
    const prompt = env.log.followups.find((item) => item.sessionId === sessionId).message.content[0].text
    assert.match(prompt, /并行拆解与子智能体编排/)
    assert.match(prompt, /同一条助手消息里同时发出多个/)
    assert.match(prompt, /subagent_fork/)
    assert.match(prompt, /超时预算：20 分钟/)

    env.send(
      sessionId,
      parallelCalls(),
      toolResult('call-alpha', { kind: 'activation', name: 'alpha' }),
      toolResult('call-beta', { kind: 'activation', name: 'beta' }),
      assistant([textBlock('已同时派出 alpha 与 beta，等它们结算后汇总。')]),
      turnEnd('completed'),
    )
    await waitFor(async () => (await env.exec({ action: 'status', runId: started.run.runId })).run.waitingForSubagents === true, { label: '等待子智能体等待态' })
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 90))
    let run = (await env.exec({ action: 'status', runId: started.run.runId })).run
    assert.equal(run.status, 'running', '父回合 yield 后保持 running')
    assert.equal(run.waitingForSubagents, true)
    assert.equal(env.log.created.length, 1, '子智能体还活跃时不能启动审核会话')
    assert.equal((await createLocalBackend().getTask(task.id)).status, 'in_progress')

    env.send(sessionId, settledNotice('alpha', 'completed'))
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 90))
    run = (await env.exec({ action: 'status', runId: started.run.runId })).run
    assert.equal(run.status, 'running', '只剩一个仍在跑也不能完成')
    assert.equal(env.log.created.length, 1)

    // beta 在父回合 yield 之后才结算：通知晚于最后一次 turn/end，必须等父回合新开一轮处理。
    env.send(sessionId, settledNotice('beta', 'error'))
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 90))
    run = (await env.exec({ action: 'status', runId: started.run.runId })).run
    assert.equal(run.status, 'running', '结算通知未被父回合处理前不能完成')
    assert.equal(env.log.created.length, 1)

    env.send(
      sessionId,
      assistant([textBlock('汇总：alpha 完成，beta 失败，已跳过 beta 相关部分并说明影响。')]),
      turnEnd('completed'),
    )
    await waitFor(() => env.log.created.length === 2, { label: '全部结算并汇总后才启动独立审核会话' })
    await waitFor(async () => (await env.exec({ action: 'status', runId: started.run.runId })).run.status === 'reviewing', { label: '进入审核中' })
    run = (await env.exec({ action: 'status', runId: started.run.runId })).run
    assert.equal(run.waitingForSubagents, false)
    assert.equal(env.log.created[1].meta.agentPreset, 'bao', '审核由独立只读审核会话执行')
    assert.equal((await createLocalBackend().getTask(task.id)).status, 'in_review')
    const bodies = (await createLocalBackend().getComments(task.id)).map((comment) => comment.body).join('\n')
    assert.match(bodies, /子智能体（实测事件）：启动 2 次 · 已结算 2 个（其中异常\/失败 1 个）/)
    assert.match(bodies, /`alpha`：已结算（completed）/)
    assert.match(bodies, /`beta`：已结算（error）/)
    assert.match(bodies, /汇总：alpha 完成，beta 失败/)
  } finally {
    await env.cleanup()
  }
})

test('时限收紧：默认 20 分钟、单次硬上限 2 小时、自动续跑最多 2 次', async () => {
  assert.equal(DEFAULT_T_MIN, 20)
  assert.equal(MAX_T_MS, 2 * 60 * 60 * 1000)
  assert.equal(MAX_AUTO_C, 2)
  assert.equal(resolveT({ timeoutMinutes: 1 }, 20 * 60 * 1000), 60000)
  assert.equal(resolveT({ timeoutMinutes: 99999 }, 20 * 60 * 1000), MAX_T_MS, '单次预算被夹到 2 小时')
  assert.equal(resolveT({ timeoutSeconds: 999999 }, 20 * 60 * 1000), MAX_T_MS)

  // 开始事件的摘要里直接能看到默认预算；工具 schema 也写明默认与上限。
  const env = makeEnv({ subtaskAutoReview: false })
  try {
    const task = await seedTask({ title: '默认时限的卡' })
    const started = await env.exec({ action: 'start', task: task.identifier, cwd: SANDBOX })
    assert.equal(started.run.timeoutMs, 20 * 60 * 1000)
    assert.match(started.summary, /超时 20 分钟/)
    const schema = env.tool.parameters.properties
    assert.match(schema.timeoutMinutes.description, /默认 20 分钟/)
    assert.match(schema.timeoutMinutes.description, /硬上限 2 小时/)
    const over = await env.exec({ action: 'status' })
    assert.equal(over.runs[0].timeoutMs, 20 * 60 * 1000)
  } finally {
    await env.cleanup()
  }
})

test('v0.24 默认：未配置时 start 不自动起审核，完成后停在 awaiting_review 等人工发起', async () => {
  const env = makeEnv({}, { rawDefaults: true })
  try {
    const task = await seedTask({ title: '默认轻量的卡' })
    const started = await env.exec({ action: 'start', task: task.identifier, cwd: SANDBOX })
    assert.equal(started.ok, true)
    pushWorkerDone(env, started.run.sessionId, '完成初版')
    const waiting = await waitFor(async () => {
      const status = await env.exec({ action: 'status', runId: started.run.runId })
      return status.run.status === 'awaiting_review' ? status : undefined
    }, { label: '执行完等待审核' })
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 80))
    assert.equal(env.log.created.length, 1, '默认不自动创建审核会话')
    assert.equal(waiting.run.cardStatus, 'in_review')
    assert.equal((await createLocalBackend().getTask(task.id)).status, 'in_review')
  } finally {
    await env.cleanup()
  }
})
