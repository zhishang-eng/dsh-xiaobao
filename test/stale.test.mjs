import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 回归守卫：看板中途挂掉时，绝不允许把「有数据的时刻」静默换成一个空的本地清单。
// 这里用真实 HTTP 桩模拟看板，跑真实的 apply() + 路由处理器。
process.env.DSH_BAO_NO_SECRETS = '1'
// 关键隔离：STORAGE_DIR 由 DSH_HOME 决定，必须在 import 之前指到临时目录，
// 否则测试会拿假数据覆盖真实的 ~/.dsh/storages/dsh-bao/triage.json。
const SANDBOX = mkdtempSync(join(tmpdir(), 'dsh-bao-test-'))
process.env.DSH_HOME = SANDBOX

const { apply } = await import('../lib/index.mjs')

function mockCtx() {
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
    },
  }
}

const PROJECTS = [{ id: 'p-test', name: '测试项目', workspacePath: '' }]
const TASKS = [{ id: 't-1', identifier: 'T-1', projectId: 'p-test', title: '一条真实任务', status: 'todo', priority: 'high' }]

function startBoard() {
  const server = createServer((req, res) => {
    const url = String(req.url ?? '')
    res.setHeader('content-type', 'application/json; charset=utf-8')
    if (url.startsWith('/api/projects')) return res.end(JSON.stringify({ projects: PROJECTS }))
    if (url.startsWith('/api/tasks/')) return res.end(JSON.stringify({ comments: [] }))
    if (url.startsWith('/api/tasks')) return res.end(JSON.stringify({ tasks: TASKS }))
    res.statusCode = 404
    res.end('{}')
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }))
  })
}

/** 造一对假的 req/res，直接调路由处理器。 */
function callRoute(route, port, query) {
  return new Promise((resolve, reject) => {
    const chunks = []
    const req = {
      method: 'GET',
      url: route.path + (query ?? ''),
      socket: { remoteAddress: '127.0.0.1' },
      headers: { host: '127.0.0.1:' + port },
    }
    const res = {
      statusCode: 200,
      setHeader() {},
      end(body) {
        try {
          resolve({ status: res.statusCode, body: JSON.parse(String(body ?? '{}')) })
        } catch (error) {
          reject(error)
        }
      },
    }
    Promise.resolve(route.handler(req, res)).catch(reject)
  })
}

test('看板中途挂掉：保留旧快照 + 标 stale，且不把数据时刻刷新成「刚刚」', async () => {
  const { server, port } = await startBoard()
  const mock = mockCtx()
  const apiBase = 'http://127.0.0.1:' + port

  apply(mock.ctx, { apiBase, pollMinutes: 60, wecomBotId: '', wecomBotSecret: '' })
  const route = mock.routes.find((item) => item.path === '/api/dsh-bao/triage')
  assert.ok(route !== undefined, '没注册分诊路由')

  try {
    // 1) 看板在线：读到真实数据
    const first = await callRoute(route, port, '?force=1')
    assert.equal(first.status, 200)
    assert.equal(first.body.backend, 'taskboard')
    assert.equal(first.body.stale, false)
    assert.equal(first.body.triage.projects[0].name, '测试项目')
    assert.equal(first.body.triage.counts.open, 1)
    const dataAt = first.body.fetchedAt
    assert.ok(Date.parse(dataAt) > 0, 'fetchedAt 应是可解析的时间')

    // 2) 看板挂掉：仍走看板后端，返回旧快照并标 stale
    await new Promise((resolve) => server.close(resolve))
    const second = await callRoute(route, port, '?force=1')
    assert.equal(second.status, 200)
    assert.equal(second.body.stale, true, '看板不可达时必须标 stale')
    assert.equal(second.body.backend, 'taskboard', '不能因为一次探测失败就切成本地清单')
    assert.equal(second.body.triage.projects[0].name, '测试项目', '旧快照必须保留')
    assert.equal(second.body.triage.counts.open, 1)
    assert.equal(second.body.fetchedAt, dataAt, 'stale 时数据时刻不能前进（否则面板会显示「刚刚的快照」）')
    assert.match(String(second.body.error), /看板暂时不可达/)

    // 3) 15s 内再请求：不能再探测一轮（否则面板每次刷新白等 5s+）
    const started = Date.now()
    const third = await callRoute(route, port, '')
    const elapsed = Date.now() - started
    assert.equal(third.body.stale, true)
    assert.equal(third.body.triage.projects[0].name, '测试项目')
    assert.ok(elapsed < 1000, 'stale 状态下未强制刷新应直接返回快照，实际耗时 ' + elapsed + 'ms')
  } finally {
    await new Promise((resolve) => server.close(resolve))
    for (const dispose of mock.disposers) dispose()
    rmSync(SANDBOX, { recursive: true, force: true })
  }
})
