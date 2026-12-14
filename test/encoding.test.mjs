import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { runCheck } from '../scripts/check-encoding.mjs'

test('仓库源码没有坏编码痕迹', async () => {
  const { problems } = await runCheck(path.resolve(import.meta.dirname, '..'))
  assert.deepEqual(problems, [])
})

test('能抓到 PUA、替换字符、BOM 与 CRLF', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'bao-enc-'))
  try {
    await writeFile(path.join(dir, 'bad-pua.mjs'), 'const title = "\uE000\uE001"\n', 'utf8')
    await writeFile(path.join(dir, 'bad-repl.md'), '坏字节：\uFFFD\n', 'utf8')
    await writeFile(path.join(dir, 'bad-bom.json'), '\uFEFF{}\n', 'utf8')
    await writeFile(path.join(dir, 'bad-crlf.txt'), 'line\r\n', 'utf8')
    await writeFile(path.join(dir, 'ok.mjs'), 'export const ok = 1\n', 'utf8')
    const { problems } = await runCheck(dir)
    const kinds = new Set(problems.map((item) => item.kind))
    assert.ok(kinds.has('pua'))
    assert.ok(kinds.has('replacement'))
    assert.ok(kinds.has('bom'))
    assert.ok(kinds.has('crlf'))
    assert.ok(!problems.some((item) => item.file.endsWith('ok.mjs')))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
