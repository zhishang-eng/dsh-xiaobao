/**
 * 小宝 v0.22 · 用户数据控制（导出 / 导入 / 手工恢复备份 / 清理隔离历史）
 *
 * 设计边界：
 *   - 只处理明确列出的关键数据文件；secrets.json、wecom.log 与可重建缓存 triage.json 永不进入备份包。
 *   - 只允许恢复同一数据文件自己的 `.bak-*` 轮转备份，拒绝任意路径读写。
 *   - 导入先整包校验、再留导入前快照，最后逐项原子写入；中途失败尽力回滚已写入项。
 *   - 目标文件存在写锁时拒绝操作；导入/恢复后必须重启 DSH 或重载插件才会加载新数据。
 *   - 所有写操作追加到 storage-audit.jsonl（不记录数据正文）。
 */
import {
  appendFileSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'

export const BACKUP_FORMAT = 'dsh-bao-backup'
export const BACKUP_FORMAT_VERSION = 1
export const DATA_COMPONENTS = Object.freeze([
  { name: 'tasks', file: 'tasks.json', label: '本地任务与评论' },
  { name: 'snoozes', file: 'snoozes.json', label: '分诊静音' },
  { name: 'digest', file: 'digest.json', label: '每日简报记录' },
  { name: 'notified', file: 'notified.json', label: '通知去重记录' },
  { name: 'subtasks', file: 'subtasks.json', label: '子任务运行记录' },
  { name: 'briefApprovals', file: 'brief-approvals.json', label: '简报审批账本' },
  { name: 'knowledge', file: 'knowledge.json', label: '本地知识库' },
  { name: 'timeline', file: 'timeline-reports.json', label: '会话时间线报告' },
  { name: 'failureRecovery', file: 'failure-recovery.json', label: '回合失败续跑记录' },
])
export const EXCLUDED_FILES = Object.freeze(['secrets.json', 'wecom.log', 'triage.json'])

function stampOf(ms) {
  return new Date(ms).toISOString().replace(/[-:.]/g, '')
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

export function resolveStorageDir(env = process.env) {
  const root = typeof env.DSH_HOME === 'string' && env.DSH_HOME.trim() !== ''
    ? env.DSH_HOME.trim()
    : join(homedir(), '.dsh')
  return join(root, 'storages', 'dsh-bao')
}

/** 任务文件支持旧的 DSH_BAO_LOCAL_STORE 独立目录覆盖，与 lib/backends/local.mjs 保持一致。 */
export function resolveComponents({ env = process.env, dataDir } = {}) {
  const storageDir = dataDir ?? resolveStorageDir(env)
  const tasksDir = dataDir ?? (typeof env.DSH_BAO_LOCAL_STORE === 'string' && env.DSH_BAO_LOCAL_STORE.trim() !== ''
    ? env.DSH_BAO_LOCAL_STORE.trim()
    : storageDir)
  return DATA_COMPONENTS.map((component) => ({
    ...component,
    path: join(component.name === 'tasks' ? tasksDir : storageDir, component.file),
  }))
}

export function auditFile(dataDir = resolveStorageDir()) {
  return join(dataDir, 'storage-audit.jsonl')
}

function appendAudit(dataDir, entry) {
  try {
    mkdirSync(dataDir, { recursive: true })
    appendFileSync(auditFile(dataDir), JSON.stringify(entry) + '\n', { encoding: 'utf8', mode: 0o600 })
  } catch {
    /* 审计日志是旁路记录，不阻断已成功的数据操作；失败时保持主操作结果真实。 */
  }
}

function writeExclusiveSync(target, text) {
  mkdirSync(dirname(target), { recursive: true })
  const fd = openSync(target, 'wx')
  try {
    writeFileSync(fd, text, 'utf8')
    fsyncSync(fd)
  } finally {
    try { closeSync(fd) } catch { /* ignore */ }
  }
}

function atomicWriteSync(target, text) {
  mkdirSync(dirname(target), { recursive: true })
  const tmp = target + '.tmp-' + process.pid + '-' + randomBytes(4).toString('hex')
  let fd
  try {
    fd = openSync(tmp, 'wx')
    writeFileSync(fd, text, 'utf8')
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    renameSync(tmp, target)
    try {
      const dirFd = openSync(dirname(target), 'r')
      try { fsyncSync(dirFd) } finally { try { closeSync(dirFd) } catch { /* ignore */ } }
    } catch { /* Windows 上目录 fsync 可能不可用：尽力而为 */ }
  } catch (error) {
    if (fd !== undefined) {
      try { closeSync(fd) } catch { /* ignore */ }
    }
    try { unlinkSync(tmp) } catch { /* ignore */ }
    throw error
  }
}

function readIfExists(path) {
  try {
    return readFileSync(path, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw error
  }
}

function infoOf(path, name) {
  try {
    const st = statSync(path)
    return { name, bytes: st.size, mtime: new Date(st.mtimeMs).toISOString(), path }
  } catch {
    return null
  }
}

function readPackageVersion() {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    return typeof pkg.version === 'string' ? pkg.version : 'unknown'
  } catch {
    return 'unknown'
  }
}

export function listStorage(options = {}) {
  const env = options.env ?? process.env
  const storageDir = options.dataDir ?? resolveStorageDir(env)
  const components = resolveComponents({ env, dataDir: options.dataDir }).map((component) => {
    const dir = dirname(component.path)
    const prefix = basename(component.path)
    let names = []
    try { names = readdirSync(dir) } catch { names = [] }
    const main = infoOf(component.path, prefix)
    let validJson = null
    if (main !== null) {
      try { JSON.parse(readFileSync(component.path, 'utf8')); validJson = true } catch { validJson = false }
    }
    const backups = names
      .filter((name) => name.startsWith(prefix + '.bak-'))
      .sort()
      .reverse()
      .map((name) => infoOf(join(dir, name), name))
      .filter(Boolean)
    const corrupt = names
      .filter((name) => name.startsWith(prefix + '.corrupt-'))
      .sort()
      .reverse()
      .map((name) => infoOf(join(dir, name), name))
      .filter(Boolean)
    const preRestore = names
      .filter((name) => name.startsWith(prefix + '.pre-restore-'))
      .sort()
      .reverse()
      .map((name) => infoOf(join(dir, name), name))
      .filter(Boolean)
    let degraded = null
    const marker = component.path + '.degraded'
    if (existsSync(marker)) {
      try {
        const parsed = JSON.parse(readFileSync(marker, 'utf8'))
        degraded = parsed !== null && typeof parsed === 'object' ? parsed : { reason: '存储降级标记' }
      } catch {
        degraded = { reason: '存储降级标记（内容损坏）' }
      }
    }
    return {
      ...component,
      main,
      validJson,
      backups,
      corrupt,
      preRestore,
      degraded,
      locked: existsSync(component.path + '.lock'),
    }
  })
  return { storageDir, components, excluded: [...EXCLUDED_FILES], auditFile: auditFile(storageDir) }
}

function collectBundle(components, now) {
  return {
    format: BACKUP_FORMAT,
    formatVersion: BACKUP_FORMAT_VERSION,
    exportedAt: new Date(now).toISOString(),
    pluginVersion: readPackageVersion(),
    excluded: [...EXCLUDED_FILES],
    components: components.map((component) => {
      const content = readIfExists(component.path)
      if (content === null) return { name: component.name, present: false }
      let validJson = true
      try { JSON.parse(content) } catch { validJson = false }
      return { name: component.name, present: true, validJson, bytes: Buffer.byteLength(content, 'utf8'), content }
    }),
  }
}

export function exportData(options = {}) {
  const env = options.env ?? process.env
  const now = typeof options.now === 'number' ? options.now : Date.now()
  const storageDir = options.dataDir ?? resolveStorageDir(env)
  const components = resolveComponents({ env, dataDir: options.dataDir })
  const bundle = collectBundle(components, now)
  let outFile = options.outFile
  if (typeof outFile !== 'string' || outFile.trim() === '') {
    let candidate = join(storageDir, 'exports', 'bao-export-' + stampOf(now) + '.json')
    if (existsSync(candidate)) candidate = join(storageDir, 'exports', 'bao-export-' + stampOf(now) + '-' + randomBytes(3).toString('hex') + '.json')
    outFile = candidate
  }
  atomicWriteSync(outFile, JSON.stringify(bundle, null, 2))
  const invalid = bundle.components.filter((c) => c.present && c.validJson === false).map((c) => c.name)
  appendAudit(storageDir, {
    at: new Date(now).toISOString(),
    action: 'export',
    file: basename(outFile),
    components: bundle.components.filter((c) => c.present).map((c) => c.name),
    invalidJson: invalid,
  })
  return {
    outFile,
    exported: bundle.components.filter((c) => c.present).map((c) => c.name),
    missing: bundle.components.filter((c) => !c.present).map((c) => c.name),
    invalidJson: invalid,
  }
}

function validateBundle(bundle) {
  if (bundle === null || typeof bundle !== 'object' || Array.isArray(bundle)) throw new Error('备份包不是 JSON 对象')
  if (bundle.format !== BACKUP_FORMAT) throw new Error('不是小宝备份包（format 应为 ' + BACKUP_FORMAT + '）')
  if (bundle.formatVersion !== BACKUP_FORMAT_VERSION) throw new Error('不支持的备份包版本：' + String(bundle.formatVersion))
  if (!Array.isArray(bundle.components)) throw new Error('备份包缺少 components 数组')
}

/** 校验整包：未知/重复数据项、损坏 JSON 一律在写入任何文件之前拒绝。 */
export function parseImportBundle(bundle) {
  validateBundle(bundle)
  const known = new Map(DATA_COMPONENTS.map((component) => [component.name, component]))
  const seen = new Set()
  const planned = []
  for (const entry of bundle.components) {
    if (entry === null || typeof entry !== 'object') throw new Error('备份包包含无效数据项')
    const component = known.get(entry.name)
    if (component === undefined) throw new Error('备份包包含未知数据项：' + String(entry.name))
    if (seen.has(entry.name)) throw new Error('备份包包含重复数据项：' + entry.name)
    seen.add(entry.name)
    if (entry.present === false) continue
    if (typeof entry.content !== 'string') throw new Error('数据项 ' + entry.name + ' 缺少内容')
    try {
      const parsed = JSON.parse(entry.content)
      if (parsed === null || typeof parsed !== 'object') throw new Error('不是 JSON 对象/数组')
    } catch (error) {
      throw new Error('数据项 ' + entry.name + ' 内容不是合法 JSON，整包已拒绝：' + messageOf(error))
    }
    planned.push({ component, content: entry.content })
  }
  if (planned.length === 0) throw new Error('备份包中没有可导入的数据')
  return planned
}

export function importData(options = {}) {
  const env = options.env ?? process.env
  const now = typeof options.now === 'number' ? options.now : Date.now()
  const storageDir = options.dataDir ?? resolveStorageDir(env)
  let bundle = options.bundle
  let source = '(inline)'
  if (bundle === undefined && typeof options.inputFile === 'string') {
    source = basename(options.inputFile)
    try {
      bundle = JSON.parse(readFileSync(options.inputFile, 'utf8'))
    } catch (error) {
      throw new Error('读取备份包失败：' + messageOf(error))
    }
  }
  const planned = parseImportBundle(bundle).map(({ component, content }) => {
    const resolved = resolveComponents({ env, dataDir: options.dataDir }).find((item) => item.name === component.name)
    return { component: resolved, content }
  })
  for (const { component } of planned) {
    if (existsSync(component.path + '.lock')) {
      throw new Error('数据项 ' + component.name + ' 正被另一个写入者占用（' + basename(component.path) + '.lock）；请先停用 DSH 再导入')
    }
  }

  // 导入前快照：即使后续导入或回滚出问题，也保留导入前的现场（包含可能已损坏的原始文本）。
  const preImportDir = join(storageDir, 'pre-import')
  let preImportBackup = join(preImportDir, 'bao-preimport-' + stampOf(now) + '-' + randomBytes(3).toString('hex') + '.json')
  atomicWriteSync(preImportBackup, JSON.stringify(collectBundle(resolveComponents({ env, dataDir: options.dataDir }), now), null, 2))

  const originals = new Map(planned.map(({ component }) => {
    const content = readIfExists(component.path)
    return [component.path, { content, marker: readIfExists(component.path + '.degraded') }]
  }))
  const written = []
  try {
    for (const { component, content } of planned) {
      if (typeof options.beforeWrite === 'function') options.beforeWrite({ name: component.name, path: component.path })
      atomicWriteSync(component.path, content)
      written.push(component)
      try { unlinkSync(component.path + '.degraded') } catch { /* 没有降级标记是正常情况 */ }
    }
  } catch (error) {
    let rollbackError = null
    for (const component of written) {
      const original = originals.get(component.path)
      try {
        if (original.content !== null) atomicWriteSync(component.path, original.content)
        else try { unlinkSync(component.path) } catch { /* ignore */ }
        if (original.marker !== null) atomicWriteSync(component.path + '.degraded', original.marker)
      } catch (rollbackErrorInner) {
        rollbackError = messageOf(rollbackErrorInner)
      }
    }
    throw new Error('导入失败：' + messageOf(error) + (rollbackError === null
      ? '；已回滚本次已写入的数据项'
      : '；回滚时又遇到错误：' + rollbackError + '，导入前快照保留在 ' + preImportBackup))
  }
  const imported = planned.map(({ component }) => component.name)
  appendAudit(storageDir, {
    at: new Date(now).toISOString(),
    action: 'import',
    source,
    components: imported,
    preImportBackup: basename(preImportBackup),
  })
  return { imported, preImportBackup, restartRequired: true }
}

function backupNames(component) {
  const dir = dirname(component.path)
  const prefix = basename(component.path) + '.bak-'
  try {
    return readdirSync(dir).filter((name) => name.startsWith(prefix)).sort().reverse()
  } catch {
    return []
  }
}

export function restoreBackup(options = {}) {
  const env = options.env ?? process.env
  const now = typeof options.now === 'number' ? options.now : Date.now()
  const storageDir = options.dataDir ?? resolveStorageDir(env)
  const components = resolveComponents({ env, dataDir: options.dataDir })
  const component = components.find((item) => item.name === options.component || item.file === options.component)
  if (component === undefined) {
    throw new Error('未知数据项：' + String(options.component) + '（可选：' + DATA_COMPONENTS.map((item) => item.name).join(', ') + '）')
  }
  let backup = typeof options.backup === 'string' ? options.backup.trim() : ''
  if (backup === '--latest' || backup === 'latest' || backup === '') {
    backup = backupNames(component)[0] ?? ''
    if (backup === '') throw new Error('数据项 ' + component.name + ' 没有可恢复的轮转备份')
  }
  const prefix = basename(component.path) + '.bak-'
  if (basename(backup) !== backup || !backup.startsWith(prefix) || backup.includes('..')) {
    throw new Error('备份文件名无效：只能恢复该数据项自己的 .bak-* 轮转备份')
  }
  const backupPath = join(dirname(component.path), backup)
  if (!existsSync(backupPath)) throw new Error('找不到备份文件：' + backup)
  if (existsSync(component.path + '.lock')) {
    throw new Error('数据项 ' + component.name + ' 正被另一个写入者占用；请先停用 DSH 再恢复')
  }
  const text = readFileSync(backupPath, 'utf8')
  try {
    JSON.parse(text)
  } catch (error) {
    throw new Error('备份文件不是合法 JSON，拒绝恢复：' + messageOf(error))
  }
  let preRestoreBackup = null
  if (existsSync(component.path)) {
    preRestoreBackup = component.path + '.pre-restore-' + stampOf(now) + '-' + randomBytes(3).toString('hex')
    writeExclusiveSync(preRestoreBackup, readFileSync(component.path, 'utf8'))
  }
  atomicWriteSync(component.path, text)
  try { unlinkSync(component.path + '.degraded') } catch { /* ignore */ }
  appendAudit(storageDir, {
    at: new Date(now).toISOString(),
    action: 'restore',
    component: component.name,
    restoredFrom: backup,
    preRestoreBackup: preRestoreBackup === null ? null : basename(preRestoreBackup),
  })
  return {
    component: component.name,
    restoredFrom: backup,
    preRestoreBackup,
    restartRequired: true,
  }
}

/**
 * 历史清理只针对隔离的损坏文件 `*.corrupt-*`、手工恢复前的快照 `*.pre-restore-*` 与导入前快照；
 * 永不删除主文件、轮转备份 `.bak-*`、降级标记 `.degraded`、知识库历史 `.history-*` 或导出文件。
 * 默认 dry run，必须显式 apply 才删除。
 */
export function cleanupHistory(options = {}) {
  const env = options.env ?? process.env
  const now = typeof options.now === 'number' ? options.now : Date.now()
  const storageDir = options.dataDir ?? resolveStorageDir(env)
  const keepInput = Number(options.keep ?? 10)
  const keep = Math.max(1, Math.min(1000, Number.isFinite(keepInput) ? Math.floor(keepInput) : 10))
  const apply = options.apply === true
  const components = resolveComponents({ env, dataDir: options.dataDir })
  const candidates = []
  for (const component of components) {
    const dir = dirname(component.path)
    const prefix = basename(component.path)
    let names = []
    try { names = readdirSync(dir) } catch { names = [] }
    for (const tag of ['.corrupt-', '.pre-restore-']) {
      const group = names
        .filter((name) => name.startsWith(prefix + tag))
        .map((name) => infoOf(join(dir, name), name))
        .filter(Boolean)
        .sort((a, b) => b.mtime.localeCompare(a.mtime) || b.name.localeCompare(a.name))
      for (const entry of group.slice(keep)) candidates.push({ ...entry, kind: tag.slice(1, -1) })
    }
  }
  const preImportDir = join(storageDir, 'pre-import')
  let preNames = []
  try { preNames = readdirSync(preImportDir) } catch { preNames = [] }
  const preEntries = preNames
    .filter((name) => name.startsWith('bao-preimport-') && name.endsWith('.json'))
    .map((name) => infoOf(join(preImportDir, name), name))
    .filter(Boolean)
    .sort((a, b) => b.mtime.localeCompare(a.mtime) || b.name.localeCompare(a.name))
  for (const entry of preEntries.slice(keep)) candidates.push({ ...entry, kind: 'pre-import' })

  const deleted = []
  if (apply) {
    for (const entry of candidates) {
      unlinkSync(entry.path)
      deleted.push(entry.path)
    }
    if (deleted.length > 0) {
      appendAudit(storageDir, {
        at: new Date(now).toISOString(),
        action: 'cleanup',
        keep,
        deleted: candidates.map((entry) => basename(entry.path)),
      })
    }
  }
  return {
    dryRun: !apply,
    keep,
    wouldDelete: candidates.map((entry) => entry.path),
    deleted,
    protected: ['主文件', '轮转备份 .bak-*', '降级标记 .degraded', '知识库历史 .history-*', '导出文件'],
  }
}
