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

test('探测失败会重试一次；连续失败走短缓存', async () => {
  const { createServer } = await import('node:http')
  let hits = 0
  const server = createServer((req, res) => {
    hits += 1
    res.statusCode = 503
    res.end('{}')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  try {
    const mod = await import('../lib/backend.mjs')
    mod.clearProbeCache()
    const first = await mod.probeTaskboard('http://127.0.0.1:' + port, 800)
    assert.equal(first, false)
    assert.equal(hits, 2, '失败应先重试一次')
    mod.clearProbeCache()
    const again = await mod.probeTaskboard('http://127.0.0.1:' + port, 800)
    assert.equal(again, false)
    assert.equal(hits, 4, '清缓存后再探测，仍应重试一次')
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('上次成功连的是看板：探测失败仍保持看板身份（不静默降级）', async () => {
  const mod = await import('../lib/backend.mjs')
  mod.clearProbeCache()
  const backend = await mod.resolveBackend(
    { backend: 'auto', apiBase: 'http://127.0.0.1:1' },
    { previousKind: 'taskboard' },
  )
  assert.equal(backend.kind, 'taskboard')
})

test('从未连上看板时 auto 才降级到本地', async () => {
  const mod = await import('../lib/backend.mjs')
  mod.clearProbeCache()
  const backend = await mod.resolveBackend(
    { backend: 'auto', apiBase: 'http://127.0.0.1:1' },
    { previousKind: 'local' },
  )
  assert.equal(backend.kind, 'local')
})
