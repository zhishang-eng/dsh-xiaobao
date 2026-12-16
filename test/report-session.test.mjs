import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 面板「小宝模式汇报」一键入口：POST /api/dsh-bao/report-session
// 必须真走 ctx.agents.create + agentPresets.mount('bao') + followup，
// 且预设没注册（没重启 DSH）时要说人话，不能静默失败。
process.env.DSH_BAO_NO_SECRETS = '1'
const SANDBOX = mkdtempSync(join(tmpdir(), 'dsh-bao-report-'))
process.env.DSH_HOME = SANDBOX

const { apply } = await import('../lib/index.mjs')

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
      // cordis 的可选服务读取：claim-executor 也这么用（ctx.get(name) 不强制声明 inject）。
      get(name) { return services?.[name] },
    },
  }
}

/** 造一对假的 req/res，直接调路由处理器；method/body 可指定。 */
function callRoute(route, { method = 'GET', query = '', body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? '' : JSON.stringify(body)
    const listeners = {}
    const req = {
      method,
      url: route.path + query,
      socket: { remoteAddress: '127.0.0.1' },
      headers: { host: '127.0.0.1:1', 'content-type': 'application/json' },
      on(event, fn) {
        listeners[event] = fn
        return req
      },
      destroy() {},
    }
    const res = {
      statusCode: 200,
      setHeader() {},
      end(text) {
        try {
          resolve({ status: res.statusCode, body: JSON.parse(String(text ?? '{}')) })
        } catch (error) {
          reject(error)
        }
      },
    }
    Promise.resolve(route.handler(req, res)).catch(reject)
    // 触发 body 读取
    if (payload !== '') listeners.data?.(Buffer.from(payload, 'utf8'))
    listeners.end?.()
  })
}

function makeAgents(log) {
  return {
    async create(options) {
      log.created.push(options)
      return {
        agent: {
          followup(message) { log.followups.push(message) },
        },
        async dispose() { log.disposed += 1 },
      }
    },
  }
}

test('report-session：走 agents.create + mount(bao) + followup，并返回 sessionId', async () => {
  const log = { created: [], followups: [], mounted: [], disposed: 0 }
  const services = {
    agents: makeAgents(log),
    agentPresets: {
      async resolve(id) { return id === 'bao' ? { id: 'bao' } : null },
      async mount(agentCtx, id) { log.mounted.push({ agentCtx, id }) },
    },
    agentDefaultModel: {
      currentSelection() { return { provider: 'deepseek-official', model: 'deepseek-v4', reasoningEffort: 'medium' } },
    },
    sessions: { get() { return { snapshotEvents() { return [{ type: 'turn/end' }] } } } },
  }
  const mock = mockCtx(services)
  apply(mock.ctx, { apiBase: 'http://127.0.0.1:9', pollMinutes: 60 })
  const route = mock.routes.find((item) => item.path === '/api/dsh-bao/report-session')
  assert.ok(route !== undefined, '没注册 report-session 路由')

  try {
    const res = await callRoute(route, { method: 'POST', body: {} })
    assert.equal(res.status, 200, JSON.stringify(res.body))
    assert.equal(res.body.ok, true)
    assert.equal(res.body.preset, 'bao')
    assert.match(String(res.body.sessionId), /^[0-9a-f-]{36}$/)

    assert.equal(log.created.length, 1)
    const created = log.created[0]
    assert.equal(created.sessionId, res.body.sessionId)
    assert.equal(created.meta.agentPreset, 'bao', '会话 meta 必须带上 agentPreset=bao')
    assert.equal(created.meta.cwd, res.body.cwd)
    assert.equal(created.agentOptions.provider, 'deepseek-official')
    assert.equal(created.agentOptions.model, 'deepseek-v4')
    assert.equal(typeof created.setup, 'function', '必须给 setup 回调来 mount preset')

    await created.setup({ fake: 'agentCtx' })
    assert.equal(log.mounted.length, 1)
    assert.equal(log.mounted[0].id, 'bao')

    assert.equal(log.followups.length, 1)
    const msg = log.followups[0]
    assert.equal(msg.role, 'user')
    assert.match(String(msg.id), /^[0-9a-f-]{36}$/, '消息必须带稳定 id（会话日志回放要求）')
    assert.equal(msg.content[0].type, 'text')
    assert.match(msg.content[0].text, /汇报/)

    // 回合已结束（sessions.get 返回 turn/end）→ 句柄会被释放
    await new Promise((resolve) => setTimeout(resolve, 800))
    assert.equal(log.disposed, 1, '回合结束后应 dispose 句柄，避免常驻')
  } finally {
    for (const dispose of mock.disposers) await dispose()
    rmSync(SANDBOX, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('report-session：预设未注册（没重启 DSH）→ 503 且说清原因，不建会话', async () => {
  const log = { created: [], followups: [], mounted: [], disposed: 0 }
  const services = {
    agents: makeAgents(log),
    agentPresets: {
      async resolve() { return null },
      async mount() {},
    },
  }
  const mock = mockCtx(services)
  apply(mock.ctx, { apiBase: 'http://127.0.0.1:9', pollMinutes: 60 })
  const route = mock.routes.find((item) => item.path === '/api/dsh-bao/report-session')

  try {
    const res = await callRoute(route, { method: 'POST', body: {} })
    assert.equal(res.status, 503)
    assert.equal(res.body.ok, false)
    assert.match(res.body.error, /还没注册/)
    assert.match(res.body.error, /重启 DSH/)
    assert.equal(log.created.length, 0, '预设没注册时不能建半截会话')
  } finally {
    for (const dispose of mock.disposers) await dispose()
    rmSync(SANDBOX, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('report-session：宿主没有 agents 服务 → 503；非 POST → 405', async () => {
  const mock = mockCtx({})
  apply(mock.ctx, { apiBase: 'http://127.0.0.1:9', pollMinutes: 60 })
  const route = mock.routes.find((item) => item.path === '/api/dsh-bao/report-session')

  try {
    const wrong = await callRoute(route, { method: 'GET' })
    assert.equal(wrong.status, 405)

    const res = await callRoute(route, { method: 'POST', body: {} })
    assert.equal(res.status, 503)
    assert.equal(res.body.ok, false)
    assert.match(res.body.error, /agents/)
  } finally {
    for (const dispose of mock.disposers) await dispose()
    rmSync(SANDBOX, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('selfcheck 带 preset 项：已注册 → ok；未注册 → 失败且给出重启提示', async () => {
  const board = createServer((req, res) => {
    res.setHeader('content-type', 'application/json; charset=utf-8')
    const url = String(req.url ?? '')
    if (url.startsWith('/api/projects')) return res.end(JSON.stringify({ projects: [] }))
    if (url.startsWith('/api/tasks/')) return res.end(JSON.stringify({ comments: [] }))
    res.end(JSON.stringify({ tasks: [] }))
  })
  await new Promise((resolve) => board.listen(0, '127.0.0.1', resolve))
  const apiBase = 'http://127.0.0.1:' + board.address().port

  async function runSelfcheck(resolveValue) {
    const log = { created: [], followups: [], mounted: [], disposed: 0 }
    const services = {
      agents: makeAgents(log),
      agentPresets: {
        async resolve() { return resolveValue },
        async mount() {},
      },
    }
    const mock = mockCtx(services)
    apply(mock.ctx, { apiBase, pollMinutes: 60 })
    const route = mock.routes.find((item) => item.path === '/api/dsh-bao/selfcheck')
    try {
      const res = await callRoute(route, { method: 'GET' })
      assert.equal(res.status, 200)
      return res.body
    } finally {
      for (const dispose of mock.disposers) await dispose()
    }
  }

  try {
    const good = await runSelfcheck({ id: 'bao' })
    const goodCheck = good.checks.find((check) => check.id === 'preset')
    assert.ok(goodCheck !== undefined, 'selfcheck 缺少 preset 项')
    assert.equal(goodCheck.ok, true)

    const bad = await runSelfcheck(null)
    const badCheck = bad.checks.find((check) => check.id === 'preset')
    assert.equal(badCheck.ok, false)
    assert.match(badCheck.detail, /重启 DSH/)
  } finally {
    await new Promise((resolve) => board.close(resolve))
    rmSync(SANDBOX, { recursive: true, force: true })
  }
})
