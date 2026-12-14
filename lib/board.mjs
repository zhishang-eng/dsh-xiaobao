/**
 * 任务看板 HTTP 客户端（loopback，无鉴权）。
 * 只依赖 fetch；读失败抛错，写失败抛错，由上层决定降级。
 */

export const DEFAULT_API_BASE = 'http://127.0.0.1:47825'

const AGENT_HEADERS = {
  'x-taskboard-client': 'dsh-bao',
  'x-taskboard-agent-id': 'dsh-bao',
  // HTTP 头只能是 ByteString，中文会直接抛 TypeError；中文展示名放在任务正文里。
  'x-taskboard-agent-name': 'bao-assistant',
}

function root(base) {
  return String(base ?? DEFAULT_API_BASE).replace(/\/+$/, '')
}

async function readJson(res, path) {
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(path + ' → HTTP ' + res.status + (text === '' ? '' : ' · ' + text.slice(0, 200)))
  }
  return res.json()
}

function isTimeout(err) {
  const name = String(err?.name ?? '')
  const message = String(err?.message ?? '')
  return name === 'TimeoutError' || /abort/i.test(name) || /aborted/i.test(message)
}

export async function getJson(base, path, timeoutMs = 8000) {
  try {
    const res = await fetch(root(base) + path, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    })
    return await readJson(res, path)
  } catch (err) {
    if (isTimeout(err)) throw new Error(path + ' → 超时（' + timeoutMs + 'ms）')
    throw err
  }
}

export async function postJson(base, path, body, timeoutMs = 12000) {
  try {
    const res = await fetch(root(base) + path, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json', ...AGENT_HEADERS },
      body: JSON.stringify(body ?? {}),
      signal: AbortSignal.timeout(timeoutMs),
    })
    return await readJson(res, path)
  } catch (err) {
    if (isTimeout(err)) throw new Error(path + ' → 超时（' + timeoutMs + 'ms）')
    throw err
  }
}

/** 拉全量项目与任务；兼容裸数组与 {projects}/{tasks} 两种包装。 */
export async function fetchBoard(base) {
  const [projectsRaw, tasksRaw] = await Promise.all([
    getJson(base, '/api/projects'),
    getJson(base, '/api/tasks'),
  ])
  const projects = Array.isArray(projectsRaw) ? projectsRaw : (projectsRaw.projects ?? [])
  const tasks = Array.isArray(tasksRaw) ? tasksRaw : (tasksRaw.tasks ?? [])
  return { projects, tasks }
}

export async function createTask(base, body) {
  const data = await postJson(base, '/api/tasks', body)
  return data.task ?? data
}

/** 单卡详情（含最新 version），用于乐观并发写。 */
export async function getTask(base, taskId) {
  const data = await getJson(base, '/api/tasks/' + encodeURIComponent(taskId))
  return data.task ?? data
}

/** 卡片评论（最早在前）。 */
export async function getComments(base, taskId, timeoutMs = 6000) {
  const data = await getJson(base, '/api/tasks/' + encodeURIComponent(taskId) + '/comments', timeoutMs)
  return Array.isArray(data) ? data : (data.comments ?? [])
}

/** 加评论；body 必填。 */
export async function addComment(base, taskId, body) {
  return postJson(base, '/api/tasks/' + encodeURIComponent(taskId) + '/comments', { body })
}

/** 改状态：必须带最新 version。 */
export async function moveTask(base, taskId, version, status) {
  return postJson(base, '/api/tasks/' + encodeURIComponent(taskId) + '/move', { version, status })
}
