import assert from 'node:assert/strict'
import http from 'node:http'
import test from 'node:test'

import { createTask, fetchBoard, getJson, postJson } from '../lib/board.mjs'

function stubServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      resolve({ server, base: `http://127.0.0.1:${port}` })
    })
  })
}

test('fetchBoard 兼容 {projects} 与 {tasks} 包装', async () => {
  const { server, base } = await stubServer((req, res) => {
    res.setHeader('content-type', 'application/json')
    if (req.url.startsWith('/api/projects')) res.end(JSON.stringify({ projects: [{ id: 'p1', name: '项目一' }] }))
    else res.end(JSON.stringify({ tasks: [{ id: 't1', projectId: 'p1', status: 'todo' }] }))
  })
  try {
    const board = await fetchBoard(base)
    assert.equal(board.projects.length, 1)
    assert.equal(board.tasks.length, 1)
  } finally {
    server.close()
  }
})

test('createTask 发送中文原话、agent 归属头并解析返回', async () => {
  let captured = null
  const { server, base } = await stubServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => { body += chunk })
    req.on('end', () => {
      captured = { method: req.method, url: req.url, headers: req.headers, body: JSON.parse(body) }
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ task: { id: 't9', identifier: 'P-9', projectId: 'p1', title: captured.body.title } }))
    })
  })
  try {
    const task = await createTask(base, {
      projectId: 'p1',
      title: '把筛选条件记住',
      description: '## 原始诉求\n> 刷新后仍保留',
      priority: 'medium',
      labels: ['bao:intake'],
    })
    assert.equal(task.identifier, 'P-9')
    assert.equal(captured.method, 'POST')
    assert.equal(captured.url, '/api/tasks')
    assert.equal(captured.body.projectId, 'p1')
    assert.equal(captured.body.title, '把筛选条件记住')
    assert.match(captured.body.description, /刷新后仍保留/)
    assert.deepEqual(captured.body.labels, ['bao:intake'])
    assert.match(String(captured.headers['x-taskboard-agent-name'] ?? ''), /bao/i)
  } finally {
    server.close()
  }
})

test('getJson 对非 2xx 抛错并带状态码', async () => {
  const { server, base } = await stubServer((req, res) => {
    res.statusCode = 500
    res.end('boom')
  })
  try {
    await assert.rejects(() => getJson(base, '/api/tasks'), /500/)
  } finally {
    server.close()
  }
})

test('postJson 超时返回明确错误', async () => {
  const { server, base } = await stubServer(() => {})
  try {
    await assert.rejects(() => postJson(base, '/api/tasks', {}, 50), /超时/)
  } finally {
    server.closeAllConnections?.()
    server.close()
  }
})
