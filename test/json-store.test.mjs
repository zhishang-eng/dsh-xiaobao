import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync, rmSync, utimesSync } from 'node:fs'
import { spawn, spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createJsonStore, StorageConflictError, StorageDegradedError } from '../lib/json-store.mjs'

function withDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'bao-store-'))
  try {
    return fn(dir)
  } finally {
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
}

test('首次写入原子落盘并生成轮转备份；正常读写状态健康', () => withDir((dir) => {
  const file = join(dir, 'data.json')
  const store = createJsonStore({ file, maxBackups: 3, initial: () => ({ items: [] }) })
  assert.deepEqual(store.loadSync(), { items: [] })
  assert.equal(store.status().status, 'healthy')

  store.mutateSync((draft) => { draft.items.push('a') })
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).items[0], 'a')
  assert.equal(store.status().backupCount, 1)
  assert.ok(store.status().lastBackupAt)

  for (let i = 0; i < 5; i += 1) store.mutateSync((draft) => { draft.items.push('x' + i) })
  assert.equal(store.status().backupCount, 3)
  assert.equal(store.loadSync().items.length, 6)

  const leftovers = readdirSync(dir).filter((n) => n.includes('.tmp-'))
  assert.deepEqual(leftovers, [])
}))

test('损坏文件被隔离并用最近的有效备份恢复', () => withDir((dir) => {
  const file = join(dir, 'data.json')
  const writer = createJsonStore({ file, initial: () => ({ items: [] }) })
  writer.mutateSync((draft) => { draft.items = ['v1'] })
  writer.mutateSync((draft) => { draft.items = ['v2'] })
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).items[0], 'v2')

  writeFileSync(file, '{"items": ["v2"]', 'utf8') // 截断
  const store = createJsonStore({ file, initial: () => ({ items: [] }) })
  const loaded = store.loadSync()
  assert.deepEqual(loaded, { items: ['v1'] })
  const status = store.status()
  assert.equal(status.status, 'recovered')
  assert.equal(status.recovered, true)
  assert.equal(status.degraded, false)
  assert.ok(status.corruptFile && existsSync(status.corruptFile))
  assert.ok(status.restoredFrom && existsSync(status.restoredFrom))
  assert.match(status.error, /损坏/)
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { items: ['v1'] })

  store.mutateSync((draft) => { draft.items.push('after') })
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).items, ['v1', 'after'])
}))

test('空文件/乱码同样触发隔离与降级，绝不当作空库', () => withDir((dir) => {
  for (const garbage of ['', 'not json', '分页乱码', '[]']) {
    const sub = mkdtempSync(join(dir, 'case-'))
    const file = join(sub, 'data.json')
    writeFileSync(file, garbage, 'utf8')
    const store = createJsonStore({ file, initial: () => ({ items: ['default'] }) })
    const loaded = store.loadSync()
    assert.deepEqual(loaded, { items: ['default'] })
    assert.equal(store.status().degraded, true)
    assert.equal(store.status().status, 'degraded')
    assert.ok(store.status().corruptFile && existsSync(store.status().corruptFile))
    assert.ok(store.status().markerFile && existsSync(store.status().markerFile))
    assert.throws(() => store.mutateSync((draft) => { draft.items.push('bad') }), StorageDegradedError)
    // 主文件未被空库覆盖写回
    assert.equal(existsSync(file), false)
  }
}))

test('主文件与所有备份都损坏：进入降级保护，重载后仍保持降级', () => withDir((dir) => {
  const file = join(dir, 'data.json')
  const first = createJsonStore({ file, initial: () => ({ items: [] }) })
  first.mutateSync((draft) => { draft.items = ['one'] })
  first.mutateSync((draft) => { draft.items = ['two'] })
  for (const name of readdirSync(dir).filter((n) => n.includes('.bak-'))) {
    writeFileSync(join(dir, name), '{broken', 'utf8')
  }
  writeFileSync(file, '{broken main', 'utf8')

  const store = createJsonStore({ file, initial: () => ({ items: [] }) })
  assert.equal(store.loadSync().items.length, 0)
  const status = store.status()
  assert.equal(status.degraded, true)
  assert.equal(status.corruptFile && existsSync(status.corruptFile), true)
  assert.ok(existsSync(file + '.degraded'))
  const before = readdirSync(dir).sort()
  assert.throws(() => store.writeSync({ items: ['x'] }), StorageDegradedError)
  assert.throws(() => store.mutateSync((draft) => { draft.items.push('x') }), StorageDegradedError)
  assert.equal(existsSync(file), false)
  assert.deepEqual(readdirSync(dir).sort(), before)

  // 重启/重载后：仍降级，不能静默当空库放开写入
  const reloaded = createJsonStore({ file, initial: () => ({ items: [] }) })
  assert.equal(reloaded.loadSync().items.length, 0)
  assert.equal(reloaded.status().degraded, true)
  assert.throws(() => reloaded.mutateSync((draft) => { draft.items.push('x') }), StorageDegradedError)
  assert.equal(existsSync(file), false)
}))

test('降级后如提供了有效备份，重载会自动恢复并解除标记', () => withDir((dir) => {
  const file = join(dir, 'data.json')
  const store = createJsonStore({ file, initial: () => ({ items: [] }) })
  writeFileSync(file, '{broken', 'utf8')
  assert.equal(store.loadSync().items.length, 0)
  assert.equal(store.status().degraded, true)

  // 人工放回一份有效备份
  writeFileSync(file + '.bak-20260101T000000000Z-manual', JSON.stringify({ items: ['manual'] }), 'utf8')
  const reloaded = createJsonStore({ file, initial: () => ({ items: [] }) })
  assert.deepEqual(reloaded.loadSync(), { items: ['manual'] })
  assert.equal(reloaded.status().degraded, false)
  assert.equal(reloaded.status().status, 'recovered')
  assert.equal(existsSync(file + '.degraded'), false)
  reloaded.mutateSync((draft) => { draft.items.push('next') })
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).items, ['manual', 'next'])
}))

test('schema 校验不通过视为损坏（如未来版本/缺字段）', () => withDir((dir) => {
  const file = join(dir, 'data.json')
  writeFileSync(file, JSON.stringify({ version: 999, items: [] }), 'utf8')
  const store = createJsonStore({
    file,
    initial: () => ({ version: 1, items: [] }),
    parse: (raw) => {
      if (raw.version !== 1 || !Array.isArray(raw.items)) throw new Error('schema 不匹配')
      return raw
    },
  })
  store.loadSync()
  assert.equal(store.status().degraded, true)
  assert.match(store.status().error, /schema 不匹配/)
  assert.throws(() => store.mutateSync((d) => { d.items.push('x') }), StorageDegradedError)
}))

test('写入冲突：另一个写入者持锁时拒绝写且不覆盖', () => withDir((dir) => {
  const file = join(dir, 'data.json')
  const store = createJsonStore({ file, initial: () => ({ items: [] }) })
  store.mutateSync((draft) => { draft.items = ['base'] })
  const lockFile = file + '.lock'
  writeFileSync(lockFile, JSON.stringify({ pid: process.pid, at: Date.now(), token: 'other' }), 'utf8')
  assert.throws(() => store.mutateSync((draft) => { draft.items.push('lost') }), StorageConflictError)
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).items, ['base'])
  // 陈旧锁（进程已退出/时间过久）可以接管
  writeFileSync(lockFile, JSON.stringify({ pid: 999999, at: 1, token: 'stale' }), 'utf8')
  store.mutateSync((draft) => { draft.items.push('ok') })
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).items, ['base', 'ok'])
  assert.equal(existsSync(lockFile), false)
}))

test('外部进程修改文件后：旧快照整写被拒绝，mutate 在锁内基于最新文件合并', () => withDir((dir) => {
  const file = join(dir, 'data.json')
  const a = createJsonStore({ file, initial: () => ({ items: [] }) })
  const b = createJsonStore({ file, initial: () => ({ items: [] }) })
  a.mutateSync((draft) => { draft.items = ['a1'] })
  b.loadSync()
  a.mutateSync((draft) => { draft.items.push('a2') })
  // 旧的整对象写入必须冲突拒绝
  assert.throws(() => b.writeSync({ items: ['b-overwrite'] }), StorageConflictError)
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).items, ['a1', 'a2'])
  // 基于旧快照的 mutate 不会覆盖 A 的修改，而是在最新内容上追加
  b.mutateSync((draft) => { draft.items.push('b1') })
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).items, ['a1', 'a2', 'b1'])
  assert.deepEqual(b.loadSync(), { items: ['a1', 'a2', 'b1'] })
}))

test('mutator 抛错时不落盘，文件保持原样', () => withDir((dir) => {
  const file = join(dir, 'data.json')
  const store = createJsonStore({ file, initial: () => ({ items: [] }) })
  store.mutateSync((draft) => { draft.items = ['keep'] })
  assert.throws(() => store.mutateSync((draft) => { draft.items.push('half'); throw new Error('业务校验失败') }))
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).items, ['keep'])
  assert.equal(existsSync(file + '.lock'), false)
}))

test('锁文件刚创建还没写完（读不懂但很新）不会被误判为过期而抢占', () => withDir((dir) => {
  const file = join(dir, 'data.json')
  const store = createJsonStore({ file, initial: () => ({ items: [] }), lockStaleMs: 5000 })
  store.mutateSync((draft) => { draft.items = ['base'] })
  const lockFile = file + '.lock'

  // 模拟另一个写者刚 open('wx') 还没写 JSON：空锁很新，必须报冲突而不是删掉它。
  writeFileSync(lockFile, '', 'utf8')
  assert.throws(() => store.mutateSync((draft) => { draft.items.push('lost') }), StorageConflictError)
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { items: ['base'] })
  assert.equal(existsSync(lockFile), true, '别人的新锁不能被静默删除')

  // 内容损坏但已经超过 stale 阈值：允许接管。
  writeFileSync(lockFile, 'not-json', 'utf8')
  const old = new Date(Date.now() - 60000)
  utimesSync(lockFile, old, old)
  store.mutateSync((draft) => { draft.items.push('ok') })
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).items, ['base', 'ok'])
  assert.equal(existsSync(lockFile), false)
}))

test('活着的子进程持有写锁时拒绝写入；子进程退出后可接管陈旧锁', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bao-store-'))
  let child = null
  try {
    const file = join(dir, 'data.json')
    const store = createJsonStore({ file, initial: () => ({ items: [] }), lockStaleMs: 60000 })
    store.mutateSync((draft) => { draft.items = ['base'] })
    const lockFile = file + '.lock'
    const script = [
      "const fs = require('node:fs');",
      'fs.writeFileSync(process.env.LOCK_FILE, JSON.stringify({ pid: process.pid, at: Date.now(), token: "child" }));',
      "process.stdout.write('ready\\n');",
      'setInterval(() => {}, 1000);',
    ].join('\n')
    child = spawn(process.execPath, ['-e', script], {
      env: { ...process.env, LOCK_FILE: lockFile },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    await new Promise((resolve, reject) => {
      let buffer = ''
      const timer = setTimeout(() => reject(new Error('子进程未在 5 秒内就绪')), 5000)
      child.stdout.on('data', (chunk) => {
        buffer += String(chunk)
        if (buffer.includes('ready')) { clearTimeout(timer); resolve() }
      })
      child.once('exit', (code) => { clearTimeout(timer); reject(new Error('子进程提前退出：' + code)) })
    })

    // 子进程还活着并持锁：父进程必须拒绝覆盖。
    assert.throws(() => store.mutateSync((draft) => { draft.items.push('lost') }), StorageConflictError)
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { items: ['base'] })
    assert.equal(existsSync(lockFile), true)

    child.kill()
    await new Promise((resolve) => child.once('exit', resolve))
    child = null
    store.mutateSync((draft) => { draft.items.push('after-child') })
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).items, ['base', 'after-child'])
    assert.equal(existsSync(lockFile), false)
  } finally {
    if (child !== null) {
      try { child.kill() } catch { /* ignore */ }
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('写入前注入故障（模拟 ENOSPC/EACCES）：旧文件不变、内存不变、错误上抛且锁释放', () => withDir((dir) => {
  const file = join(dir, 'data.json')
  let failNext = true
  const store = createJsonStore({
    file,
    initial: () => ({ items: [] }),
    beforeRename: () => {
      if (!failNext) return
      failNext = false
      const error = new Error('ENOSPC: no space left on device')
      error.code = 'ENOSPC'
      throw error
    },
  })
  failNext = false
  store.mutateSync((draft) => { draft.items = ['old'] })
  failNext = true
  assert.throws(() => store.mutateSync((draft) => { draft.items.push('pending') }), /ENOSPC/)
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { items: ['old'] }, '磁盘上的旧文件必须完好')
  assert.deepEqual(store.loadSync(), { items: ['old'] }, '失败的修改不能污染内存快照')
  assert.match(store.status().lastWriteError, /保存失败.*ENOSPC/)
  assert.equal(existsSync(file + '.lock'), false)
  assert.deepEqual(readdirSync(dir).filter((name) => name.includes('.tmp-')), [], '失败后临时文件要清理')

  store.mutateSync((draft) => { draft.items.push('next') })
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).items, ['old', 'next'])
  assert.equal(store.status().lastWriteError, null, '下一次成功写入清除最近写错误')
}))

test('写临时文件后、rename 前进程被杀：主文件仍是旧的有效数据，重启后可继续写入', () => withDir((dir) => {
  const file = join(dir, 'data.json')
  const store = createJsonStore({ file, initial: () => ({ items: [] }) })
  store.mutateSync((draft) => { draft.items = ['old'] })
  const moduleUrl = new URL('../lib/json-store.mjs', import.meta.url).href
  const script = [
    'const { createJsonStore } = await import(process.env.STORE_MODULE);',
    'const store = createJsonStore({ file: process.env.STORE_FILE, initial: () => ({ items: [] }), beforeRename() { process.exit(23) } });',
    'store.loadSync();',
    "store.writeSync({ items: ['old', 'uncommitted'] });",
  ].join('\n')
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, STORE_FILE: file, STORE_MODULE: moduleUrl },
    encoding: 'utf8',
    timeout: 10000,
  })
  assert.equal(child.status, 23, '子进程应在 rename 前被终止：' + String(child.stderr))
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { items: ['old'] }, '主文件保持旧值')
  assert.ok(readdirSync(dir).some((name) => name.includes('.tmp-')), '崩溃留下未提交的临时文件（不应被当作主数据）')

  const reloaded = createJsonStore({ file, initial: () => ({ items: [] }) })
  assert.deepEqual(reloaded.loadSync(), { items: ['old'] })
  reloaded.mutateSync((draft) => { draft.items.push('after-crash') })
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).items, ['old', 'after-crash'])
}))
