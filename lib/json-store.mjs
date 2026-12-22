/**
 * 小宝 v0.22 · 统一关键数据存储（零依赖）
 *
 * 所有关键 JSON 存储（本地任务、运行记录、审批账本、知识库、时间线报告）共用这套规则：
 *   - 加载：文件存在但解析失败 / schema 不符时绝不当作空库；
 *     先把损坏文件隔离为 `<file>.corrupt-<timestamp>`，再尝试最近的有效备份；
 *     备份也不可用则进入 `degraded`（内存只读，禁止写入），落地 `<file>.degraded` 标记，
 *     重启/重载后仍保持降级，直到人工恢复或备份可用时自动恢复。
 *   - 写入：临时文件 → fsync → 旧文件备份 → 同目录原子 rename → 尽力目录 fsync；
 *     保留 maxBackups 份轮转备份；任何写失败都向上抛错。
 *   - 并发：写前获取 `<file>.lock` 独占锁（O_EXCL），并核对基线指纹；
 *     检测到其它写入者或文件已被其它进程/窗口改动时拒绝写，绝不最后写入者覆盖。
 */
import {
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
import { createHash, randomBytes } from 'node:crypto'
import { basename, dirname } from 'node:path'

export class StorageDegradedError extends Error {
  constructor(message) {
    super(message)
    this.name = 'StorageDegradedError'
    this.code = 'STORAGE_DEGRADED'
  }
}

export class StorageConflictError extends Error {
  constructor(message) {
    super(message)
    this.name = 'StorageConflictError'
    this.code = 'STORAGE_CONFLICT'
  }
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

function fingerprintOf(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function compactStamp(ms) {
  return new Date(ms).toISOString().replace(/[-:.]/g, '')
}

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

function syncDirectory(dir) {
  // Windows 上目录 fsync 可能不可用/无权限：尽力而为，不影响写入结果。
  let fd
  try {
    fd = openSync(dir, 'r')
    fsyncSync(fd)
  } catch {
    /* best effort */
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd) } catch { /* ignore */ }
    }
  }
}

function writeNewFileSync(path, text) {
  const fd = openSync(path, 'wx')
  try {
    writeFileSync(fd, text, 'utf8')
    fsyncSync(fd)
  } finally {
    try { closeSync(fd) } catch { /* ignore */ }
  }
}

export function createJsonStore(options = {}) {
  const file = typeof options.file === 'string' && options.file.trim() !== '' ? options.file : null
  const parse = typeof options.parse === 'function'
    ? options.parse
    : (raw) => {
        if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('存储格式无效（不是 JSON 对象）')
        return raw
      }
  const initial = typeof options.initial === 'function' ? options.initial : () => ({})
  const maxBackups = Math.max(1, Math.min(20, Number.isFinite(Number(options.maxBackups)) ? Math.floor(Number(options.maxBackups)) : 5))
  const lockStaleMs = Math.max(1000, Number(options.lockStaleMs) || 120000)
  const now = typeof options.now === 'function' ? options.now : () => Date.now()
  // 仅用于故障注入测试（例如模拟 rename 前进程被杀）：在生产路径不传时不产生作用。
  const beforeRename = typeof options.beforeRename === 'function' ? options.beforeRename : null
  const markerFile = file === null ? null : file + '.degraded'
  const lockFile = file === null ? null : file + '.lock'

  let data = initial()
  let loaded = false
  let mode = 'healthy' // healthy | recovered | degraded
  let problem = null
  let corruptFile = null
  let restoredFrom = null
  let lastBackupAt = null
  let lastBackupWarning = null
  let lastWriteError = null
  let baseFingerprint = null

  function backups() {
    if (file === null) return []
    const dir = dirname(file)
    const prefix = basename(file) + '.bak-'
    try {
      return readdirSync(dir)
        .filter((name) => name.startsWith(prefix))
        .sort()
        .reverse()
        .map((name) => dir + '/' + name)
    } catch {
      return []
    }
  }

  function refreshBackupInfo() {
    if (lastBackupAt !== null) return
    const list = backups()
    if (list.length === 0) return
    try {
      lastBackupAt = new Date(statSync(list[0]).mtimeMs).toISOString()
    } catch {
      /* ignore */
    }
  }

  function readMarker() {
    if (markerFile === null || !existsSync(markerFile)) return null
    try {
      const parsed = JSON.parse(readFileSync(markerFile, 'utf8'))
      return parsed !== null && typeof parsed === 'object' ? parsed : { reason: '存储降级标记' }
    } catch {
      return { reason: '存储降级标记（内容损坏）' }
    }
  }

  function writeMarker(info) {
    if (markerFile === null) return true
    try {
      mkdirSync(dirname(markerFile), { recursive: true })
      writeNewFileSync(markerFile, JSON.stringify({ version: 1, at: new Date(now()).toISOString(), ...info }, null, 2))
      return true
    } catch {
      return false
    }
  }

  function removeMarker() {
    if (markerFile === null) return
    try { unlinkSync(markerFile) } catch { /* ignore */ }
  }

  function writeAtomicRaw(target, text) {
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
      syncDirectory(dirname(target))
    } catch (error) {
      if (fd !== undefined) {
        try { closeSync(fd) } catch { /* ignore */ }
      }
      try { unlinkSync(tmp) } catch { /* ignore */ }
      throw error
    }
  }

  function rotateBackups() {
    const list = backups()
    for (const stale of list.slice(maxBackups)) {
      try { unlinkSync(stale) } catch { /* ignore */ }
    }
  }

  function makeBackup(text) {
    const stamp = compactStamp(now())
    let target = file + '.bak-' + stamp + '-' + randomBytes(3).toString('hex')
    try {
      mkdirSync(dirname(file), { recursive: true })
      writeNewFileSync(target, text)
    } catch (error) {
      try { unlinkSync(target) } catch { /* ignore */ }
      throw error
    }
    lastBackupAt = new Date(now()).toISOString()
    lastBackupWarning = null
    rotateBackups()
    return target
  }

  function setDegraded(message, extra = {}) {
    mode = 'degraded'
    problem = message
    if (extra.corruptFile !== undefined) corruptFile = extra.corruptFile
    if (extra.restoredFrom !== undefined) restoredFrom = extra.restoredFrom
    const markerOk = writeMarker({ file: basename(file ?? ''), reason: message, corruptFile: corruptFile === null ? null : basename(corruptFile), restoredFrom: restoredFrom === null ? null : basename(restoredFrom) })
    // 标记写不进去也不能把隔离后的主文件留成“空库”：把损坏文件放回原位，下次加载会再次触发降级。
    if (!markerOk && corruptFile !== null && !existsSync(file)) {
      try { renameSync(corruptFile, file) } catch { /* ignore */ }
    }
  }

  function tryRestoreBackup() {
    for (const candidate of backups()) {
      try {
        const candidateText = readFileSync(candidate, 'utf8')
        const candidateData = parse(JSON.parse(candidateText))
        try {
          writeAtomicRaw(file, JSON.stringify(candidateData, null, 2))
        } catch (error) {
          // 读到了有效备份但无法写回：内存用备份数据只读运行，仍处降级保护。
          data = candidateData
          restoredFrom = candidate
          setDegraded(problem + '；已读到备份 ' + basename(candidate) + ' 但写回失败：' + messageOf(error), { restoredFrom: candidate })
          return false
        }
        data = candidateData
        restoredFrom = candidate
        mode = 'recovered'
        baseFingerprint = fingerprintOf(readFileSync(file, 'utf8'))
        removeMarker()
        refreshBackupInfo()
        return true
      } catch {
        continue
      }
    }
    return false
  }

  function recoverFromCorruption(error) {
    const reason = messageOf(error)
    let isolated = null
    try {
      let target = file + '.corrupt-' + compactStamp(now())
      if (existsSync(target)) target += '-' + randomBytes(3).toString('hex')
      renameSync(file, target)
      isolated = target
      corruptFile = target
    } catch (isoError) {
      setDegraded('存储损坏（' + reason + '），且隔离损坏文件失败：' + messageOf(isoError) + '；已进入降级保护（禁止写入）')
      data = initial()
      return data
    }

    problem = '检测到存储损坏（' + reason + '），损坏文件已隔离为 ' + basename(isolated)
    if (tryRestoreBackup()) {
      problem += '；已从备份恢复：' + basename(restoredFrom)
      return data
    }
    if (mode !== 'degraded') {
      // 没有任何可用备份：进入降级，阻止任何写入覆盖现场。
      data = initial()
      setDegraded(problem + '；没有可用备份，已进入降级保护（禁止写入）')
    }
    return data
  }

  function loadFromDiskFresh() {
    if (file === null) {
      data = initial()
      loaded = true
      mode = 'healthy'
      return data
    }
    // 同一实例一旦降级，在显式恢复前任何刷新都不能把它当成空库重新放开写入。
    if (mode === 'degraded' && loaded) return data

    loaded = true
    const marker = readMarker()
    if (marker !== null) {
      // 重启后仍处于上次的降级状态：主文件若已被人为恢复成有效文件则解除；否则继续降级/尝试备份。
      if (existsSync(file)) {
        try {
          const parsed = parse(JSON.parse(readFileSync(file, 'utf8')))
          data = parsed
          mode = 'healthy'
          problem = null
          baseFingerprint = fingerprintOf(readFileSync(file, 'utf8'))
          removeMarker()
          refreshBackupInfo()
          return data
        } catch (error) {
          // 主文件仍损坏：再走一次隔离+备份恢复。
          return recoverFromCorruption(error)
        }
      }
      problem = '存储处于降级保护（上次损坏未恢复）：' + String(marker.reason ?? '')
      corruptFile = typeof marker.corruptFile === 'string' && marker.corruptFile !== '' ? dirname(file) + '/' + marker.corruptFile : null
      data = initial()
      mode = 'degraded'
      if (!tryRestoreBackup()) {
        // 保持降级（tryRestoreBackup 在无备份时不会改状态）
        mode = 'degraded'
        return data
      }
      return data
    }

    if (!existsSync(file)) {
      data = initial()
      mode = 'healthy'
      problem = null
      corruptFile = null
      restoredFrom = null
      baseFingerprint = null
      refreshBackupInfo()
      return data
    }
    let text
    try {
      text = readFileSync(file, 'utf8')
      const parsed = parse(JSON.parse(text))
      data = parsed
      mode = 'healthy'
      problem = null
      corruptFile = null
      restoredFrom = null
      baseFingerprint = fingerprintOf(text)
      refreshBackupInfo()
      return data
    } catch (error) {
      return recoverFromCorruption(error)
    }
  }

  function loadSync({ fresh = false } = {}) {
    if (loaded && !fresh) return data
    return loadFromDiskFresh()
  }

  function acquireLock() {
    mkdirSync(dirname(file), { recursive: true })
    const token = process.pid + '-' + randomBytes(6).toString('hex')
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let fd
      try {
        fd = openSync(lockFile, 'wx')
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error
        let info = null
        try { info = JSON.parse(readFileSync(lockFile, 'utf8')) } catch { /* ignore */ }
        let age = info !== null && Number.isFinite(Number(info.at)) ? now() - Number(info.at) : null
        const alive = info !== null && processAlive(Number(info.pid))
        if (age === null) {
          // 锁文件刚创建还没写完（或内容损坏）：不能用“读不懂”当作过期证据，
          // 只有文件修改时间本身超过 stale 阈值才允许接管，否则明确报冲突。
          try {
            age = now() - statSync(lockFile).mtimeMs
          } catch {
            // 锁文件刚好被释放：重试一次获取。
            continue
          }
        }
        if ((info !== null && !alive) || age > lockStaleMs) {
          try { unlinkSync(lockFile) } catch { /* ignore */ }
          continue
        }
        throw new StorageConflictError('存储正被另一个写入者占用（' + basename(lockFile) + '）；拒绝同时写入，请稍后重试')
      }
      try {
        writeFileSync(fd, JSON.stringify({ pid: process.pid, at: now(), token }), 'utf8')
        fsyncSync(fd)
      } finally {
        try { closeSync(fd) } catch { /* ignore */ }
      }
      return token
    }
    throw new StorageConflictError('无法获取存储写锁（' + basename(lockFile) + '）')
  }

  function releaseLock(token) {
    try {
      const info = JSON.parse(readFileSync(lockFile, 'utf8'))
      if (info?.token === token) unlinkSync(lockFile)
    } catch {
      /* ignore */
    }
  }

  function writeUnderLock(next) {
    if (mode === 'degraded') throw new StorageDegradedError(problem ?? '存储处于降级保护，拒绝写入')
    const text = JSON.stringify(next, null, 2)
    // 写入前校验要落盘的数据，避免把坏数据写成新文件。
    parse(JSON.parse(text))

    let currentText = null
    try {
      currentText = readFileSync(file, 'utf8')
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
    const currentFp = currentText === null ? null : fingerprintOf(currentText)
    if (currentFp !== baseFingerprint) {
      throw new StorageConflictError('存储文件已被另一个进程或窗口修改，拒绝覆盖；请重新加载后再写')
    }

    mkdirSync(dirname(file), { recursive: true })
    const tmp = file + '.tmp-' + process.pid + '-' + randomBytes(4).toString('hex')
    let fd
    try {
      fd = openSync(tmp, 'wx')
      writeFileSync(fd, text, 'utf8')
      fsyncSync(fd)
      closeSync(fd)
      fd = undefined

      if (currentText !== null) {
        // 先备份旧的有效文件；备份失败则整个写入中止（rename 尚未发生）。
        makeBackup(currentText)
      }
      if (beforeRename !== null) beforeRename({ target: file, tmp })
      renameSync(tmp, file)
      syncDirectory(dirname(file))
      if (currentText === null) {
        // 首次写入也留一份备份，健康检查能显示最近成功备份时间。
        try { makeBackup(text) } catch (error) { lastBackupWarning = messageOf(error) }
      }
      data = next
      baseFingerprint = fingerprintOf(text)
      lastWriteError = null
      if (mode !== 'recovered') mode = 'healthy'
    } catch (error) {
      lastWriteError = '保存失败：' + messageOf(error)
      if (fd !== undefined) {
        try { closeSync(fd) } catch { /* ignore */ }
      }
      try { unlinkSync(tmp) } catch { /* ignore */ }
      throw error
    }
  }

  function writeSync(next) {
    if (file === null) {
      data = next
      return
    }
    if (mode === 'degraded') throw new StorageDegradedError(problem ?? '存储处于降级保护，拒绝写入')
    const token = acquireLock()
    try {
      writeUnderLock(next)
    } finally {
      releaseLock(token)
    }
  }

  function mutateSync(mutator) {
    if (file === null) {
      const next = parse(JSON.parse(JSON.stringify(data)))
      const result = mutator(next)
      data = next
      return result
    }
    if (mode === 'degraded' && loaded) throw new StorageDegradedError(problem ?? '存储处于降级保护，拒绝写入')
    const token = acquireLock()
    try {
      // 锁内重新加载，读-改-写在同一临界区，避免两个实例互相覆盖。
      loadFromDiskFresh()
      if (mode === 'degraded') throw new StorageDegradedError(problem ?? '存储处于降级保护，拒绝写入')
      // 深拷贝后再改：写入失败（磁盘错误/冲突/备份失败）时内存里的旧数据也保持原样。
      const latestText = JSON.stringify(data)
      const draft = parse(JSON.parse(latestText))
      const result = mutator(draft)
      writeUnderLock(draft)
      return result
    } finally {
      releaseLock(token)
    }
  }

  function status() {
    refreshBackupInfo()
    return {
      file,
      status: mode,
      degraded: mode === 'degraded',
      recovered: mode === 'recovered',
      error: problem,
      corruptFile,
      restoredFrom,
      lastBackupAt,
      lastBackupWarning,
      lastWriteError,
      backupCount: backups().length,
      lockFile,
      markerFile,
    }
  }

  return {
    file,
    loadSync,
    writeSync,
    mutateSync,
    status,
    backups,
  }
}
