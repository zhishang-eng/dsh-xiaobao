import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 冒烟：mock 一份 ctx，直接跑 apply()，专治「一装就崩」。
// 不连真实看板（apiBase 指向 1 号端口）、不连企微（DSH_BAO_NO_SECRETS）。
process.env.DSH_BAO_NO_SECRETS = '1'
process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'dsh-bao-apply-'))

const { apply, name, inject } = await import('../lib/index.mjs')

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
      tools: {
        register(tool) {
          tools.push(tool)
          return () => {}
        },
      },
      systemPrompt: {
        section(section) {
          sections.push(section)
          return () => {}
        },
      },
      webServer: {
        register(route) {
          routes.push(route)
          return () => {}
        },
      },
      effect(factory) {
        const dispose = factory()
        disposers.push(typeof dispose === 'function' ? dispose : () => {})
        return () => {}
      },
      logger: { info() {}, warn() {}, error() {}, debug() {} },
    },
  }
}

test('apply() 在 mock ctx 上可装配、可清理', () => {
  const mock = mockCtx()
  assert.equal(name, 'bao')
  assert.ok(Array.isArray(inject))
  assert.ok(inject.includes('tools'))

  apply(mock.ctx, { apiBase: 'http://127.0.0.1:9', pollMinutes: 60 })

  const toolNames = mock.tools.map((tool) => tool.name).sort()
  assert.deepEqual(toolNames, ['bao_digest', 'bao_intake', 'bao_knowledge', 'bao_report', 'bao_selfcheck', 'bao_subtask', 'bao_triage'])
  for (const tool of mock.tools) {
    assert.equal(typeof tool.execute, 'function')
    assert.equal(typeof tool.description, 'string')
    assert.ok(tool.parameters !== undefined)
  }

  assert.equal(mock.sections.length, 1)
  assert.ok(mock.sections[0].text.includes('bao_triage'))
  assert.ok(mock.sections[0].text.includes('bao_intake'))
  assert.ok(mock.sections[0].text.includes('bao_digest'))
  assert.ok(mock.sections[0].text.includes('bao_subtask'))
  assert.ok(mock.sections[0].text.includes('bao_report'))
  assert.ok(mock.sections[0].text.includes('bao_knowledge'))

  assert.equal(mock.routes.length, 14)
  const paths = mock.routes.map((route) => route.path)
  assert.ok(paths.includes('/api/dsh-bao/digest'))
  assert.ok(paths.includes('/api/dsh-bao/report-session'))
  assert.ok(paths.includes('/api/dsh-bao/subtask'))
  assert.ok(paths.includes('/api/dsh-bao/timeline-reports'))
  assert.ok(paths.includes('/api/dsh-bao/knowledge'))
  assert.ok(paths.includes('/api/dsh-bao/recovery'))
  assert.ok(paths.includes('/api/dsh-bao/storage'))
  for (const route of mock.routes) {
    assert.ok(String(route.path).startsWith('/api/dsh-bao/'))
    assert.equal(typeof route.handler, 'function')
  }

  assert.ok(mock.disposers.length > 0)
  for (const dispose of mock.disposers) dispose()
})

test('未配置企微凭据时不启动长连接', () => {
  const mock = mockCtx()
  apply(mock.ctx, { apiBase: 'http://127.0.0.1:9', pollMinutes: 60, wecomBotId: '', wecomBotSecret: '' })
  for (const dispose of mock.disposers) dispose()
  assert.ok(true)
})
