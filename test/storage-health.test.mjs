// v0.22 统一存储层 · 插件层健康检查、静音表恢复/降级联邦与跨实例写入冲突回归。
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_BAO_NO_SECRETS = '1'
const SANDBOX = mkdtempSync(join(tmpdir(), 'dsh-bao-storage-'))
process.env.DSH_HOME = SANDBOX
process.env.DSH_BAO_LOCAL_STORE = join(SANDBOX, 'local-store')

const { apply } = await import('../lib/index.mjs')
const { createLocalBackend } = await import('../lib/backends/local.mjs')
const { createRunStore, createRunPersistence } = await import('../lib/subtask-store.mjs')
const { createKnowledgeBase } = await import('../lib/knowledge-base.mjs')
const { createTimelineReportManager } = await import('../lib/timeline-reports.mjs')

const STORAGE_DIR = join(SANDBOX, 'storages', 'dsh-bao')
const SNOOZES_FILE = join(STORAGE_DIR, 'snoozes.json')

after(() => {
  rmSync(SANDBOX, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

function resetStorage() {
  rmSync(join(SANDBOX, 'storages'), { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  rmSync(process.env.DSH_BAO_LOCAL_STORE, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}

function mockCtx(services) {
  const tools = []
  const routes = []
  const disposers = []
  return {
    tools,
    routes,
    disposers,
    ctx: {
      tools: { register(tool) { tools.push(tool); return () => {} } },
      systemPrompt: { section() { return () => {} } },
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

function mount() {
  const mock = mockCtx({})
  apply(mock.ctx, { backend: 'local', pollMinutes: 60, subtaskPollMs: 60000 })
  const tools = new Map(mock.tools.map((tool) => [tool.name, tool]))
  const routes = new Map(mock.routes.map((route) => [route.path, route]))
  return {
    tool: (name) => tools.get(name),
    route: (path) => routes.get(path),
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

function callRoute(route, { method = 'GET', body } = {}) {
  return new Promise((resolve, reject) => {
    const listeners = {}
    const req = {
      method,
      url: route.path,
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
    if (body !== undefined) {
      const payload = JSON.stringify(body)
      Promise.resolve().then(async () => {
        // 先调用 handler 让它注册 data/end 监听，再喂请求体；否则 route 永远等不到 end。
        const handled = route.handler(req, res)
        listeners.data?.(Buffer.from(payload))
        listeners.end?.()
        await handled
      }).catch(reject)
    } else {
      Promise.resolve(route.handler(req, res)).catch(reject)
    }
  })
}

test('v0.22 存储健康：正常→损坏后从备份恢复→无备份降级并在重载后保持降级；面板/自检/工具都知道', async () => {
  resetStorage()
  const backend = createLocalBackend()
  const waiting = await backend.createTask({ title: '等你确认方案', status: 'backlog', labels: ['intake:prepared'] })

  // 1) 正常：健康检查与自检都显示存储健康。
  const first = mount()
  try {
    const health = await callRoute(first.route('/api/dsh-bao/health'))
    assert.equal(health.status, 200)
    assert.equal(health.body.ok, true)
    assert.equal(health.body.version, '0.23.0')
    assert.equal(health.body.storageOk, true)
    for (const name of ['snoozes', 'digest', 'notified', 'localTasks', 'subtasks', 'approvals', 'timelineReports', 'knowledge', 'failureRecovery']) {
      assert.ok(health.body.storage.components[name], '健康检查应包含组件 ' + name)
    }
    assert.equal(health.body.storage.broken.length, 0)
    assert.equal(typeof health.body.storage.lastBackupAt, 'string', '健康检查应显示最近一次成功备份时间')
    assert.ok(health.body.storage.components.localTasks.backupCount >= 1, '已写入的本地任务库应有备份')

    const selfcheck = await callRoute(first.route('/api/dsh-bao/selfcheck'))
    assert.equal(selfcheck.status, 200)
    const check = selfcheck.body.checks.find((item) => item.id === 'storage')
    assert.ok(check)
    assert.equal(check.ok, true)
    assert.equal(check.warn, false)
    assert.match(check.detail, /最近成功备份：\d{4}-\d{2}-\d{2}T/)

    const snoozed = await first.tool('bao_triage').execute({ action: 'snooze', task: waiting.identifier, hours: 4, reason: '等供应商回复' })
    assert.match(snoozed.notice, /已静音/)
  } finally {
    await first.dispose()
  }
  assert.equal(existsSync(SNOOZES_FILE), true)
  assert.ok(readdirSync(STORAGE_DIR).some((name) => name.startsWith('snoozes.json.bak-')), '首次写入后应留下有效备份')

  // 2) 主文件被截断：新装配自动隔离并从备份恢复，数据字段保持，健康/自检标记 recovered 警告。
  writeFileSync(SNOOZES_FILE, '{"broken":', 'utf8')
  const second = mount()
  try {
    const health = await callRoute(second.route('/api/dsh-bao/health'))
    assert.equal(health.body.storageOk, true, '有可用备份时恢复后仍可用')
    assert.equal(health.body.storage.components.snoozes.status, 'recovered')
    assert.ok(health.body.storage.warnings.some((item) => item.name === 'snoozes'))
    assert.ok(readdirSync(STORAGE_DIR).some((name) => name.startsWith('snoozes.json.corrupt-')), '损坏文件必须隔离留证')
    const selfcheck = await callRoute(second.route('/api/dsh-bao/selfcheck'))
    const check = selfcheck.body.checks.find((item) => item.id === 'storage')
    assert.equal(check.ok, true)
    assert.equal(check.warn, true)
    assert.match(check.detail, /恢复|备份/)
    const overview = await second.tool('bao_triage').execute({ action: 'overview' })
    assert.equal(overview.counts.snoozed, 1, '恢复后的静音记录不应丢')
  } finally {
    await second.dispose()
  }

  // 3) 删除所有备份后再损坏主文件：进入降级保护，健康检查失败、自检失败、静音写入明确报错。
  for (const name of readdirSync(STORAGE_DIR).filter((entry) => entry.startsWith('snoozes.json.bak-'))) {
    unlinkSync(join(STORAGE_DIR, name))
  }
  writeFileSync(SNOOZES_FILE, '{broken again', 'utf8')
  const third = mount()
  try {
    const health = await callRoute(third.route('/api/dsh-bao/health'))
    assert.equal(health.body.ok, true, 'HTTP 存活语义不变')
    assert.equal(health.body.storageOk, false)
    assert.equal(health.body.storage.components.snoozes.status, 'degraded')
    assert.equal(health.body.storage.components.snoozes.degraded, true)
    assert.ok(health.body.storage.broken.some((item) => item.name === 'snoozes'))
    assert.equal(existsSync(SNOOZES_FILE + '.degraded'), true)
    assert.equal(existsSync(SNOOZES_FILE), false, '没有可用备份时不能留一个空库当主文件')
    assert.ok(readdirSync(STORAGE_DIR).some((name) => name.startsWith('snoozes.json.corrupt-')))

    const selfcheck = await callRoute(third.route('/api/dsh-bao/selfcheck'))
    const check = selfcheck.body.checks.find((item) => item.id === 'storage')
    assert.equal(check.ok, false)
    assert.match(check.detail, /snoozes/)

    await assert.rejects(
      third.tool('bao_triage').execute({ action: 'snooze', task: waiting.identifier, hours: 4 }),
      /降级|禁止写入/,
    )
    assert.equal(existsSync(SNOOZES_FILE), false, '拒绝写入时不能偷偷生成空主文件')
  } finally {
    await third.dispose()
  }

  // 4) 重载后仍保持降级：不能把“空内存”当新库放行。
  const fourth = mount()
  try {
    const health = await callRoute(fourth.route('/api/dsh-bao/health'))
    assert.equal(health.body.storageOk, false)
    assert.equal(health.body.storage.components.snoozes.status, 'degraded')
    await assert.rejects(
      fourth.tool('bao_triage').execute({ action: 'snooze', task: waiting.identifier, hours: 4 }),
      /降级|禁止写入/,
    )
  } finally {
    await fourth.dispose()
  }
})

test('v0.22 跨实例写入冲突：后写实例被拒绝、不覆盖先写实例，健康检查显示具体写错误', async () => {
  resetStorage()
  const backend = createLocalBackend()
  const firstTask = await backend.createTask({ title: '先写的等待卡', status: 'backlog', labels: ['intake:prepared'] })
  const secondTask = await backend.createTask({ title: '后写的等待卡', status: 'backlog', labels: ['intake:prepared'] })

  const first = mount()
  const second = mount()
  try {
    // second 的基线是文件还不存在（空）；first 先写成功。
    const written = await first.tool('bao_triage').execute({ action: 'snooze', task: firstTask.identifier, hours: 4 })
    assert.match(written.notice, /已静音/)

    await assert.rejects(
      second.tool('bao_triage').execute({ action: 'snooze', task: secondTask.identifier, hours: 4 }),
      /另一个进程|修改|拒绝覆盖/,
    )
    const onDisk = JSON.parse(readFileSync(SNOOZES_FILE, 'utf8'))
    assert.deepEqual(Object.keys(onDisk), [firstTask.id], '冲突的写入不能覆盖先写者的数据')

    const health = await callRoute(second.route('/api/dsh-bao/health'))
    assert.equal(health.body.storageOk, false)
    assert.match(health.body.storage.components.snoozes.persistError, /另一个进程|修改|拒绝覆盖/)

    // 冲突方不能靠“再试一次”静默覆盖；先写实例仍然健康并可继续写。
    await assert.rejects(
      second.tool('bao_triage').execute({ action: 'snooze', task: secondTask.identifier, hours: 4 }),
      /另一个进程|修改|拒绝覆盖/,
    )
    const firstHealth = await callRoute(first.route('/api/dsh-bao/health'))
    assert.equal(firstHealth.body.storageOk, true)
    await first.tool('bao_triage').execute({ action: 'snooze', task: secondTask.identifier, hours: 4 })
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(SNOOZES_FILE, 'utf8'))).sort(), [firstTask.id, secondTask.id].sort())
  } finally {
    await first.dispose()
    await second.dispose()
  }
})

test('v0.22 子任务运行记录：存储降级时 schedulePersist 抛错、flush 报保存失败，状态可被自审查读取', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bao-run-store-'))
  try {
    const file = join(dir, 'subtasks.json')
    const writer = createRunStore(file)
    writer.mutateSync((draft) => {
      draft.version = 1
      draft.savedAt = new Date().toISOString()
      draft.runs = []
    })
    for (const name of readdirSync(dir).filter((entry) => entry.startsWith('subtasks.json.bak-'))) {
      unlinkSync(join(dir, name))
    }
    writeFileSync(file, '{corrupt', 'utf8')

    const store = createRunStore(file)
    assert.deepEqual(store.loadSync().runs, [])
    assert.equal(store.status().degraded, true)
    const runs = new Map([['r1', {
      runId: 'r1',
      taskId: 't1',
      taskIdentifier: 'LOCAL-1',
      taskTitle: '测试运行',
      cwd: 'C:\\work',
      mode: 'standard',
      preset: 'bao',
      timeoutMs: 1200000,
      timeoutMinutes: 20,
      attempt: 1,
      autoReview: true,
      createdAt: Date.now(),
      status: 'running',
      liveProgress: null,
      brief: null,
      review: null,
      corrections: [],
      warnings: [],
    }]])
    const persistence = createRunPersistence(file, runs, store)
    assert.throws(() => persistence.schedulePersist(), /降级|禁止写入/)
    await assert.rejects(persistence.flush(), /保存失败|降级/)
    const status = persistence.persistenceStatus()
    assert.equal(status.degraded, true)
    assert.match(status.persistError, /降级|禁止写入/)
    assert.equal(existsSync(file), false, '降级时不能写出空快照覆盖现场')
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('v0.22 知识库与时间线报告：损坏后从有效备份恢复，无备份时降级且拒绝写入空库', async () => {
  // 知识库：正常写入 → 主文件损坏 → 新实例从备份恢复 → 备份也损坏时降级并拒绝写入。
  const kbFile = join(SANDBOX, 'kb-v022.json')
  const kb = createKnowledgeBase({ storageFile: kbFile })
  const saved = kb.remember({ kind: 'decision', project: '项目甲', title: '选型结论', content: '决策：使用单文件存储，便于备份。' })
  assert.equal(saved.ok, true)
  await kb.flush()
  await kb.dispose()
  assert.ok(readdirSync(SANDBOX).some((name) => name.startsWith('kb-v022.json.bak-')), '首次写入应留下有效备份')
  writeFileSync(kbFile, '{broken', 'utf8')
  const recoveredKb = createKnowledgeBase({ storageFile: kbFile })
  try {
    assert.equal(recoveredKb.persistenceStatus().degraded, false)
    assert.match(recoveredKb.persistenceStatus().error, /损坏/)
    assert.ok(readdirSync(SANDBOX).some((name) => name.startsWith('kb-v022.json.corrupt-')), '损坏文件必须隔离留证')
    assert.equal(recoveredKb.recall({ query: '单文件存储' }).count, 1, '恢复后原有知识不丢失')
  } finally {
    await recoveredKb.dispose()
  }
  for (const name of readdirSync(SANDBOX).filter((entry) => entry.startsWith('kb-v022.json.bak-'))) unlinkSync(join(SANDBOX, name))
  writeFileSync(kbFile, '{broken', 'utf8')
  const degradedKb = createKnowledgeBase({ storageFile: kbFile })
  try {
    assert.equal(degradedKb.persistenceStatus().degraded, true)
    assert.throws(() => degradedKb.remember({ title: '不应该写入', content: '降级时写入必须报错' }), /降级|禁止写入/)
    assert.equal(existsSync(kbFile), false, '降级时不能写出空知识库')
  } finally {
    await degradedKb.dispose().catch(() => {})
  }

  // 时间线报告：同样的损坏隔离/恢复/降级语义。
  const tlFile = join(SANDBOX, 'timeline-v022.json')
  const ctx = { on() { return () => {} }, get() { return undefined } }
  writeFileSync(tlFile, JSON.stringify({
    version: 1,
    savedAt: null,
    reports: [{ id: 'r-old', sessionId: 's-old', text: '旧报告', summary: '旧进展', createdAt: '2026-01-01T00:00:00.000Z' }],
    sessions: {},
    realtimeEnabled: null,
  }), 'utf8')
  const manager = createTimelineReportManager({ ctx, cfg: { timelineReportsEnabled: false, timelineReportMode: 'rules' }, storageFile: tlFile })
  assert.equal(manager.overview().reports.length, 1)
  manager.setRealtimeEnabled(true)
  await manager.flush()
  await manager.dispose()
  assert.ok(readdirSync(SANDBOX).some((name) => name.startsWith('timeline-v022.json.bak-')), '写入后应留下有效备份')
  writeFileSync(tlFile, '{broken', 'utf8')
  const recovered = createTimelineReportManager({ ctx, cfg: { timelineReportsEnabled: false, timelineReportMode: 'rules' }, storageFile: tlFile })
  try {
    assert.equal(recovered.persistenceStatus().degraded, false)
    assert.match(recovered.persistenceStatus().error, /损坏/)
    assert.equal(recovered.overview().reports.length, 1)
    assert.equal(recovered.overview().reports[0].id, 'r-old', '恢复后历史报告不丢失')
    assert.equal(recovered.realtimeStatus().enabled, false, '恢复的是变更前备份：开关按配置回落')
  } finally {
    await recovered.dispose()
  }
  for (const name of readdirSync(SANDBOX).filter((entry) => entry.startsWith('timeline-v022.json.bak-'))) unlinkSync(join(SANDBOX, name))
  writeFileSync(tlFile, '{broken', 'utf8')
  const degraded = createTimelineReportManager({ ctx, cfg: { timelineReportsEnabled: false, timelineReportMode: 'rules' }, storageFile: tlFile })
  try {
    assert.equal(degraded.persistenceStatus().degraded, true)
    assert.equal(degraded.overview().reports.length, 0)
    assert.throws(() => degraded.setRealtimeEnabled(true), /降级|禁止写入/)
    assert.equal(existsSync(tlFile), false, '降级时不能写出空报告库覆盖现场')
  } finally {
    await degraded.dispose().catch(() => {})
  }
})

test('v0.22 数据控制路由：面板只读列表和导出，导入/恢复/清理由停用后的脚本完成', async () => {
  resetStorage()
  const app = mount()
  try {
    const listed = await callRoute(app.route('/api/dsh-bao/storage'))
    assert.equal(listed.status, 200)
    assert.equal(listed.body.ok, true)
    assert.ok(Array.isArray(listed.body.excluded))
    const knowledge = listed.body.components.find((component) => component.name === 'knowledge')
    assert.ok(knowledge, '列表应包含知识库')
    assert.equal(typeof knowledge.label, 'string')
    assert.equal('path' in knowledge, false, 'HTTP 响应不应暴露本机路径')

    const exported = await callRoute(app.route('/api/dsh-bao/storage'), { method: 'POST', body: { action: 'export' } })
    assert.equal(exported.status, 200)
    assert.equal(exported.body.ok, true)
    assert.match(exported.body.outFile, /exports[\\/]bao-export-/)
    assert.ok(existsSync(exported.body.outFile))
    const bundle = JSON.parse(readFileSync(exported.body.outFile, 'utf8'))
    assert.equal(bundle.format, 'dsh-bao-backup')
    assert.equal(bundle.components.some((component) => component.name === 'secrets'), false)

    for (const action of ['import', 'restore', 'cleanup']) {
      const rejected = await callRoute(app.route('/api/dsh-bao/storage'), { method: 'POST', body: { action } })
      assert.equal(rejected.status, 400, action + ' 不应通过面板执行')
      assert.match(rejected.body.error, /只支持 action=export/)
    }
    const wrongMethod = await callRoute(app.route('/api/dsh-bao/storage'), { method: 'DELETE' })
    assert.equal(wrongMethod.status, 405)
  } finally {
    await app.dispose()
  }
})
