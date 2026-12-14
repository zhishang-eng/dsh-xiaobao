// 看板后端：只依赖 HTTP 契约，不 import 对方代码。
import { addComment, createTask, fetchBoard, getComments, getTask, moveTask } from '../board.mjs'

export function createTaskboardBackend(base) {
  const apiBase = String(base ?? '').trim().replace(/\/+$/, '')
  return {
    kind: 'taskboard',
    label: '任务看板',
    apiBase,
    async health() {
      const response = await fetch(apiBase + '/api/projects', { signal: AbortSignal.timeout(2500) })
      if (!response.ok) throw new Error('HTTP ' + response.status)
      return { ok: true, detail: '看板可用' }
    },
    fetchBoard: () => fetchBoard(apiBase),
    createTask: (body) => createTask(apiBase, body),
    getTask: (id) => getTask(apiBase, id),
    getComments: (id, timeoutMs) => getComments(apiBase, id, timeoutMs),
    addComment: (id, body) => addComment(apiBase, id, body),
    moveTask: (id, version, status) => moveTask(apiBase, id, version, status),
  }
}