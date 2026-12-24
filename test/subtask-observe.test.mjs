import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'

// v0.9：子任务可观测三件套——状态变化通知、运行记录持久化/中断恢复、面板 HTTP 路由。
// 独立临时 DSH_HOME + 本地清单后端，绝不触碰真实 ~/.dsh 存储。
process.env.DSH_BAO_NO_SECRETS = '1'
const SANDBOX = mkdtempSync(join(tmpdir(), 'dsh-bao-observe-'))
process.env.DSH_HOME = SANDBOX
process.env.DSH_BAO_LOCAL_STORE = join(SANDBOX, 'store')

const { apply } = await import('../lib/index.mjs')
const { createLocalBackend } = await import('../lib/backends/local.mjs')

function mockCtx(services) {
  const tools = []
  const sections = []
  const routes = []
  const disposers = []
  return {
    tools,
    sections,
    routes,
    disposers,
    ctx: {
      tools: { register(tool) { tools.push(tool); return () => {} } },
      systemPrompt: { section(section) { sections.push(section); return () => {} } },
      webServer: { register(route) { routes.push(route); return () => {} } },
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
  const asks = []
  // 宿主确认卡替身：默认选第一个选项（批准 / 确认验收）。测试可覆盖。
  let answer = (question) => [question.options?.[0]?.label ?? '']
  const userQuestions = {
    asks,
    setAnswer(fn) { answer = fn },
    async ask(request) {
      asks.push(request)
      const question = request.questions?.[0] ?? {}
      return { answers: [{ id: question.id, selected: await answer(question, request) }] }
    },
  }
  userQuestions.askTimed = async (request, callId, timeoutMs) => userQuestions.ask(request)
  const eventsBySession = new Map()
  const services = {
    userQuestions,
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
  apply(mock.ctx, { backend: 'local', pollMinutes: 60, subtaskPollMs: 15, reviewPreset: 'bao', subtaskAllowedRoots: [SANDBOX], subtaskAutoReview: true, ...overrides })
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
    setAnswer: (fn) => userQuestions.setAnswer(fn),
    exec: (args, exec = { agent: { id: 'test-root-session' }, callId: 'call-test' }) => tool.execute(args, exec),
    send: (sessionId, ...events) => { eventsBySession.get(sessionId).push(...events) },
    cleanup: async () => { for (const dispose of mock.disposers) await dispose() },
  }
}

const assistant = (content) => ({ type: 'assistant/message', data: { message: { content } } })
const textBlock = (text) => ({ type: 'text', text })
const turnEnd = () => ({ type: 'turn/end', data: { reason: { kind: 'completed' } } })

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
  await backend.addComment(task.id, [
    '<!-- dsh-brief:v1 -->',
    '```json',
    JSON.stringify({
      goal: '完成测试卡要求的功能并验证',
      deliverables: ['可运行的实现与通过的测试'],
      acceptance: ['运行 node --test 全部通过'],
      writeScopes: ['.'],
    }),
    '```',
  ].join('\n'))
  return task
}

function pushWorkerDone(env, sessionId, text) {
  env.send(sessionId, assistant([textBlock(text)]))
  env.send(sessionId, turnEnd())
}

function pushReviewDone(env, sessionId, text) {
  env.send(sessionId, assistant([textBlock(text)]))
  env.send(sessionId, turnEnd())
}

function callRoute(route, { method = 'GET', url, body, remoteAddress = '127.0.0.1', host = 'localhost' } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))])
    req.method = method
    req.url = url
    req.headers = { host }
    req.socket = { remoteAddress }
    const res = {
      statusCode: 0,
      headers: {},
      chunks: [],
      ended: false,
      setHeader(key, value) { this.headers[key] = value },
      end(chunk) { if (chunk !== undefined) this.chunks.push(String(chunk)); this.ended = true },
    }
    Promise.resolve(route.handler(req, res)).then(() => {
      const raw = res.chunks.join('')
      resolvePromise({ status: res.statusCode, headers: res.headers, raw, json: JSON.parse(raw === '' ? '{}' : raw) })
    }, rejectPromise)
  })
}

test('v0.9 通知：通过审核 / 审核退改 / 手动审核待发起 都推 IM，中间态不刷屏', async () => {
  const originalFetch = globalThis.fetch
  const sent = []
  globalThis.fetch = async (url, init) => {
    sent.push({ url: String(url), body: JSON.parse(String(init?.body ?? '{}')) })
    return { ok: true, status: 200 }
  }
  const env = makeEnv({ imWebhook: 'https://hook.test/bao' })
  try {
    // 1) REVIEW: PASS → 通过审核通知
    const card1 = await seedTask({ title: '通知通过卡' })
    const started1 = await env.exec({ action: 'start', task: card1.identifier, cwd: SANDBOX })
    assert.equal(started1.run.status, 'running')
    assert.equal(sent.length, 0, 'running 中间态不应推通知')
    pushWorkerDone(env, started1.run.sessionId, '实现完成，测试通过')
    const review1 = await waitFor(() => env.log.created.find((item) => item.sessionId !== started1.run.sessionId), { label: '自动审核会话' })
    pushReviewDone(env, review1.sessionId, '所有检查通过\nREVIEW: PASS')
    const notice1 = await waitFor(() => sent.find((item) => String(item.body.text ?? '').includes('子任务通过审核')), { label: '通过审核通知' })
    assert.ok(notice1.body.text.includes(card1.identifier))
    assert.ok(notice1.body.text.includes('通知通过卡'))
    assert.ok(notice1.body.text.includes('done'))
    const passed = await env.exec({ action: 'status', runId: started1.run.runId })
    assert.equal(passed.run.status, 'passed')

    // 2) REVIEW: CHANGES → 要求修改通知（带审核意见）
    const card2 = await seedTask({ title: '通知退改卡' })
    const started2 = await env.exec({ action: 'start', task: card2.identifier, cwd: SANDBOX })
    pushWorkerDone(env, started2.run.sessionId, '第一版实现')
    const createdBefore2 = env.log.created.length
    const review2 = await waitFor(() => env.log.created[createdBefore2], { label: '第二次自动审核会话' })
    assert.ok(review2.sessionId !== review1.sessionId)
    pushReviewDone(env, review2.sessionId, '缺少边界用例\nREVIEW: CHANGES')
    const notice2 = await waitFor(() => sent.find((item) => String(item.body.text ?? '').includes('审核要求修改')), { label: '退改通知' })
    assert.ok(notice2.body.text.includes(card2.identifier))
    assert.ok(notice2.body.text.includes('缺少边界用例'))

    // 3) autoReview=false → 完成后停在 awaiting_review，提醒用户发起审核
    const card3 = await seedTask({ title: '通知待审核卡' })
    const started3 = await env.exec({ action: 'start', task: card3.identifier, cwd: SANDBOX, autoReview: false })
    pushWorkerDone(env, started3.run.sessionId, '等待人工发起审核')
    const notice3 = await waitFor(() => sent.find((item) => String(item.body.text ?? '').includes('等待你发起审核')), { label: '待审核通知' })
    assert.ok(notice3.body.text.includes(card3.identifier))
    const waiting = await env.exec({ action: 'status', runId: started3.run.runId })
    assert.equal(waiting.run.status, 'awaiting_review')

    await new Promise((resolvePromise) => setTimeout(resolvePromise, 60))
    assert.equal(sent.length, 3, '只推送三类需要人知道的结果信号')
  } finally {
    globalThis.fetch = originalFetch
    await env.cleanup()
  }
})

test('v0.9 持久化：卸载/重启后未结束的运行显示 interrupted，并可带上次证据重跑', async () => {
  const card = await seedTask({ title: '重启恢复卡' })
  const env1 = makeEnv()
  let runId
  try {
    const started = await env1.exec({ action: 'start', task: card.identifier, cwd: SANDBOX })
    runId = started.run.runId
    pushWorkerDone(env1, started.run.sessionId, '上次做到一半：lib/foo.mjs 边界用例仍失败')
    await waitFor(async () => {
      const status = await env1.exec({ action: 'status', runId })
      return status.run.status === 'reviewing'
    }, { label: '进入审核阶段' })
  } finally {
    await env1.cleanup()
  }
  const file = join(SANDBOX, 'storages', 'dsh-bao', 'subtasks.json')
  assert.ok(existsSync(file), '运行记录应落盘到 subtasks.json')
  const saved = JSON.parse(readFileSync(file, 'utf8'))
  const savedRun = saved.runs.find((item) => item.runId === runId)
  assert.ok(savedRun !== undefined, '已启动的运行应写入持久化文件')
  assert.equal(savedRun.status, 'reviewing')

  // 模拟插件重载/DSH 重启：新管理器从同一个文件恢复
  const env2 = makeEnv()
  try {
    const asksBefore = env2.asks.length
    const listed = await env2.exec({ action: 'status', runId })
    assert.equal(listed.run.status, 'interrupted')
    assert.equal(listed.run.canRerun, true)
    assert.match(String(listed.run.error), /中断/)
    const rerun = await env2.exec({ action: 'rerun', runId })
    assert.equal(rerun.ok, true)
    assert.equal(rerun.previousRunId, runId)
    assert.equal(rerun.run.attempt, 2)
    assert.equal(rerun.run.status, 'running')
    assert.equal(env2.asks.length, asksBefore, '重跑同一份简报：应按审批账本复用，不重复打扰用户')
    const followup = env2.log.followups.at(-1)
    const promptText = followup.message.content[0].text
    assert.ok(promptText.includes('上次做到一半'), '重跑提示应带入上次输出')
    assert.ok(promptText.includes(runId), '重跑提示应引用上一次 runId')

    const createdBefore = env2.log.created.length
    pushWorkerDone(env2, rerun.run.sessionId, '第二次完成')
    const review2 = await waitFor(() => env2.log.created[createdBefore], { label: '重跑后的审核会话' })
    pushReviewDone(env2, review2.sessionId, 'REVIEW: PASS')
    await waitFor(async () => {
      const status = await env2.exec({ action: 'status', runId: rerun.run.runId })
      return status.run.status === 'passed'
    }, { label: '重跑通过' })
  } finally {
    await env2.cleanup()
  }
})

test('v0.9 HTTP：/api/dsh-bao/subtask 只开放监管动作，拒绝 accept，triage 附带子任务列表', async () => {
  const env = makeEnv()
  try {
    const route = env.mock.routes.find((item) => item.path === '/api/dsh-bao/subtask')
    assert.ok(route !== undefined, '缺少 /api/dsh-bao/subtask 路由')
    const card = await seedTask({ title: '路由测试卡' })
    const started = await env.exec({ action: 'start', task: card.identifier, cwd: SANDBOX })

    const list = await callRoute(route, { url: '/api/dsh-bao/subtask' })
    assert.equal(list.status, 200)
    assert.equal(list.json.ok, true)
    assert.equal(list.json.action, 'status')
    assert.ok(list.json.runs.some((item) => item.runId === started.run.runId))

    const triageRoute = env.mock.routes.find((item) => item.path === '/api/dsh-bao/triage')
    const triage = await callRoute(triageRoute, { url: '/api/dsh-bao/triage' })
    assert.equal(triage.status, 200)
    assert.ok(Array.isArray(triage.json.subtasks), 'triage 响应应附带 subtasks 数组')
    assert.ok(triage.json.subtasks.some((item) => item.runId === started.run.runId))

    const paused = await callRoute(route, {
      method: 'POST',
      url: '/api/dsh-bao/subtask',
      body: { action: 'pause', runId: started.run.runId, reason: '面板暂停' },
    })
    assert.equal(paused.status, 200)
    assert.equal(paused.json.ok, true)
    assert.equal(paused.json.run.status, 'paused')

    const removed = await callRoute(route, {
      method: 'POST',
      url: '/api/dsh-bao/subtask',
      body: { action: 'delete', runId: started.run.runId },
    })
    assert.equal(removed.status, 200)
    assert.equal(removed.json.ok, true)
    assert.equal(removed.json.action, 'delete')
    assert.equal(removed.json.deletedRunId, started.run.runId)
    const afterDelete = await callRoute(route, { url: '/api/dsh-bao/subtask' })
    assert.equal(afterDelete.json.runs.some((item) => item.runId === started.run.runId), false)

    const denied = await callRoute(route, {
      method: 'POST',
      url: '/api/dsh-bao/subtask',
      body: { action: 'accept', runId: started.run.runId, authorizedByUser: true, authorization: '我授权你验收' },
    })
    assert.equal(denied.status, 400)
    assert.equal(denied.json.ok, false)
    assert.match(String(denied.json.error), /不提供交付验收授权/)

    const unknown = await callRoute(route, { method: 'POST', url: '/api/dsh-bao/subtask', body: { action: 'rm-rf' } })
    assert.equal(unknown.status, 400)
    assert.equal(unknown.json.ok, false)

    const outsider = await callRoute(route, { url: '/api/dsh-bao/subtask', remoteAddress: '10.0.0.9' })
    assert.equal(outsider.status, 403)

    const put = await callRoute(route, { method: 'PUT', url: '/api/dsh-bao/subtask', body: {} })
    assert.equal(put.status, 405)
  } finally {
    await env.cleanup()
  }
})

test.after(() => {
  rmSync(SANDBOX, { recursive: true, force: true })
})
