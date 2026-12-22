import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 等待项静音：只影响分诊，不改卡；落盘 snoozes.json；重启保持；到期自动恢复。
process.env.DSH_BAO_NO_SECRETS = '1'
process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'dsh-bao-snooze-'))
process.env.DSH_BAO_LOCAL_STORE = mkdtempSync(join(tmpdir(), 'dsh-bao-snooze-store-'))

const { apply } = await import('../lib/index.mjs')
const { createLocalBackend } = await import('../lib/backends/local.mjs')

function mockCtx() {
  const tools = []
  const disposers = []
  return {
    tools,
    disposers,
    ctx: {
      tools: {
        register(tool) {
          tools.push(tool)
          return () => {}
        },
      },
      systemPrompt: {
        section() {
          return () => {}
        },
      },
      webServer: {
        register() {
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

function mount() {
  const mock = mockCtx()
  apply(mock.ctx, { backend: 'local', pollMinutes: 60, subtaskPollMs: 60000 })
  const tools = new Map(mock.tools.map((tool) => [tool.name, tool]))
  return {
    tool: (name) => tools.get(name),
    async dispose() {
      for (const dispose of [...mock.disposers].reverse()) {
        try {
          await dispose()
        } catch {
          // 单个清理失败不阻塞其余清理。
        }
      }
    },
  }
}

test('bao_triage 静音等待卡：只影响分诊、不改状态，落盘并在重启后保持，可恢复也可以自然到期', async () => {
  const backend = createLocalBackend()
  const waiting = await backend.createTask({ title: '等你确认方案', status: 'backlog', labels: ['intake:prepared'] })
  const normal = await backend.createTask({ title: '普通待办', status: 'todo' })
  const snoozesFile = join(process.env.DSH_HOME, 'storages', 'dsh-bao', 'snoozes.json')

  // 第一次装配：静音。
  const first = mount()
  try {
    const overview = await first.tool('bao_triage').execute({ action: 'overview' })
    assert.equal(overview.counts.waitingUser, 1)
    assert.equal(overview.counts.snoozed, 0)

    await assert.rejects(
      first.tool('bao_triage').execute({ action: 'snooze', task: normal.identifier, hours: 4 }),
      /只有/,
    )
    await assert.rejects(
      first.tool('bao_triage').execute({ action: 'snooze', task: waiting.identifier, hours: 0 }),
      /1.*720|小时/,
    )

    const snoozed = await first.tool('bao_triage').execute({
      action: 'snooze',
      task: waiting.identifier,
      hours: 4,
      reason: '等供应商回复',
    })
    assert.match(snoozed.notice, /已静音 LOCAL-1/)
    assert.match(snoozed.notice, /状态未改变/)
    assert.equal(snoozed.counts.waitingUser, 0)
    assert.equal(snoozed.counts.snoozed, 1)
    assert.equal(snoozed.focus.some((item) => item.taskId === waiting.id), false)
    assert.equal(snoozed.attention.some((item) => item.taskId === waiting.id), false)
    assert.equal(snoozed.snoozed[0].taskId, waiting.id)
    assert.equal(snoozed.snoozed[0].note, '等供应商回复')

    // 卡本身不动：状态、版本、标签都保持原样。
    const after = await backend.getTask(waiting.id)
    assert.equal(after.status, 'backlog')
    assert.equal(after.version, 1)
    assert.deepEqual(after.labels, ['intake:prepared'])

    assert.equal(existsSync(snoozesFile), true)
    const stored = JSON.parse(readFileSync(snoozesFile, 'utf8'))
    assert.ok(stored[waiting.id].until > Date.now() + 3 * 3600 * 1000)
    assert.equal(stored[waiting.id].reason, '等供应商回复')
  } finally {
    await first.dispose()
  }

  // 重启（重新 apply）：静音仍在。
  const second = mount()
  try {
    const overview = await second.tool('bao_triage').execute({ action: 'overview' })
    assert.equal(overview.counts.waitingUser, 0)
    assert.equal(overview.counts.snoozed, 1)
    assert.equal(overview.snoozed[0].taskId, waiting.id)

    const resumed = await second.tool('bao_triage').execute({ action: 'unsnooze', task: waiting.identifier })
    assert.match(resumed.notice, /已恢复提醒/)
    assert.equal(resumed.counts.waitingUser, 1)
    assert.equal(resumed.counts.snoozed, 0)
    assert.equal(resumed.focus.some((item) => item.taskId === waiting.id), true)
  } finally {
    await second.dispose()
  }

  // 再静音后手写成已过期：新装配时自动丢弃，等待恢复。
  const third = mount()
  try {
    await third.tool('bao_triage').execute({ action: 'snooze', task: waiting.identifier, hours: 4 })
  } finally {
    await third.dispose()
  }
  const expired = JSON.parse(readFileSync(snoozesFile, 'utf8'))
  expired[waiting.id].until = Date.now() - 1000
  writeFileSync(snoozesFile, JSON.stringify(expired), 'utf8')

  const fourth = mount()
  try {
    const overview = await fourth.tool('bao_triage').execute({ action: 'overview' })
    assert.equal(overview.counts.snoozed, 0)
    assert.equal(overview.counts.waitingUser, 1)
    const cleared = await fourth.tool('bao_triage').execute({ action: 'unsnooze', task: waiting.identifier })
    assert.match(cleared.notice, /没有静音记录/)
  } finally {
    await fourth.dispose()
  }
})
