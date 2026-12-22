/**
 * 小宝 v0.19 · 子任务运行记录归档
 *
 * 运行记录超过 MAX_PERSISTED_RUNS 时，把旧的非活跃运行移到同目录的
 * subtasks-archive.jsonl（每行一条完整运行记录的 JSON，追加、0600）。
 * 幂等以 runId 判重：重复或并发的 flush 不会写出同一条两遍。归档是单向的，
 * 重启不会自动恢复到活跃运行列表；只有显式 readArchive 才能查到。
 */
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { serializeRun } from './subtask-store.mjs'

export function archiveFilePath(storageFile) {
  if (typeof storageFile !== 'string' || storageFile.trim() === '') return ''
  return join(dirname(resolve(storageFile)), 'subtasks-archive.jsonl')
}

function readArchive(file) {
  const result = { ids: new Set(), records: [], lastArchivedAt: null, fileTime: null }
  if (typeof file !== 'string' || file.trim() === '') return result
  let text
  try {
    if (!existsSync(file)) return result
    text = readFileSync(file, 'utf8')
    result.fileTime = statSync(file).mtime.toISOString()
  } catch {
    return result
  }
  let latest = null
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === '') continue
    let record
    try {
      record = JSON.parse(line)
    } catch {
      continue
    }
    if (record === null || typeof record !== 'object' || typeof record.runId !== 'string' || record.runId === '') continue
    if (result.ids.has(record.runId)) continue
    result.ids.add(record.runId)
    result.records.push(record)
    if (typeof record.archivedAt === 'string') {
      const time = Date.parse(record.archivedAt)
      if (Number.isFinite(time) && (latest === null || time > latest.time)) latest = { time, iso: record.archivedAt }
    }
  }
  result.lastArchivedAt = latest?.iso ?? (result.ids.size > 0 ? result.fileTime : null)
  return result
}

export function readArchivedRuns(file) {
  return readArchive(file).records
}

/** 给 status / UI 用的归档统计；只读，不创建文件。 */
export function archiveStats(file) {
  const archive = readArchive(file)
  return { count: archive.ids.size, lastArchivedAt: archive.lastArchivedAt }
}

/**
 * 把给定运行追加到归档。写失败会抛出，由调用方保留活跃记录。
 * @returns {{appended:string[], skipped:{runId:string,reason:string}[], stats:{count:number,lastArchivedAt:string|null}}}
 */
export function archiveRuns(file, runs, { now = Date.now() } = {}) {
  if (typeof file !== 'string' || file.trim() === '') throw new Error('没有配置归档文件路径')
  const archive = readArchive(file)
  const appended = []
  const skipped = []
  const lines = []
  const archivedAt = new Date(now).toISOString()
  const scheduled = new Set()
  for (const run of Array.isArray(runs) ? runs : []) {
    const runId = typeof run?.runId === 'string' ? run.runId : ''
    if (runId === '') {
      skipped.push({ runId: '', reason: 'missing_run_id' })
      continue
    }
    if (archive.ids.has(runId) || scheduled.has(runId)) {
      skipped.push({ runId, reason: 'already_archived' })
      continue
    }
    scheduled.add(runId)
    const record = { ...serializeRun(run), archivedAt }
    lines.push(JSON.stringify(record))
    appended.push(runId)
  }
  if (lines.length > 0) {
    mkdirSync(dirname(resolve(file)), { recursive: true })
    appendFileSync(file, lines.join('\n') + '\n', { encoding: 'utf8', mode: 0o600, flag: 'a' })
    try {
      chmodSync(file, 0o600)
    } catch {
      // Windows 上 chmod 仅能控制只读位，尽力而为。
    }
  }
  for (const runId of appended) archive.ids.add(runId)
  return { appended, skipped, stats: archiveStats(file) }
}
