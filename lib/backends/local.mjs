// 本地清单后端：零依赖、单文件、原子写。任务形如看板卡，供 triage/面板复用。
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const STORE_OVERRIDE = String(process.env.DSH_BAO_LOCAL_STORE ?? '').trim()
const STORE_DIR = STORE_OVERRIDE === '' ? join(homedir(), '.dsh', 'storages', 'dsh-bao') : join(STORE_OVERRIDE)
const STORE_FILE = join(STORE_DIR, 'tasks.json')
const PROJECT = { id: 'local', name: '本地清单', workspacePath: '' }
const ALLOWED = ['backlog', 'todo', 'in_progress', 'blocked', 'in_review', 'done', 'canceled']

function emptyStore() {
  return { seq: 0, commentSeq: 0, tasks: [], comments: [] }
}

function load() {
  try {
    if (!existsSync(STORE_FILE)) return emptyStore()
    const parsed = JSON.parse(readFileSync(STORE_FILE, 'utf8'))
    return {
      seq: Number(parsed.seq) || 0,
      commentSeq: Number(parsed.commentSeq) || 0,
      tasks: Array.isArray(parsed.tasks) ? parsed.tasks : [],
      comments: Array.isArray(parsed.comments) ? parsed.comments : [],
    }
  } catch {
    return emptyStore()
  }
}

function save(store) {
  mkdirSync(STORE_DIR, { recursive: true })
  const tmp = STORE_FILE + '.tmp-' + process.pid
  writeFileSync(tmp, JSON.stringify(store, null, 2), 'utf8')
  renameSync(tmp, STORE_FILE)
}

// 串行化写操作，避免并发建卡互相覆盖。
let chain = Promise.resolve()
function mutate(fn) {
  const run = chain.then(() => {
    const store = load()
    const result = fn(store)
    save(store)
    return result
  })
  chain = run.catch(() => {})
  return run
}

function makeTask(store, body) {
  store.seq += 1
  const now = new Date().toISOString()
  const status = ALLOWED.includes(body.status) ? body.status : 'todo'
  return {
    id: 'local-' + Date.now().toString(36) + '-' + store.seq,
    identifier: 'LOCAL-' + store.seq,
    projectId: 'local',
    title: String(body.title ?? '').trim(),
    description: String(body.description ?? ''),
    status,
    priority: String(body.priority ?? 'medium'),
    labels: Array.isArray(body.labels) ? body.labels.map(String) : [],
    dueDate: body.dueDate ?? null,
    createdAt: now,
    updatedAt: now,
    version: 1,
    threadId: null,
    assignee: '',
    relations: {},
  }
}

export function createLocalBackend() {
  return {
    kind: 'local',
    label: '本地清单',
    async health() {
      return { ok: true, detail: '本地清单可用（' + STORE_FILE + '）' }
    },
    async fetchBoard() {
      const store = load()
      const tasks = store.tasks.filter((task) => task.status !== 'canceled')
      return {
        projects: [PROJECT],
        tasks,
        fetchedAt: new Date().toISOString(),
      }
    },
    async createTask(body) {
      return mutate((store) => {
        const task = makeTask(store, body)
        store.tasks.push(task)
        return task
      })
    },
    async getTask(id) {
      const store = load()
      const task = store.tasks.find((item) => item.id === id || item.identifier === id)
      if (task === undefined) throw new Error('没找到卡 ' + id)
      return task
    },
    async getComments(taskId) {
      const store = load()
      return store.comments.filter((comment) => comment.taskId === taskId)
    },
    async addComment(taskId, body) {
      return mutate((store) => {
        const task = store.tasks.find((item) => item.id === taskId || item.identifier === taskId)
        if (task === undefined) throw new Error('没找到卡 ' + taskId)
        store.commentSeq += 1
        const comment = {
          id: 'c-' + store.commentSeq,
          taskId: task.id,
          body: String(body ?? ''),
          authorName: '小宝',
          createdAt: new Date().toISOString(),
        }
        store.comments.push(comment)
        task.updatedAt = comment.createdAt
        return comment
      })
    },
    async moveTask(id, version, status) {
      if (!ALLOWED.includes(status)) throw new Error('不支持的状态：' + status)
      return mutate((store) => {
        const task = store.tasks.find((item) => item.id === id || item.identifier === id)
        if (task === undefined) throw new Error('没找到卡 ' + id)
        if (Number(task.version) !== Number(version)) throw new Error('版本冲突：卡已被改动，先刷新')
        task.status = status
        task.version = Number(task.version) + 1
        task.updatedAt = new Date().toISOString()
        return { ok: true, task }
      })
    },
    async findByIdentifier(identifier) {
      const store = load()
      return store.tasks.find((item) => item.identifier === identifier) ?? null
    },
  }
}