import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  BACKUP_FORMAT,
  auditFile,
  cleanupHistory,
  exportData,
  importData,
  listStorage,
  restoreBackup,
} from '../lib/storage-control.mjs'

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'bao-storage-control-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function seed(dir) {
  mkdirSync(dir, { recursive: true })
  const files = {
    'tasks.json': { version: 1, tasks: [{ id: 'local-1', title: '保留任务' }], comments: {} },
    'snoozes.json': { 'local-1': 12345 },
    'digest.json': { lastDigestDate: '2026-12-22' },
    'notified.json': { 'k1': 1 },
    'subtasks.json': { runs: [] },
    'brief-approvals.json': { approvals: {} },
    'knowledge.json': { notes: [{ id: 'kb-1', kind: 'fact', content: '结论' }] },
    'timeline-reports.json': { reports: [] },
    'failure-recovery.json': { recoveries: {} },
  }
  for (const [name, value] of Object.entries(files)) writeFileSync(join(dir, name), JSON.stringify(value, null, 2))
  return files
}

function auditLines(dir) {
  const path = auditFile(dir)
  if (!readdirSync(dir).includes('storage-audit.jsonl')) return []
  return readFileSync(path, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
}

test('list reports main status, backups, quarantined files, degraded marker and lock', (t) => {
  const dir = tempDir(t)
  seed(dir)
  writeFileSync(join(dir, 'tasks.json.bak-20261222000000000-aaa'), '{}')
  writeFileSync(join(dir, 'tasks.json.corrupt-20261222000000000'), '{bad')
  writeFileSync(join(dir, 'knowledge.json'), '{truncated')
  writeFileSync(join(dir, 'knowledge.json.degraded'), JSON.stringify({ reason: '没有可用备份' }))
  writeFileSync(join(dir, 'snoozes.json.lock'), JSON.stringify({ pid: 1, at: 1 }))

  const listed = listStorage({ dataDir: dir })
  const byName = Object.fromEntries(listed.components.map((component) => [component.name, component]))
  assert.equal(byName.tasks.main.validJson ?? byName.tasks.validJson, true)
  assert.equal(byName.tasks.backups.length, 1)
  assert.equal(byName.tasks.corrupt.length, 1)
  assert.equal(byName.knowledge.validJson, false)
  assert.equal(byName.knowledge.degraded.reason, '没有可用备份')
  assert.equal(byName.snoozes.locked, true)
  assert.deepEqual(listed.excluded, ['secrets.json', 'wecom.log', 'triage.json'])
})

test('export includes every whitelisted data file and never secrets, logs or cache', (t) => {
  const dir = tempDir(t)
  seed(dir)
  writeFileSync(join(dir, 'secrets.json'), JSON.stringify({ wecomBotSecret: 'top-secret' }))
  writeFileSync(join(dir, 'wecom.log'), 'private message body')
  writeFileSync(join(dir, 'triage.json'), JSON.stringify({ stale: true }))

  const result = exportData({ dataDir: dir, now: Date.UTC(2026, 11, 22, 12, 0, 0) })
  assert.ok(result.outFile.startsWith(join(dir, 'exports')))
  assert.deepEqual(new Set(result.exported), new Set([
    'tasks', 'snoozes', 'digest', 'notified', 'subtasks', 'briefApprovals', 'knowledge', 'timeline', 'failureRecovery',
  ]))
  const bundleText = readFileSync(result.outFile, 'utf8')
  assert.ok(!bundleText.includes('top-secret'))
  assert.ok(!bundleText.includes('private message body'))
  assert.ok(!bundleText.includes('"stale"'))
  const bundle = JSON.parse(bundleText)
  assert.equal(bundle.format, BACKUP_FORMAT)
  assert.equal(bundle.formatVersion, 1)
  const tasks = bundle.components.find((component) => component.name === 'tasks')
  assert.equal(tasks.validJson, true)
  assert.deepEqual(JSON.parse(tasks.content).tasks[0].title, '保留任务')
  assert.equal(auditLines(dir).at(-1).action, 'export')
})

test('export flags corrupt primary files as invalid JSON instead of dropping them', (t) => {
  const dir = tempDir(t)
  seed(dir)
  writeFileSync(join(dir, 'tasks.json'), '{broken')
  const result = exportData({ dataDir: dir, now: 1000 })
  assert.deepEqual(result.invalidJson, ['tasks'])
  const bundle = JSON.parse(readFileSync(result.outFile, 'utf8'))
  const tasks = bundle.components.find((component) => component.name === 'tasks')
  assert.equal(tasks.validJson, false)
  assert.equal(tasks.content, '{broken')
})

test('import round-trips data after whole-bundle validation and leaves a pre-import snapshot', (t) => {
  const dir = tempDir(t)
  const files = seed(dir)
  const bundlePath = exportData({ dataDir: dir, now: 2000 }).outFile

  // 目标环境已有不同的旧数据：导入后应完全变成备份包里的数据，且旧现场可回溯。
  seed(dir)
  writeFileSync(join(dir, 'tasks.json'), JSON.stringify({ version: 1, tasks: [], comments: {} }, null, 2))
  const bundle = JSON.parse(readFileSync(bundlePath, 'utf8'))
  bundle.components = bundle.components.filter((component) => component.name !== 'digest')
  writeFileSync(bundlePath, JSON.stringify(bundle))

  const result = importData({ dataDir: dir, inputFile: bundlePath, now: 3000 })
  assert.equal(result.restartRequired, true)
  assert.ok(!result.imported.includes('digest'))
  assert.equal(JSON.parse(readFileSync(join(dir, 'tasks.json'), 'utf8')).tasks[0].title, '保留任务')
  for (const [name, value] of Object.entries(files)) {
    if (name === 'digest.json') continue
    assert.deepEqual(JSON.parse(readFileSync(join(dir, name), 'utf8')), value)
  }
  // 目标环境原来的 digest.json 不应被备份包缺失的项删除。
  assert.equal(JSON.parse(readFileSync(join(dir, 'digest.json'), 'utf8')).lastDigestDate, '2026-12-22')
  const snapshot = JSON.parse(readFileSync(result.preImportBackup, 'utf8'))
  const snapshotTasks = snapshot.components.find((component) => component.name === 'tasks')
  assert.deepEqual(JSON.parse(snapshotTasks.content).tasks, [])
  const audit = auditLines(dir)
  assert.equal(audit.at(-1).action, 'import')
  assert.ok(audit.at(-1).preImportBackup)
  assert.ok(!JSON.stringify(audit).includes('保留任务'))
})

test('import rejects unknown, duplicate or invalid JSON entries before touching any file', (t) => {
  const dir = tempDir(t)
  seed(dir)
  const before = readFileSync(join(dir, 'tasks.json'), 'utf8')
  const validEntry = { name: 'tasks', present: true, content: JSON.stringify({ tasks: ['changed'] }) }
  const base = { format: BACKUP_FORMAT, formatVersion: 1, components: [validEntry] }

  assert.throws(() => importData({ dataDir: dir, bundle: { ...base, components: [...base.components, { name: 'secrets', present: true, content: '{}' }] } }), /未知数据项/)
  assert.throws(() => importData({ dataDir: dir, bundle: { ...base, components: [validEntry, validEntry] } }), /重复数据项/)
  assert.throws(() => importData({ dataDir: dir, bundle: { ...base, components: [...base.components, { name: 'knowledge', present: true, content: '{bad' }] } }), /不是合法 JSON/)
  assert.throws(() => importData({ dataDir: dir, bundle: { ...base, formatVersion: 2 } }), /不支持的备份包版本/)
  assert.throws(() => importData({ dataDir: dir, bundle: { ...base, components: [{ name: 'knowledge', present: true, content: '42' }] } }), /不是合法 JSON/)
  assert.equal(readFileSync(join(dir, 'tasks.json'), 'utf8'), before)
  assert.equal(readdirSync(dir).includes('pre-import'), false)
  assert.throws(() => importData({ dataDir: dir, bundle: { ...base, components: [] } }), /没有可导入的数据/)
})

test('import refuses a locked data file', (t) => {
  const dir = tempDir(t)
  seed(dir)
  const bundle = JSON.parse(readFileSync(exportData({ dataDir: dir, now: 1 }).outFile, 'utf8'))
  writeFileSync(join(dir, 'tasks.json.lock'), JSON.stringify({ pid: 123, at: Date.now() }))
  assert.throws(() => importData({ dataDir: dir, bundle }), /正被另一个写入者占用/)
  assert.equal(readdirSync(dir).includes('pre-import'), false)
})

test('import rolls back already written entries when a later write fails', (t) => {
  const dir = tempDir(t)
  seed(dir)
  const beforeTasks = readFileSync(join(dir, 'tasks.json'), 'utf8')
  const beforeSnoozes = readFileSync(join(dir, 'snoozes.json'), 'utf8')
  const beforeKnowledge = readFileSync(join(dir, 'knowledge.json'), 'utf8')
  // beforeWrite 仅用于故障注入：让第三项在已写入前两项之后失败。
  const bundle = {
    format: BACKUP_FORMAT,
    formatVersion: 1,
    components: [
      { name: 'tasks', present: true, content: JSON.stringify({ version: 1, tasks: ['new'], comments: {} }) },
      { name: 'snoozes', present: true, content: JSON.stringify({ 'local-1': 999 }) },
      { name: 'knowledge', present: true, content: JSON.stringify({ notes: ['new'] }) },
    ],
  }
  assert.throws(() => importData({
    dataDir: dir,
    bundle,
    beforeWrite: ({ name }) => {
      if (name === 'knowledge') throw new Error('模拟磁盘写入失败')
    },
  }), (error) => /导入失败/.test(error.message) && /已回滚/.test(error.message) && /模拟磁盘写入失败/.test(error.message))
  assert.equal(readFileSync(join(dir, 'tasks.json'), 'utf8'), beforeTasks)
  assert.equal(readFileSync(join(dir, 'snoozes.json'), 'utf8'), beforeSnoozes)
  assert.equal(readFileSync(join(dir, 'knowledge.json'), 'utf8'), beforeKnowledge)
  assert.equal(readdirSync(join(dir, 'pre-import')).length, 1)
})

test('restoreBackup only accepts the component own rotation backup, keeps a pre-restore copy and clears degraded marker', (t) => {
  const dir = tempDir(t)
  seed(dir)
  writeFileSync(join(dir, 'tasks.json.bak-20261222000000000-aaa'), JSON.stringify({ version: 1, tasks: ['old'], comments: {} }))
  writeFileSync(join(dir, 'tasks.json.bak-20261222000001000-bbb'), JSON.stringify({ version: 1, tasks: ['newer'], comments: {} }))
  writeFileSync(join(dir, 'tasks.json'), JSON.stringify({ version: 1, tasks: ['corrupt-current'], comments: {} }))
  writeFileSync(join(dir, 'tasks.json.degraded'), JSON.stringify({ reason: 'bad' }))

  assert.throws(() => restoreBackup({ dataDir: dir, component: 'tasks', backup: '../tasks.json.bak-20261222000001000-bbb' }), /备份文件名无效/)
  assert.throws(() => restoreBackup({ dataDir: dir, component: 'tasks', backup: 'knowledge.json' }), /备份文件名无效/)
  assert.throws(() => restoreBackup({ dataDir: dir, component: 'nope', backup: 'x' }), /未知数据项/)

  const restored = restoreBackup({ dataDir: dir, component: 'tasks', backup: 'tasks.json.bak-20261222000000000-aaa' })
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'tasks.json'), 'utf8')).tasks, ['old'])
  assert.deepEqual(JSON.parse(readFileSync(restored.preRestoreBackup, 'utf8')).tasks, ['corrupt-current'])
  assert.equal(readdirSync(dir).includes('tasks.json.degraded'), false)
  assert.equal(auditLines(dir).at(-1).action, 'restore')

  writeFileSync(join(dir, 'tasks.json.lock'), '{}')
  assert.throws(() => restoreBackup({ dataDir: dir, component: 'tasks', backup: 'tasks.json.bak-20261222000000000-aaa' }), /正被另一个写入者占用/)
})

test('restoreBackup resolves --latest, accepts a plain component name and rejects invalid backup content', (t) => {
  const dir = tempDir(t)
  seed(dir)
  writeFileSync(join(dir, 'tasks.json.bak-20261222000000000-aaa'), JSON.stringify({ version: 1, tasks: ['oldest'], comments: {} }))
  writeFileSync(join(dir, 'tasks.json.bak-20261222000001000-bbb'), JSON.stringify({ version: 1, tasks: ['newest'], comments: {} }))
  const latest = restoreBackup({ dataDir: dir, component: 'tasks', backup: '' })
  assert.equal(latest.restoredFrom, 'tasks.json.bak-20261222000001000-bbb')
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'tasks.json'), 'utf8')).tasks, ['newest'])

  writeFileSync(join(dir, 'tasks.json.bak-20261222000002000-ccc'), '{not json')
  assert.throws(() => restoreBackup({ dataDir: dir, component: 'tasks.json', backup: 'tasks.json.bak-20261222000002000-ccc' }), /不是合法 JSON/)
})

test('cleanupHistory is dry-run by default and only removes old quarantine, pre-restore and pre-import snapshots', (t) => {
  const dir = tempDir(t)
  seed(dir)
  const old = new Date('2026-01-01T00:00:00Z')
  const recent = new Date('2026-12-01T00:00:00Z')
  const touch = (name, time) => {
    writeFileSync(join(dir, name), '{}')
    utimesSync(join(dir, name), time, time)
  }
  touch('tasks.json.corrupt-20260101000000000-aaa', old)
  touch('tasks.json.corrupt-20261201000000000-bbb', recent)
  touch('tasks.json.pre-restore-20260101000000000-ccc', old)
  touch('tasks.json.pre-restore-20261201000000000-ddd', recent)
  writeFileSync(join(dir, 'tasks.json.bak-20260101000000000-old'), '{}')
  writeFileSync(join(dir, 'tasks.json.degraded'), '{"reason":"keep"}')
  writeFileSync(join(dir, 'knowledge.json.history-20260101000000000'), '[]')
  writeFileSync(join(dir, 'exports.json'), '[]')
  mkdirSync(join(dir, 'pre-import'))
  const oldPre = join(dir, 'pre-import', 'bao-preimport-20260101000000000-aaa.json')
  const newPre = join(dir, 'pre-import', 'bao-preimport-20261201000000000-bbb.json')
  writeFileSync(oldPre, '{}')
  writeFileSync(newPre, '{}')
  utimesSync(oldPre, old, old)
  utimesSync(newPre, recent, recent)

  const preview = cleanupHistory({ dataDir: dir, keep: 1 })
  assert.equal(preview.dryRun, true)
  assert.equal(preview.wouldDelete.length, 3)
  assert.equal(preview.deleted.length, 0)
  assert.ok(preview.wouldDelete.includes(join(dir, 'tasks.json.corrupt-20260101000000000-aaa')))
  assert.ok(preview.wouldDelete.includes(join(dir, 'tasks.json.pre-restore-20260101000000000-ccc')))
  assert.ok(preview.wouldDelete.includes(oldPre))
  assert.equal(readdirSync(dir).includes('tasks.json.corrupt-20260101000000000-aaa'), true)

  const applied = cleanupHistory({ dataDir: dir, keep: 1, apply: true })
  assert.equal(applied.deleted.length, 3)
  const remaining = readdirSync(dir)
  assert.ok(!remaining.includes('tasks.json.corrupt-20260101000000000-aaa'))
  assert.ok(remaining.includes('tasks.json.corrupt-20261201000000000-bbb'))
  assert.ok(remaining.includes('tasks.json.pre-restore-20261201000000000-ddd'))
  assert.ok(remaining.includes('tasks.json.bak-20260101000000000-old'))
  assert.ok(remaining.includes('tasks.json.degraded'))
  assert.ok(remaining.includes('knowledge.json.history-20260101000000000'))
  assert.ok(remaining.includes('exports.json'))
  assert.equal(readdirSync(join(dir, 'pre-import')).includes('bao-preimport-20260101000000000-aaa.json'), false)
  assert.equal(readdirSync(join(dir, 'pre-import')).includes('bao-preimport-20261201000000000-bbb.json'), true)
  assert.equal(auditLines(dir).at(-1).action, 'cleanup')
})

test('CLI export/list/cleanup work end-to-end with --json', (t) => {
  const dir = tempDir(t)
  seed(dir)
  const script = join(import.meta.dirname, '..', 'scripts', 'bao-backup.mjs')
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' })
  const exported = run('export', '--data-dir', dir, '--json')
  assert.equal(exported.status, 0, exported.stderr)
  const exportResult = JSON.parse(exported.stdout)
  assert.ok(exportResult.outFile.startsWith(dir))
  const listed = run('list', '--data-dir', dir, '--json')
  assert.equal(listed.status, 0, listed.stderr)
  assert.equal(JSON.parse(listed.stdout).components.length, 9)
  const preview = run('cleanup', '--data-dir', dir, '--keep', '2', '--json')
  assert.equal(preview.status, 0, preview.stderr)
  assert.equal(JSON.parse(preview.stdout).dryRun, true)
  const bad = run('restore', 'tasks', '../x', '--data-dir', dir)
  assert.notEqual(bad.status, 0)
  assert.match(bad.stderr, /备份文件名无效/)
})
