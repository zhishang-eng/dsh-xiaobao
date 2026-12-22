/**
 * 小宝 · 本地知识库（v0.12；v0.13 增加历史报告静音整合）
 *
 * 设计约束：
 *  - 只存压缩结论，不存整段聊天：单条有界，落盘前抹掉常见凭据。
 *  - 显式记忆（remember）保存可复用事实/决策/偏好/风险/下一步；时间线里程碑只维护
 *    每个会话一条最新的 progress 进展，不随报告丢弃而丢失，也不逐工具刷屏。
 *  - 检索只做本地关键词 + 项目/类型过滤，不联网、不开向量库；别把检索说成语义理解。
 *  - 落盘在 ~/.dsh/storages/dsh-bao/knowledge.json（原子写、有上限；超限先淘汰最旧的自动进展）。
 */

import { randomUUID } from 'node:crypto'
import { basename } from 'node:path'

import { extractReportDetail, renderReportDetail, redactSecrets, stripMarkdownForSummary } from './timeline-reports.mjs'
import { createJsonStore } from './json-store.mjs'

export const KNOWLEDGE_VERSION = 1
export const MAX_STORED_NOTES = 500
export const KNOWLEDGE_KINDS = Object.freeze(['fact', 'decision', 'preference', 'progress', 'risk', 'todo'])

const MAX_TITLE_CHARS = 120
const MAX_CONTENT_CHARS = 2000
const MAX_TAGS = 8
const MAX_TAG_CHARS = 32
const MAX_SOURCE_FIELD_CHARS = 200

function fold(text) {
  const value = String(text ?? '')
  try {
    return value.normalize('NFKC').toLowerCase()
  } catch {
    return value.toLowerCase()
  }
}

function oneLine(text, max) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (value.length <= max) return value
  return value.slice(0, Math.max(0, max - 1)) + '…'
}

function cleanTitle(text) {
  return oneLine(redactSecrets(String(text ?? '')), MAX_TITLE_CHARS)
}

/** 正文保留分段（便于读六段稿式结论），但长度有界、换行归一、凭据抹除。 */
function cleanContent(text, max = MAX_CONTENT_CHARS) {
  let value = String(text ?? '').replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
  value = redactSecrets(value)
  if (value.length > max) value = value.slice(0, Math.max(0, max - 1)) + '…'
  return value
}

function normalizeKind(value, fallback = 'fact') {
  const kind = String(value ?? '').trim().toLowerCase()
  return KNOWLEDGE_KINDS.includes(kind) ? kind : fallback
}

function normalizeProject(value) {
  return oneLine(redactSecrets(String(value ?? '')), 80)
}

function projectFromCwd(cwd) {
  const raw = String(cwd ?? '').trim().replace(/[\\/]+$/, '')
  if (raw === '') return ''
  try {
    return normalizeProject(basename(raw))
  } catch {
    return ''
  }
}

function meaningfulLabel(raw) {
  const text = oneLine(redactSecrets(String(raw ?? '')), 60)
  return text === '' || /^会话(?:\s|$)/.test(text) ? '' : text
}

const TOPIC_MAX_CHARS = 44

/** 从结论正文提炼一个可区分的主题短标题，取不到时返回空串交给调用方兜底。 */
function topicFromContent(content) {
  let plain = stripMarkdownForSummary(content)
  plain = plain
    .replace(/^(?:历史时间线结论(?:（[^）]*）)?|进展|最新进展|此前进展)\s*[：:]\s*/u, '')
    .trim()
  if (plain === '') return ''
  const parts = plain
    .split(/[。！？!?；;]/u)
    .map((part) => part.replace(/^[：:，,、；;。\s]+|[：:，,、；;。\s]+$/gu, ''))
    .filter((part) => part !== '')
  const value = (parts.find((part) => part.length >= 4) ?? parts[0] ?? '')
  if (value === '') return ''
  if (value.length <= TOPIC_MAX_CHARS) return value
  const hard = value.slice(0, TOPIC_MAX_CHARS)
  const boundary = Math.max(hard.lastIndexOf('，'), hard.lastIndexOf(','), hard.lastIndexOf('；'), hard.lastIndexOf('：'), hard.lastIndexOf(' '))
  return (boundary >= 18 ? hard.slice(0, boundary) : hard).trim() + '…'
}

/**
 * 标题取这一条的主题，而不是项目名：项目名会让同一项目的几十条进展都叫「会话进展：解压缩」。
 * 优先用报告/会话自己的主题标题（跳过「会话 xxx」占位与纯项目名），否则从本条结论首句提炼。
 */
function progressTopic({ project, reportTitle, sessionTitle, sessionId, content }) {
  const projectLabel = meaningfulLabel(project)
  for (const raw of [reportTitle, sessionTitle]) {
    const label = meaningfulLabel(raw)
    if (label !== '' && label !== projectLabel) return label
  }
  const topic = topicFromContent(content)
  if (topic !== '') return topic
  return projectLabel || ('会话 ' + String(sessionId ?? '').slice(0, 8))
}

function automaticProgressTitle({ project, reportTitle, sessionTitle, sessionId, content }) {
  const label = progressTopic({ project, reportTitle, sessionTitle, sessionId, content })
  return '会话进展：' + label
}

function shortHash(text) {
  let hash = 2166136261
  for (const char of String(text ?? '')) {
    hash ^= char.codePointAt(0)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0).toString(36)
}

function formatLocalTime(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return ''
  const date = new Date(ms)
  const pad = (value) => String(value).padStart(2, '0')
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes())
}

function historicalProgressTitle({ project, reportTitle, sessionTitle, sessionId, at, content }) {
  const label = progressTopic({ project, reportTitle, sessionTitle, sessionId, content })
  const when = formatLocalTime(at)
  return cleanTitle('历史进展：' + label + (when === '' ? '' : ' · ' + when))
}

function normalizeConclusion(text) {
  return fold(String(text ?? '')).replace(/\s+/g, '')
}

/**
 * 把一份报告里待回填的结论装进若干 ≤2000 字的条目：摘要、进展、下一步按顺序尝试装入，
 * 装不下就开下一块，不截断或丢掉后面的新结论；单条结论自身加标题一定装得下。
 */
function packConclusionChunks(detail, header) {
  const empty = () => ({ summary: '', progress: [], nextSteps: [] })
  const chunks = []
  let current = empty()
  const hasAny = (value) => value.summary !== '' || value.progress.length > 0 || value.nextSteps.length > 0
  const fits = (value) => (header + renderReportDetail(value)).length <= MAX_CONTENT_CHARS
  const flush = () => {
    if (!hasAny(current)) return
    chunks.push(current)
    current = empty()
  }
  const add = (field, item) => {
    const candidate = field === 'summary'
      ? { ...current, summary: item }
      : { ...current, [field]: [...current[field], item] }
    if (fits(candidate)) {
      current = candidate
      return
    }
    flush()
    const single = field === 'summary'
      ? { ...empty(), summary: item }
      : { ...empty(), [field]: [item] }
    if (fits(single)) current = single
    else chunks.push(single)
  }
  if (detail.summary !== '') add('summary', detail.summary)
  for (const item of detail.progress) add('progress', item)
  for (const item of detail.nextSteps) add('nextSteps', item)
  flush()
  return chunks
}

function normalizeTags(tags) {
  const raw = Array.isArray(tags)
    ? tags
    : (typeof tags === 'string' ? tags.split(/[,，、]/) : [])
  const out = []
  for (const item of raw) {
    const tag = oneLine(redactSecrets(String(item ?? '')), MAX_TAG_CHARS)
    if (tag === '' || out.some((existing) => fold(existing) === fold(tag))) continue
    out.push(tag)
    if (out.length >= MAX_TAGS) break
  }
  return out
}

function safeIso(value, fallback = '') {
  if (typeof value === 'string') {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString()
  }
  return fallback
}

function cleanSourceField(value, max = MAX_SOURCE_FIELD_CHARS) {
  return oneLine(redactSecrets(String(value ?? '')), max)
}

function normalizeSource(input) {
  const raw = input?.source !== null && typeof input?.source === 'object' ? input.source : {}
  const origin = raw.origin === 'report' ? 'report' : 'manual'
  const source = { origin }
  const sessionId = cleanSourceField(raw.sessionId ?? input?.sessionId)
  const reportId = cleanSourceField(raw.reportId ?? input?.reportId)
  const cwd = cleanSourceField(raw.cwd ?? input?.cwd)
  const trigger = cleanSourceField(raw.trigger ?? input?.trigger)
  if (sessionId !== '') source.sessionId = sessionId
  if (reportId !== '') source.reportId = reportId
  if (cwd !== '') source.cwd = cwd
  if (trigger !== '') source.trigger = trigger
  return source
}

function fingerprintOf({ kind, project, title, content }) {
  return [kind, fold(project), fold(title), fold(content)].join('\u0001')
}

function parseKnowledgeFile(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('知识库文件格式无效：顶层不是对象')
  }
  if (raw.version !== undefined && raw.version !== KNOWLEDGE_VERSION) {
    throw new Error('知识库文件版本不支持：' + String(raw.version))
  }
  if (!Array.isArray(raw.notes)) {
    throw new Error('知识库文件格式无效：缺少 notes 数组')
  }
  return raw
}

function normalizeNotes(rawNotes, maxNotes) {
  const out = []
  for (const raw of rawNotes) {
    if (out.length >= maxNotes) break
    if (raw === null || typeof raw !== 'object' || typeof raw.id !== 'string' || raw.id.trim() === '') continue
    const content = cleanContent(raw.content)
    if (content === '') continue
    const kind = normalizeKind(raw.kind)
    const title = cleanTitle(raw.title) || oneLine(content.split('\n')[0], 60) || '未命名知识'
    const project = normalizeProject(raw.project) || '全局'
    const createdAt = safeIso(raw.createdAt) || new Date().toISOString()
    const updatedAt = safeIso(raw.updatedAt) || createdAt
    const archivedAt = safeIso(raw.archivedAt) || null
    out.push({
      id: raw.id.trim(),
      kind,
      title,
      content,
      project,
      tags: normalizeTags(raw.tags),
      sourceKey: cleanTitle(raw.sourceKey),
      source: normalizeSource(raw),
      fingerprint: typeof raw.fingerprint === 'string' && raw.fingerprint !== ''
        ? raw.fingerprint
        : fingerprintOf({ kind, project, title, content }),
      createdAt,
      updatedAt,
      archivedAt,
      archivedReason: archivedAt === null ? '' : cleanTitle(raw.archivedReason),
      supersededBy: typeof raw.supersededBy === 'string' ? raw.supersededBy.trim() : null,
    })
  }
  return out
}

/**
 * 知识库管理器：
 *   remember(input) / recall(input) / archive(input) / action(input)
 *   ingestReport({report, session})  把时间线里程碑写入该会话唯一的 progress 条目
 *   stats() / flush() / dispose()
 */
export function createKnowledgeBase({ storageFile, maxNotes } = {}) {
  const maxStored = Math.max(50, Math.min(2000, Number(maxNotes) || MAX_STORED_NOTES))
  const file = typeof storageFile === 'string' && storageFile.trim() !== '' ? storageFile : null
  const store = createJsonStore({
    file,
    initial: () => ({ version: KNOWLEDGE_VERSION, savedAt: null, notes: [] }),
    parse: parseKnowledgeFile,
  })
  let loaded = null
  try {
    loaded = store.loadSync()
  } catch {
    loaded = null
  }
  // 只有真正读到了合法快照才把它当现有知识；损坏降级时保持空内存且由 store 拒绝写入，绝不覆盖原文件。
  let notes = loaded === null ? [] : normalizeNotes(loaded.notes, maxStored)
  let disposed = false
  let lastPersistError = null

  function schedulePersist() {
    if (file === null) return
    const payload = {
      version: KNOWLEDGE_VERSION,
      savedAt: new Date().toISOString(),
      notes: notes.slice(0, maxStored),
    }
    try {
      store.writeSync(payload)
      lastPersistError = null
    } catch (error) {
      // 保存失败必须让调用方知道（返回错误并保留内存中的新数据）；健康/自检也会读到 store.status()。
      lastPersistError = error instanceof Error ? error.message : String(error)
      throw error
    }
  }

  function trim() {
    if (notes.length <= maxStored) return
    const removals = notes
      .map((note, index) => ({
        id: note.id,
        auto: note.source?.origin === 'report' || note.sourceKey.startsWith('session:') ? 0 : 1,
        at: Date.parse(note.updatedAt) || 0,
        index,
      }))
      .sort((a, b) => a.auto - b.auto || a.at - b.at || b.index - a.index)
      .slice(0, notes.length - maxStored)
    const removeIds = new Set(removals.map((item) => item.id))
    notes = notes.filter((note) => !removeIds.has(note.id))
  }

  function supersede(oldNote, newId, now) {
    oldNote.archivedAt = now
    oldNote.archivedReason = 'superseded'
    oldNote.supersededBy = newId
    oldNote.updatedAt = now
  }

  function remember(input = {}) {
    if (disposed) throw new Error('知识库已关闭')
    const kind = normalizeKind(input?.kind)
    const content = cleanContent(input?.content ?? input?.text ?? '')
    if (content === '') throw new Error('知识内容不能为空')
    let title = cleanTitle(input?.title)
    if (title === '') title = oneLine(content.split('\n')[0], 60)
    if (title === '') title = '未命名知识'
    const project = normalizeProject(input?.project) || projectFromCwd(input?.cwd) || '全局'
    const tags = normalizeTags(input?.tags)
    const sourceKey = cleanTitle(input?.sourceKey)
    const source = normalizeSource(input)
    const fp = fingerprintOf({ kind, project, title, content })
    const supersedesId = typeof input?.supersedes === 'string' ? input.supersedes.trim() : ''
    let old = null
    if (supersedesId !== '') {
      old = notes.find((note) => note.id === supersedesId) ?? null
      if (old === null) throw new Error('要替代的知识条目不存在：' + supersedesId)
      if (old.archivedAt !== null) throw new Error('要替代的知识条目已归档：' + supersedesId)
    }
    const now = new Date().toISOString()

    // 自动进展按 sourceKey 原地滚动更新，每个会话只保留一条最新 progress。
    if (sourceKey !== '') {
      const current = notes.find((note) => note.sourceKey === sourceKey && note.archivedAt === null)
      if (current !== undefined) {
        if (current.fingerprint === fp) {
          return { ok: true, deduped: true, updated: false, note: current, supersedes: null }
        }
        current.kind = kind
        current.title = title
        current.content = content
        current.project = project
        current.tags = tags
        current.source = source
        current.fingerprint = fp
        current.updatedAt = now
        if (old !== null && old.id !== current.id) supersede(old, current.id, now)
        trim()
        schedulePersist()
        return { ok: true, deduped: false, updated: true, note: current, supersedes: old?.id ?? null }
      }
    }

    const duplicate = notes.find((note) => note.archivedAt === null && note.fingerprint === fp) ?? null
    if (duplicate !== null) {
      if (old !== null && old.id !== duplicate.id) {
        supersede(old, duplicate.id, now)
        schedulePersist()
      }
      return { ok: true, deduped: true, updated: false, note: duplicate, supersedes: old?.id ?? null }
    }

    const note = {
      id: 'kb-' + randomUUID(),
      kind,
      title,
      content,
      project,
      tags,
      sourceKey,
      source,
      fingerprint: fp,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      archivedReason: '',
      supersededBy: null,
    }
    notes.unshift(note)
    if (old !== null) supersede(old, note.id, now)
    trim()
    schedulePersist()
    return { ok: true, deduped: false, updated: false, note, supersedes: old?.id ?? null }
  }

  function recall(input = {}) {
    const query = typeof input?.query === 'string' ? input.query.trim() : ''
    const project = typeof input?.project === 'string' ? input.project.trim() : ''
    const kindRaw = String(input?.kind ?? '').trim().toLowerCase()
    const kind = KNOWLEDGE_KINDS.includes(kindRaw) ? kindRaw : ''
    const rawLimit = Number(input?.limit)
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(50, Math.max(1, Math.floor(rawLimit))) : 8
    const active = notes.filter((note) => note.archivedAt === null)
    const projectFold = fold(project)
    const filtered = active.filter((note) => {
      if (kind !== '' && note.kind !== kind) return false
      if (projectFold === '') return true
      return fold(note.project + ' ' + String(note.source?.cwd ?? '')).includes(projectFold)
    })
    const terms = [...new Set(query.split(/[\s,，。；;、|/\\:_-]+/).map((term) => fold(term)).filter((term) => term !== ''))]
    const phrase = fold(query)
    let scored
    if (terms.length === 0) {
      scored = filtered.map((note) => ({ note, score: 0 }))
    } else {
      scored = filtered.map((note) => {
        const title = fold(note.title)
        const tags = fold(note.tags.join(' '))
        const projectText = fold(note.project + ' ' + String(note.source?.cwd ?? ''))
        const content = fold(note.content)
        let score = 0
        for (const term of terms) {
          if (title.includes(term)) score += 8
          if (tags.includes(term)) score += 6
          if (projectText.includes(term)) score += 4
          if (content.includes(term)) score += 2
        }
        if (phrase !== '' && title.includes(phrase)) score += 4
        return { note, score }
      }).filter((item) => item.score > 0)
    }
    scored.sort((a, b) => (b.score - a.score) || ((Date.parse(b.note.updatedAt) || 0) - (Date.parse(a.note.updatedAt) || 0)))
    const picked = scored.slice(0, limit).map((item) => item.note)
    const hasFilter = query !== '' || project !== '' || kind !== ''
    const summary = active.length === 0
      ? '知识库还没有有效条目'
      : (hasFilter
          ? '找到 ' + picked.length + ' 条知识（有效 ' + active.length + ' 条）'
          : '最近 ' + picked.length + ' 条知识（有效 ' + active.length + ' 条）')
    return { ok: true, notes: picked, count: picked.length, totalActive: active.length, query, project, kind, summary }
  }

  function archive(input = {}) {
    if (disposed) throw new Error('知识库已关闭')
    const id = typeof input?.id === 'string' ? input.id.trim() : ''
    if (id === '') throw new Error('归档需要条目 id')
    const note = notes.find((item) => item.id === id) ?? null
    if (note === null) throw new Error('没找到知识条目：' + id)
    if (note.archivedAt !== null) return { ok: true, archived: true, already: true, note }
    const now = new Date().toISOString()
    note.archivedAt = now
    note.updatedAt = now
    note.archivedReason = cleanTitle(input?.reason) || 'archived'
    schedulePersist()
    return { ok: true, archived: true, already: false, note }
  }

  function ingestReport({ report, session } = {}) {
    if (report === null || report === undefined || typeof report !== 'object') {
      return { ok: false, skipped: true, reason: '时间线报告为空' }
    }
    const sessionId = String(report.sessionId ?? session?.sessionId ?? '').trim()
    if (sessionId === '') return { ok: false, skipped: true, reason: '报告没有会话 id，无法归属知识' }
    const cwd = String(session?.cwd ?? '').trim()
    const project = projectFromCwd(cwd)
    // 规则稿只沉淀有效结论正文；模型稿保留已压缩的 summary / progress / nextSteps，
    // 两者都跳过「这段会话有 N 次工具调用」、工具流水、报错和内部旁白。
    const content = cleanContent(renderReportDetail(extractReportDetail(report)))
    if (content === '') return { ok: false, skipped: true, reason: '报告没有可沉淀的有效结论' }
    const result = remember({
      kind: 'progress',
      title: automaticProgressTitle({
        project,
        reportTitle: String(report.title ?? ''),
        sessionTitle: String(session?.title ?? ''),
        sessionId,
        content,
      }),
      content,
      project,
      cwd,
      tags: ['会话进展'],
      sourceKey: 'session:' + sessionId,
      source: {
        origin: 'report',
        sessionId,
        reportId: String(report.id ?? ''),
        cwd,
        trigger: String(report.trigger ?? ''),
      },
    })
    return { ok: true, skipped: false, ...result }
  }

  /**
   * 把以前的时间线报告逐份沉淀成可独立阅读的 progress：
   *   - 只收 extractReportDetail 认可的有效结论；工具流水、报错、内部旁白跳过。
   *   - 每份有结论的报告一条，sourceKey=`session:<id>:report:<reportId>`，
   *     不覆盖该会话滚动更新的最新进展，也不触碰显式记忆。
   *   - 跨报告（含当前知识库里已有自动进展）按结论去重，重复调用幂等；
   *     同结论较旧的报告不重复建条。旧的「每会话一条整合稿」归档，不删除。
   *   - 正文按报告有界（单条≤2000字），结论更多时只跳过重复，不截掉新结论。
   */
  function consolidateReportHistory(input = {}) {
    if (disposed) throw new Error('知识库已关闭')
    const reports = Array.isArray(input?.reports) ? input.reports : []
    const sessions = input?.sessions !== null && typeof input?.sessions === 'object' && !Array.isArray(input?.sessions)
      ? input.sessions
      : {}
    const grouped = new Map()
    reports.forEach((report, index) => {
      if (report === null || typeof report !== 'object') return
      const sessionId = String(report.sessionId ?? '').trim()
      if (sessionId === '') return
      const bucket = grouped.get(sessionId) ?? { sessionId, reports: [] }
      bucket.reports.push({ report, index })
      grouped.set(sessionId, bucket)
    })
    let reportsWithOutcome = 0
    let reportsDeduped = 0
    let conclusionsStored = 0
    let storedReports = 0
    const consolidatedNotes = []
    const legacyConsolidated = new Set()
    for (const note of notes) {
      if (note.archivedAt === null && note.source?.origin === 'report' && note.source?.trigger === 'consolidate' && note.source?.reportId === 'consolidated') {
        legacyConsolidated.add(note.id)
      }
    }
    for (const bucket of grouped.values()) {
      const session = sessions[bucket.sessionId] ?? {}
      const cwd = String(session.cwd ?? '').trim()
      const project = projectFromCwd(cwd)
      const sessionPrefix = 'session:' + bucket.sessionId
      const existingText = notes
        .filter((note) => note.archivedAt === null && note.source?.origin === 'report' && (
          note.source?.sessionId === bucket.sessionId ||
          note.sourceKey === sessionPrefix ||
          note.sourceKey.startsWith(sessionPrefix + ':report:')
        ) && !legacyConsolidated.has(note.id))
        .map((note) => normalizeConclusion(note.content))
      const seenConclusions = new Set()
      // 新报告先分配结论，旧报告只补尚未出现过的内容；同结论不在历史里重复建条。
      const ordered = bucket.reports.slice().sort((a, b) => ((Date.parse(String(b.report.generatedAt ?? '')) || 0) - (Date.parse(String(a.report.generatedAt ?? '')) || 0)) || (b.index - a.index))
      for (const entry of ordered) {
        const { report, index } = entry
        const detail = extractReportDetail(report)
        const all = [
          detail.summary,
          ...detail.progress,
          ...detail.nextSteps,
        ].filter((item) => typeof item === 'string' && item.trim() !== '')
        if (all.length === 0) continue
        reportsWithOutcome += 1
        const novel = { summary: '', progress: [], nextSteps: [] }
        let storedHere = 0
        const keep = (block, item) => {
          const key = normalizeConclusion(item)
          if (key === '' || seenConclusions.has(key)) return false
          seenConclusions.add(key)
          const coveredByExisting = existingText.some((body) => body.includes(key))
          if (coveredByExisting) return false
          block.push(item)
          return true
        }
        if (detail.summary !== '' && keep(['summary'], detail.summary)) {
          novel.summary = detail.summary
          storedHere += 1
        }
        if (detail.progress.length > 0) {
          const picked = []
          for (const item of detail.progress) {
            if (keep(picked, item)) storedHere += 1
          }
          novel.progress = picked
        }
        if (detail.nextSteps.length > 0) {
          const picked = []
          for (const item of detail.nextSteps) {
            if (keep(picked, item)) storedHere += 1
          }
          novel.nextSteps = picked
        }
        if (storedHere === 0) {
          reportsDeduped += 1
          continue
        }
        const at = Date.parse(String(report.generatedAt ?? '')) || 0
        const when = formatLocalTime(at)
        const header = '历史时间线结论' + (when === '' ? '' : '（' + when + '）') + '：\n\n'
        const chunks = packConclusionChunks(novel, header)
        const reportId = String(report.id ?? '').trim() ||
          ('legacy-' + (at || index) + '-' + shortHash(JSON.stringify(all)))
        const reportTitle = historicalProgressTitle({
          project,
          reportTitle: String(report.title ?? ''),
          sessionTitle: String(session.title ?? ''),
          sessionId: bucket.sessionId,
          at,
          content: renderReportDetail(detail),
        })
        storedReports += 1
        conclusionsStored += storedHere
        // 多数报告只装成一块；内容超过单条上限时（如信息量大的模型稿）按块续存，
        // 每块用独立 sourceKey，避免后面的新结论被 cleanContent 静默截掉。
        chunks.forEach((chunk, chunkIndex) => {
          const part = chunkIndex + 1
          const content = cleanContent(header + renderReportDetail(chunk))
          const partKey = part === 1
            ? sessionPrefix + ':report:' + reportId
            : sessionPrefix + ':report:' + reportId + ':part:' + part + ':' + shortHash(content)
          const title = part === 1 ? reportTitle : reportTitle + '（续 ' + part + '）'
          const result = remember({
            kind: 'progress',
            title,
            content,
            project,
            cwd,
            tags: ['会话进展', '历史报告'],
            sourceKey: partKey,
            source: {
              origin: 'report',
              sessionId: bucket.sessionId,
              reportId,
              cwd,
              trigger: 'consolidate',
            },
          })
          const partConclusions = (chunk.summary !== '' ? 1 : 0) + chunk.progress.length + chunk.nextSteps.length
          consolidatedNotes.push({
            id: result.note.id,
            sessionId: bucket.sessionId,
            title: result.note.title,
            project: result.note.project,
            reportId,
            part,
            scanned: 1,
            conclusions: partConclusions,
            updated: result.updated === true,
            deduped: result.deduped === true,
          })
        })
      }
    }
    let archivedLegacy = 0
    if (consolidatedNotes.length > 0 && legacyConsolidated.size > 0) {
      const now = new Date().toISOString()
      for (const id of legacyConsolidated) {
        const old = notes.find((item) => item.id === id)
        if (old === undefined || old.archivedAt !== null) continue
        old.archivedAt = now
        old.updatedAt = now
        old.archivedReason = 'superseded by per-report historical notes'
        archivedLegacy += 1
      }
      if (archivedLegacy > 0) schedulePersist()
    }
    const consolidatedSessions = new Set(consolidatedNotes.map((note) => note.sessionId)).size
    return {
      ok: true,
      action: 'consolidate',
      reportsScanned: reports.length,
      reportsWithOutcome,
      reportsSkipped: reports.length - reportsWithOutcome,
      reportsDeduped,
      sessionsScanned: grouped.size,
      consolidatedSessions,
      consolidatedReports: storedReports,
      consolidatedParts: consolidatedNotes.length,
      conclusionsStored,
      archivedLegacy,
      notes: consolidatedNotes,
    }
  }

  function action(input = {}) {
    const actionName = String(input?.action ?? 'recall').trim().toLowerCase()
    if (actionName === 'remember') return { action: 'remember', ...remember(input) }
    if (actionName === 'recall') return { action: 'recall', ...recall(input) }
    if (actionName === 'archive' || actionName === 'forget') return { action: 'archive', ...archive(input) }
    throw new Error('未知知识库 action：' + actionName + '；支持 remember / recall / archive')
  }

  function stats() {
    const active = notes.filter((note) => note.archivedAt === null)
    const byKind = {}
    const byProject = {}
    for (const note of active) {
      byKind[note.kind] = (byKind[note.kind] ?? 0) + 1
      byProject[note.project] = (byProject[note.project] ?? 0) + 1
    }
    const lastUpdatedAt = active
      .map((note) => note.updatedAt)
      .sort((a, b) => String(b).localeCompare(String(a)))[0] ?? null
    return {
      ok: true,
      version: KNOWLEDGE_VERSION,
      active: active.length,
      archived: notes.length - active.length,
      total: notes.length,
      byKind,
      byProject,
      lastUpdatedAt,
      maxNotes: maxStored,
      storage: store.status(),
      persistError: lastPersistError,
    }
  }

  function getNote(id) {
    const key = typeof id === 'string' ? id.trim() : ''
    if (key === '') return null
    return notes.find((note) => note.id === key) ?? null
  }

  async function flush() {
    if (lastPersistError !== null) throw new Error('知识库保存失败，最新数据仍在内存但尚未落盘：' + lastPersistError)
  }

  async function dispose() {
    disposed = true
    await flush()
  }

  return {
    remember,
    recall,
    archive,
    action,
    ingestReport,
    consolidateReportHistory,
    getNote,
    stats,
    flush,
    dispose,
    persistenceStatus: () => ({ ...store.status(), persistError: lastPersistError }),
  }
}
