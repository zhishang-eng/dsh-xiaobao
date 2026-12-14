import assert from 'node:assert/strict'
import test from 'node:test'

const { clearProbeCache, probeTaskboard, resolveBackend } = await import('../lib/backend.mjs')

test('backend=local 时绝不探测网络', async () => {
  clearProbeCache()
  const backend = await resolveBackend({ backend: 'local', apiBase: 'http://127.0.0.1:1' })
  assert.equal(backend.kind, 'local')
  assert.equal(backend.label, '本地清单')
})

test('probe 对不可达地址返回 false 且不抛错', async () => {
  const ok = await probeTaskboard('http://127.0.0.1:1', 300)
  assert.equal(ok, false)
})

test('auto：看板不可达时降级到本地', async () => {
  clearProbeCache()
  const backend = await resolveBackend({ backend: 'auto', apiBase: 'http://127.0.0.1:1' })
  assert.equal(backend.kind, 'local')
})

test('backend=taskboard：即使不可达也保持看板身份，由 health 报错', async () => {
  const backend = await resolveBackend({ backend: 'taskboard', apiBase: 'http://127.0.0.1:1' })
  assert.equal(backend.kind, 'taskboard')
  await assert.rejects(() => backend.health())
})

test('未知 backend 值按 auto 处理', async () => {
  clearProbeCache()
  const backend = await resolveBackend({ backend: 'nope', apiBase: 'http://127.0.0.1:1' })
  assert.equal(backend.kind, 'local')
})