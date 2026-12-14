import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const dir = mkdtempSync(join(tmpdir(), 'dsh-bao-local-'))
process.env.DSH_BAO_LOCAL_STORE = dir
const { createLocalBackend } = await import('../lib/backends/local.mjs')

test('本地后端：建卡、标识递增、列表排除已取消', async () => {
  const backend = createLocalBackend()
  const first = await backend.createTask({ title: '第一件事', status: 'todo' })
  const second = await backend.createTask({ title: '第二件事', status: 'todo' })
  assert.equal(first.identifier, 'LOCAL-1')
  assert.equal(second.identifier, 'LOCAL-2')
  const board = await backend.fetchBoard()
  assert.equal(board.projects.length, 1)
  assert.equal(board.projects[0].name, '本地清单')
  assert.equal(board.tasks.length, 2)
  await backend.moveTask(second.id, second.version, 'canceled')
  const after = await backend.fetchBoard()
  assert.equal(after.tasks.length, 1)
  assert.equal(after.tasks[0].identifier, 'LOCAL-1')
})

test('本地后端：版本冲突会被拒绝', async () => {
  const backend = createLocalBackend()
  const task = await backend.createTask({ title: '冲突检查' })
  await backend.moveTask(task.id, task.version, 'in_progress')
  await assert.rejects(() => backend.moveTask(task.id, task.version, 'done'), /版本冲突/)
})

test('本地后端：评论落盘且随卡回读', async () => {
  const backend = createLocalBackend()
  const task = await backend.createTask({ title: '评论检查' })
  await backend.addComment(task.id, '<!-- dsh-bao:brief:v1 -->\n目标：验证')
  const comments = await backend.getComments(task.id)
  assert.equal(comments.length, 1)
  assert.match(comments[0].body, /brief:v1/)
  const fresh = await backend.getTask(task.id)
  assert.equal(fresh.version, 1)
})

test('本地后端：并发建卡不丢号', async () => {
  const backend = createLocalBackend()
  const tasks = await Promise.all(
    ['a', 'b', 'c', 'd', 'e'].map((title) => backend.createTask({ title })),
  )
  const seqs = tasks.map((task) => Number(task.identifier.replace('LOCAL-', ''))).sort((a, b) => a - b)
  assert.equal(seqs.length, 5)
  assert.equal(new Set(seqs).size, 5)
})