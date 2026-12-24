// 本地清单后端：零依赖、单文件、统一存储层（原子写/备份/损坏隔离/降级保护）。任务形如看板卡，供 triage/面板复用。
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createJsonStore, StorageDegradedError } from '../json-store.mjs'

const STORE_OVERRIDE = String(process.env.DSH_BAO_LOCAL_STORE ?? '').trim()
const STORE_DIR = STORE_OVERRIDE === '' ? join(homedir(), '.dsh', 'storages', 'dsh-bao') : join(STORE_OVERRIDE)
const STORE_FILE = join(STORE_DIR, 'tasks.json')
const PROJECT = { id: 'local', name: '本地清单', workspacePath: '' }
const ALLOWED = ['backlog', 'todo', 'in_progress', 'blocked', 'in_review', 'done', 'canceled']
const STORE_VERSION = 1

function emptyStore() {
  return { version: STORE_VERSION, seq: 0, commentSeq: 0, tasks: [], comments: [] }
}

function parseStore(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('tasks.json 格式无效（不是对象）')
  if (raw.version !== undefined && raw.version !== STORE_VERSION) throw new Error('tasks.json 版本不支持：' + raw.version)
  if (!Array.isArray(raw.tasks) || !Array.isArray(raw.comments)) throw new Error('tasks.json 缺少 tasks/comments 数组')
  if (!Number.isFinite(Number(raw.seq)) || !Number.isFinite(Number(raw.commentSeq))) throw new Error('tasks.json 缺少 seq/commentSeq')
  for (const task of raw.tasks) {
    if (task === null || typeof task !== 'object' || typeof task.id !== 'string' || typeof task.title !== 'string') {
      throw new Error('tasks.json 中任务记录无效')
    }
  }
  return {
    version: STORE_VERSION,
    seq: Number(raw.seq),
    commentSeq: Number(raw.commentSeq),
    tasks: raw.tasks,
    comments: raw.comments,
  }
}

const store = createJsonStore({ file: STORE_FILE, initial: emptyStore, parse: parseStore })

/** 供插件健康汇总读取本地任务库的存储状态（加载一次以反映磁盘上的损坏/降级）。 */
export function localStorageStatus() {
  try { store.loadSync() } catch { /* 状态由 store 记录，这里只负责触发加载 */ }
  return store.status()
}

function load() {
  return store.loadSync()
}

function assertUsable() {
  const status = store.status()
  if (status.status === 'degraded') {
    throw new StorageDegradedError(status.error ?? '本地清单存储处于降级保护')
  }
}

function mutate(fn) {
  // 锁内基于最新文件读-改-写；冲突/写失败/降级都会抛错给调用方。
  return store.mutateSync(fn)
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
      store.loadSync()
      const status = store.status()
      if (status.degraded) {
        return { ok: false, detail: '本地清单存储降级：' + (status.error ?? '未知原因') }
      }
      let detail = '本地清单可用（' + STORE_FILE + '）'
      if (status.recovered) detail += '；已从备份恢复：' + (status.restoredFrom ?? '')
      return { ok: true, detail }
    },
    async fetchBoard() {
      assertUsable()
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
      assertUsable()
      const store = load()
      const task = store.tasks.find((item) => item.id === id || item.identifier === id)
      if (task === undefined) throw new Error('没找到卡 ' + id)
      return task
    },
    async getComments(taskId) {
      assertUsable()
      const store = load()
      return store.comments.filter((comment) => comment.taskId === taskId)
    },
    async addComment(taskId, body, meta = null) {
      return mutate((store) => {
        const task = store.tasks.find((item) => item.id === taskId || item.identifier === taskId)
        if (task === undefined) throw new Error('没找到卡 ' + taskId)
        store.commentSeq += 1
        const comment = {
          id: 'c-' + store.commentSeq,
          taskId: task.id,
          body: String(body ?? ''),
          authorName: typeof meta?.authorName === 'string' && meta.authorName.trim() !== '' ? meta.authorName : '小宝',
          ...(typeof meta?.authorId === 'string' && meta.authorId.trim() !== '' ? { authorId: meta.authorId } : {}),
          ...(typeof meta?.threadId === 'string' && meta.threadId.trim() !== '' ? { threadId: meta.threadId } : {}),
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
      assertUsable()
      const store = load()
      return store.tasks.find((item) => item.identifier === identifier) ?? null
    },
  }
}
