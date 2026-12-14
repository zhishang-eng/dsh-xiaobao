import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { clearScanCache, scanWorkspace } from '../lib/scan.mjs'

async function fixture() {
  return mkdtemp(path.join(tmpdir(), 'bao-scan-'))
}

test('空目录与不存在的目录都安全降级', async () => {
  const dir = await fixture()
  try {
    const empty = await scanWorkspace(dir)
    assert.deepEqual(empty, { stack: '', testCommand: '', docs: [], fileCount: 0, paths: [] })
    const missing = await scanWorkspace(path.join(dir, 'nope'))
    assert.equal(missing.fileCount, 0)
    assert.deepEqual(await scanWorkspace(''), empty)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('Node 项目：识别技术栈、测试命令、文档，跳过 node_modules 与超深目录', async () => {
  const dir = await fixture()
  try {
    await writeFile(path.join(dir, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node --test' }, devDependencies: { typescript: '^5' } }))
    await writeFile(path.join(dir, 'README.md'), '# x')
    await mkdir(path.join(dir, 'src'))
    await writeFile(path.join(dir, 'src', 'a.js'), 'export const a = 1')
    await mkdir(path.join(dir, 'node_modules'))
    await writeFile(path.join(dir, 'node_modules', 'x.js'), 'x')
    await mkdir(path.join(dir, 'a', 'b', 'c'), { recursive: true })
    await writeFile(path.join(dir, 'a', 'b', 'c', 'deep.js'), 'x')
    clearScanCache()
    const scan = await scanWorkspace(dir)
    assert.match(scan.stack, /^Node/)
    assert.match(scan.stack, /typescript/)
    assert.equal(scan.testCommand, 'npm test')
    assert.ok(scan.docs.includes('README.md'))
    assert.ok(scan.paths.includes('src/a.js'))
    assert.ok(!scan.paths.includes('node_modules/x.js'))
    assert.ok(!scan.paths.includes('a/b/c/deep.js'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('Python 项目优先识别 pytest', async () => {
  const dir = await fixture()
  try {
    await writeFile(path.join(dir, 'requirements.txt'), 'flask\npytest\n')
    await writeFile(path.join(dir, 'app.py'), 'print(1)')
    clearScanCache()
    const scan = await scanWorkspace(dir)
    assert.match(scan.stack, /Python/)
    assert.equal(scan.testCommand, 'pytest')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('60 秒缓存生效，清缓存后能看到新文件', async () => {
  const dir = await fixture()
  try {
    await writeFile(path.join(dir, 'a.txt'), 'a')
    clearScanCache()
    const first = await scanWorkspace(dir)
    assert.equal(first.fileCount, 1)
    await writeFile(path.join(dir, 'b.txt'), 'b')
    const cached = await scanWorkspace(dir)
    assert.equal(cached.fileCount, 1)
    clearScanCache()
    const fresh = await scanWorkspace(dir)
    assert.equal(fresh.fileCount, 2)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
