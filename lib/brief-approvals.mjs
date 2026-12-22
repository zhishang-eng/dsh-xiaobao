/**
 * 小宝 v0.22 · 任务简报审批账本
 *
 * 审批只由宿主 userQuestions 交互确认产生，记录“哪张卡、哪条简报评论、哪一版正文哈希、
 * 谁在什么时候确认的”。模型写评论、贴标签、改状态或传参数都不会写入或命中这里。
 * 账本损坏时按 fail-closed 处理：不认可旧批准；损坏文件由统一存储层隔离为 *.corrupt-*，
 * 尝试用最近的有效备份恢复，无可用备份则进入降级保护（禁止写入），绝不覆盖现场。
 */
import { createJsonStore } from './json-store.mjs'

const APPROVER = 'host-userQuestions'

function validRecord(record) {
  return record !== null
    && typeof record === 'object'
    && typeof record.taskId === 'string' && record.taskId !== ''
    && typeof record.briefCommentId === 'string' && record.briefCommentId !== ''
    && typeof record.briefHash === 'string' && /^[0-9a-f]{64}$/.test(record.briefHash)
    && typeof record.approvedAt === 'string' && record.approvedAt !== ''
    && record.approvedBy === APPROVER
}

function parseLedger(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('账本格式无效（不是对象）')
  if (raw.version !== undefined && raw.version !== 1) throw new Error('账本版本不支持：' + raw.version)
  if (!Array.isArray(raw.approvals)) throw new Error('账本格式无效（缺少 approvals 数组）')
  if (!raw.approvals.every(validRecord)) throw new Error('账本包含格式无效的审批记录')
  return { version: 1, approvals: raw.approvals }
}

export function createBriefApprovalLedger({ file = null } = {}) {
  let records = []
  let loadError = null

  const store = file === null
    ? null
    : createJsonStore({ file, initial: () => ({ version: 1, approvals: [] }), parse: parseLedger })

  if (store !== null) {
    store.loadSync()
    const status = store.status()
    if (status.degraded) {
      loadError = '任务简报审批账本损坏，已拒绝使用旧批准（已隔离损坏文件并进入降级保护）：' + (status.error ?? '未知原因')
      records = []
    } else {
      records = store.loadSync().approvals.slice()
    }
  }

  function find(task, brief) {
    if (!task || !brief) return null
    const taskId = String(task.id ?? task.taskId ?? '')
    const commentId = brief.commentId === null || brief.commentId === undefined ? '' : String(brief.commentId)
    const hash = typeof brief.bodyHash === 'string' ? brief.bodyHash : ''
    if (taskId === '' || commentId === '' || hash === '') return null
    return records.find((record) => record.taskId === taskId
      && record.briefCommentId === commentId
      && record.briefHash === hash) ?? null
  }

  function isApproved(task, brief) {
    if (loadError !== null) return false
    return find(task, brief) !== null
  }

  function approve(task, brief, { sessionId = null } = {}) {
    if (loadError !== null) throw new Error(loadError)
    const taskId = String(task?.id ?? task?.taskId ?? '')
    const commentId = brief?.commentId === null || brief?.commentId === undefined ? '' : String(brief.commentId)
    const hash = typeof brief?.bodyHash === 'string' ? brief.bodyHash : ''
    if (taskId === '' || commentId === '' || !/^[0-9a-f]{64}$/.test(hash)) {
      throw new Error('简报缺少任务 ID、评论 ID 或正文哈希，不能记录审批')
    }
    if (store === null) {
      const existing = find(task, brief)
      if (existing !== null) return existing
      const record = {
        taskId,
        briefCommentId: commentId,
        briefHash: hash,
        approvedAt: new Date().toISOString(),
        approvedBy: APPROVER,
        sessionId: typeof sessionId === 'string' && sessionId !== '' ? sessionId : null,
      }
      records = [...records, record]
      return record
    }
    const record = store.mutateSync((draft) => {
      const existing = draft.approvals.find((record) => record.taskId === taskId
        && record.briefCommentId === commentId
        && record.briefHash === hash) ?? null
      if (existing !== null) return existing
      const record = {
        taskId,
        briefCommentId: commentId,
        briefHash: hash,
        approvedAt: new Date().toISOString(),
        approvedBy: APPROVER,
        sessionId: typeof sessionId === 'string' && sessionId !== '' ? sessionId : null,
      }
      draft.approvals.push(record)
      return record
    })
    records = store.loadSync().approvals.slice()
    return record
  }

  return {
    isApproved,
    approve,
    list: () => records.slice(),
    error: () => loadError,
    storageFile: () => file,
    storageStatus: () => store === null ? { status: 'memory' } : store.status(),
  }
}
