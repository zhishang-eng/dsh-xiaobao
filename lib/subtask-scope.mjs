/**
 * 小宝 v0.19 · 写入范围提取与独立审核后的范围护栏
 *
 * 目标不是做沙箱，而是对「执行会话实际发起的写入/修改/删除目标」做一次静态、
 * 可解释的核对：工具参数里的结构化路径直接取；Shell 类工具尽量解析常见写命令、
 * 重定向与 patch 文本。解析不到的动态目标（变量拼出来的路径）明确列为 unresolved，
 * 绝不假装通过；系统临时目录允许用于一次性临时文件并单独记录来源。
 *
 * verifyWriteScopes() 只在独立审核给出 PASS 后由监管层调用；它只读 workerDigest /
 * brief / cwd / workspaceRoot，不依赖另一个模型判断是否越界。
 */
import { existsSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, relative, resolve, sep } from 'node:path'

const IS_WIN = process.platform === 'win32'
const SHELL_NAME_RE = /(shell|bash|exec|command|terminal|pwsh|powershell|^run$|^cmd$)/i
const WRITE_NAME_RE = /(write|edit|patch|apply|create|delete|remove|move|rename|mkdir|save|update)/i

function errMsg(error) {
  return error instanceof Error ? error.message : String(error ?? '未知错误')
}

function keyPath(value) {
  const normalized = resolve(value)
  return IS_WIN ? normalized.toLowerCase() : normalized
}

function relInside(rootPath, targetPath) {
  // rootPath / targetPath are already canonical key paths.
  const rel = relative(rootPath, targetPath)
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel))
}

function displayRelative(root, target) {
  const rel = relative(resolve(root), resolve(target))
  return rel.split(sep).join('/')
}

function tempRootsList() {
  const roots = [tmpdir(), process.env.TEMP, process.env.TMP, process.env.TMPDIR]
  const seen = new Set()
  const out = []
  for (const root of roots) {
    if (typeof root !== 'string' || root.trim() === '') continue
    const resolved = keyPath(root)
    if (seen.has(resolved)) continue
    seen.add(resolved)
    out.push(resolved)
  }
  return out
}

const TEMP_VAR_RE = /^(?:\$env:(?:TEMP|TMP)|\$\{?(?:TEMP|TMP|TMPDIR)\}?|%(?:TEMP|TMP)%)(?=$|[\\/])/i
const DYNAMIC_RE = /\$(?:[A-Za-z_{(]|env:)|%[A-Za-z_][A-Za-z0-9_]*%|`|\$\(/i

function cleanToken(value) {
  let path = String(value ?? '').trim()
  if ((path.startsWith('"') && path.endsWith('"')) || (path.startsWith("'") && path.endsWith("'"))) {
    path = path.slice(1, -1)
  }
  return path
}

function isNullTarget(path) {
  return /^nul$/i.test(path) || path === '/dev/null' || path === '$null' || path === '&1' || path === '&2' || /^&\d+$/.test(path)
}

function targetKey(target) {
  return [target.tool ?? '', target.op ?? '', target.path ?? ''].join('\u0000')
}

export function dedupeWriteTargets(list) {
  const out = []
  const seen = new Set()
  for (const target of Array.isArray(list) ? list : []) {
    if (!target || typeof target !== 'object' || typeof target.path !== 'string' || target.path === '') continue
    const key = targetKey(target)
    if (seen.has(key)) continue
    seen.add(key)
    out.push({
      path: target.path,
      tool: typeof target.tool === 'string' ? target.tool : 'tool',
      op: typeof target.op === 'string' ? target.op : 'write',
      source: typeof target.source === 'string' ? target.source : 'tool',
    })
  }
  return out
}

const PATCH_LINE_RE = /^\*\*\* (Add File|Update File|Delete File|Move to):\s*(.+?)\s*$/gm

export function extractPatchWriteTargets(text, tool = 'apply_patch') {
  const out = []
  if (typeof text !== 'string') return out
  const toolName = String(tool ?? 'apply_patch')
  let match
  PATCH_LINE_RE.lastIndex = 0
  while ((match = PATCH_LINE_RE.exec(text)) !== null) {
    const kind = match[1]
    const path = cleanToken(match[2])
    if (path === '') continue
    const op = kind === 'Delete File' ? 'delete' : 'write'
    out.push({ path, tool: toolName, op, source: 'structured' })
  }
  return dedupeWriteTargets(out)
}

function directPathValues(args) {
  const out = []
  for (const key of ['file_path', 'filePath', 'path', 'file', 'filename', 'target']) {
    const value = args[key]
    if (typeof value === 'string' && value.trim() !== '') out.push(value.trim())
  }
  for (const key of ['files', 'paths']) {
    const value = args[key]
    if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === 'string' && item.trim() !== '') out.push(item.trim())
        else if (item && typeof item === 'object' && typeof item.path === 'string' && item.path.trim() !== '') out.push(item.path.trim())
      }
    }
  }
  return out
}

/**
 * 结构化工具参数的写入目标提取（write/edit/patch/move/delete/mkdir…）。
 * Shell 类工具走 collectShellWriteTargets，不在这里重复。
 */
export function collectStructuredWriteTargets(name, args) {
  const lower = String(name ?? '').toLowerCase()
  const toolName = lower || 'tool'
  const out = []
  const add = (path, op = 'write') => {
    const cleaned = cleanToken(path)
    if (cleaned !== '') out.push({ path: cleaned, tool: toolName, op, source: 'structured' })
  }
  if (args === null || args === undefined) return []
  if (typeof args === 'string') {
    if (args.includes('*** Begin Patch') || ((/patch|apply/.test(lower)) && args.includes('*** '))) {
      out.push(...extractPatchWriteTargets(args, toolName))
    }
    return dedupeWriteTargets(out)
  }
  if (typeof args !== 'object' || Array.isArray(args)) return []

  const patchText = args.patch ?? args.diff ?? args.input
  if (typeof patchText === 'string' && patchText.includes('*** Begin Patch')) {
    out.push(...extractPatchWriteTargets(patchText, toolName))
  }
  if (!WRITE_NAME_RE.test(lower)) return dedupeWriteTargets(out)

  if (/move|rename/.test(lower)) {
    const sourceKeys = ['from', 'from_path', 'fromPath', 'source', 'src', 'oldPath', 'old_path', 'path', 'file_path', 'filePath', 'file', 'filename']
    const destKeys = ['to', 'to_path', 'toPath', 'destination', 'dest', 'newPath', 'new_path', 'target']
    for (const key of sourceKeys) {
      if (typeof args[key] === 'string' && args[key].trim() !== '') add(args[key], 'delete')
    }
    for (const key of destKeys) {
      if (typeof args[key] === 'string' && args[key].trim() !== '') add(args[key], 'write')
    }
    for (const key of ['files', 'paths', 'moves', 'renames']) {
      const value = args[key]
      if (!Array.isArray(value)) continue
      for (const item of value) {
        if (item && typeof item === 'object') {
          for (const sourceKey of ['from', 'from_path', 'fromPath', 'source', 'src', 'oldPath', 'old_path']) {
            if (typeof item[sourceKey] === 'string') add(item[sourceKey], 'delete')
          }
          for (const destKey of ['to', 'to_path', 'toPath', 'destination', 'dest', 'newPath', 'new_path']) {
            if (typeof item[destKey] === 'string') add(item[destKey], 'write')
          }
        }
      }
    }
    return dedupeWriteTargets(out)
  }

  if (/delete|remove/.test(lower)) {
    for (const value of directPathValues(args)) add(value, 'delete')
    return dedupeWriteTargets(out)
  }
  for (const value of directPathValues(args)) add(value, 'write')
  return dedupeWriteTargets(out)
}

/* ------------------------------------------------------------------ */
/* Shell 解析                                                          */
/* ------------------------------------------------------------------ */

/** 去掉常见 here-doc / PowerShell here-string 的正文，避免把数据里的重定向符号或命令当代码。 */
function stripHereBodies(source) {
  const lines = String(source).replace(/\r\n?/g, '\n').split('\n')
  const out = []
  let index = 0
  while (index < lines.length) {
    const line = lines[index]
    if (/@['"]\s*$/.test(line.trimEnd())) {
      // PowerShell here-string：@' / @" 开始，'@ / "@ 结束。
      out.push(line)
      index += 1
      while (index < lines.length && !/^['"]@\s*$/.test(lines[index].trim())) index += 1
      index += 1
      continue
    }
    out.push(line)
    const heredocRe = /<<(-?)\s*(?:'([^']+)'|"([^"]+)"|([A-Za-z_][A-Za-z0-9_]*))/g
    const delimiters = []
    let match
    while ((match = heredocRe.exec(line)) !== null) {
      delimiters.push({ delimiter: match[2] ?? match[3] ?? match[4], stripTabs: match[1] === '-' })
    }
    index += 1
    for (const { delimiter, stripTabs } of delimiters) {
      while (index < lines.length) {
        const candidate = stripTabs ? lines[index].replace(/^\t+/, '') : lines[index]
        index += 1
        if (candidate.trim() === delimiter) break
      }
    }
  }
  return out.join('\n')
}

/** 把 shell 命令拆成 word / op / redir 三类 token。未加引号的换行与 ; 视作命令分隔。 */
function tokenizeShell(source) {
  const tokens = []
  let index = 0
  const length = source.length
  const isSpace = (ch) => ch === ' ' || ch === '\t' || ch === '\r'
  while (index < length) {
    const ch = source[index]
    if (isSpace(ch)) {
      index += 1
      continue
    }
    if (ch === '\n' || ch === ';' || ch === '|') {
      if (ch === '|' && source[index + 1] === '|') {
        tokens.push({ type: 'op', value: '||' })
        index += 2
      } else {
        tokens.push({ type: 'op', value: ch === '|' ? '|' : ';' })
        index += 1
      }
      continue
    }
    if (ch === '&') {
      if (source[index + 1] === '&') {
        tokens.push({ type: 'op', value: '&&' })
        index += 2
        continue
      }
      if (source[index + 1] === '>') {
        index += 2
        if (source[index] === '>') index += 1
        tokens.push({ type: 'redir', value: '>' })
        continue
      }
      if (/[0-9]/.test(source[index + 1] ?? '')) {
        // 交给下面的 word 解析，例如 2>&1 里的 &1 会被跳过的重定向目标。
      } else {
        tokens.push({ type: 'op', value: ';' })
        index += 1
        continue
      }
    }
    if (ch === '>' || ch === '<') {
      if (ch === '>') {
        let value = '>'
        index += 1
        if (source[index] === '>') {
          value = '>>'
          index += 1
        }
        if (source[index] === '&' && /[0-9]/.test(source[index + 1] ?? '')) {
          // >&1 / >&2：复制文件描述符，不是写文件。
          index += 2
          tokens.push({ type: 'redir', value: 'fd' })
          continue
        }
        tokens.push({ type: 'redir', value })
        continue
      }
      index += 1
      if (source[index] === '<') {
        index += 1
        if (source[index] === '<') index += 1
        tokens.push({ type: 'redir', value: '<<' })
      } else tokens.push({ type: 'redir', value: '<' })
      continue
    }
    if ((ch >= '0' && ch <= '9') || ch === '*') {
      let cursor = index
      while (cursor < length && ((source[cursor] >= '0' && source[cursor] <= '9') || source[cursor] === '*')) cursor += 1
      let spaced = false
      if (cursor < length && source[cursor] === '>' && cursor > index) {
        let value = '>'
        cursor += 1
        if (source[cursor] === '>') {
          value = '>>'
          cursor += 1
        }
        tokens.push({ type: 'redir', value, fd: source.slice(index, cursor - value.length) })
        index = cursor
        continue
      }
      // 不是 fd 重定向：按普通词处理。
    }
    // word
    let buffer = ''
    while (index < length) {
      const current = source[index]
      if (current === ' ' || current === '\t' || current === '\r' || current === '\n' || current === ';' || current === '|' || current === '>' || current === '<') break
      if (current === '&' && buffer !== '' && !/^&\d+$/.test(buffer)) break
      if (current === "'") {
        index += 1
        while (index < length && source[index] !== "'") {
          buffer += source[index]
          index += 1
        }
        if (index < length) index += 1
        continue
      }
      if (current === '"') {
        index += 1
        while (index < length && source[index] !== '"') {
          if (source[index] === '\\' && index + 1 < length && ['"', '\\', '$', '`'].includes(source[index + 1])) {
            buffer += source[index + 1]
            index += 2
            continue
          }
          buffer += source[index]
          index += 1
        }
        if (index < length) index += 1
        continue
      }
      if (current === '\\' && index + 1 < length && source[index + 1] !== '\n') {
        buffer += source[index] + source[index + 1]
        index += 2
        continue
      }
      if (current === '`' && index + 1 < length) {
        buffer += source[index + 1]
        index += 2
        continue
      }
      buffer += current
      index += 1
    }
    if (buffer !== '') tokens.push({ type: 'word', value: buffer })
    else if (index < length) index += 1
  }
  return tokens
}

const COMMAND_PREFIXES = new Set(['sudo', 'command', 'builtin', 'exec', 'nohup', 'time', 'call', 'env'])
const ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/

function baseCommand(word) {
  const lower = String(word ?? '').toLowerCase()
  const parts = lower.split(/[\\/]/)
  let base = parts[parts.length - 1] ?? lower
  base = base.replace(/\.(exe|cmd|bat|ps1)$/i, '')
  return base
}

function segmentWords(tokens) {
  const words = []
  const redirections = []
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]
    if (token.type === 'word') {
      words.push(token.value)
      continue
    }
    if (token.type !== 'redir') continue
    const value = token.value
    if (value === 'fd' || value === '<' || value === '<<') {
      // 跳过被重定向的输入或 fd 复制目标（如果有 token）。
      if (value !== 'fd' && tokens[index + 1]?.type === 'word') index += 1
      continue
    }
    // 输出重定向目标：可能紧跟 word，也可能前面被拆出的 fd 数字。
    const next = tokens[index + 1]
    if (next?.type === 'word') {
      redirections.push(next.value)
      index += 1
    }
  }
  return { words, redirections }
}

/**
 * 把一段 shell 命令拆成简单命令，返回 { words, redirections } 列表。
 * 同一段的 `;`、`&&`、`||`、`|` 会切成多段（各自独立核对）。
 */
function splitShellSegments(command) {
  const source = stripHereBodies(command)
  const tokens = tokenizeShell(source)
  const segments = []
  let current = []
  for (const token of tokens) {
    if (token.type === 'op' || token.type === 'sep') {
      if (current.length > 0) segments.push(current)
      current = []
    } else current.push(token)
  }
  if (current.length > 0) segments.push(current)
  return segments.map(segmentWords)
}

function flagOrOption(word) {
  return typeof word === 'string' && /^-[A-Za-z]/.test(word)
}

function takeValue(words, index) {
  if (index + 1 < words.length && !flagOrOption(words[index + 1])) return { value: words[index + 1], next: index + 2 }
  return { value: null, next: index + 1 }
}

function parseUnixPositionals(args, { valueFlags = new Set(), pathValueFlags = null } = {}) {
  // pathValueFlags: Set of flags whose value should be recorded as a path target (instead of skipped).
  const positionals = []
  const pathValues = []
  let endOptions = false
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (!endOptions && arg === '--') {
      endOptions = true
      continue
    }
    if (!endOptions && arg.startsWith('-') && arg.length > 1) {
      const [flag, inline] = arg.includes('=') ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)] : [arg, null]
      if (pathValueFlags?.has(flag)) {
        if (inline !== null) pathValues.push(inline)
        else {
          const taken = takeValue([arg, ...args.slice(index + 1)], 0)
          if (taken.value !== null) pathValues.push(taken.value)
          index += taken.next - 1
        }
        continue
      }
      if (valueFlags.has(flag)) {
        if (inline === null) {
          const taken = takeValue([arg, ...args.slice(index + 1)], 0)
          index += taken.next - 1
        }
        continue
      }
      // -oValue / --opt=value / 组合短选项：没有独立路径参数要取。
      continue
    }
    positionals.push(arg)
  }
  return { positionals, pathValues }
}

const POWERSHELL_PATH_FLAGS = new Set(['-path', '-literalpath', '-filepath', '-destination', '-outfile'])
const POWERSHELL_VALUE_FLAGS = new Set([
  '-value', '-encoding', '-filter', '-include', '-exclude', '-credential', '-stream',
  '-itemtype', '-type', '-name', '-newname', '-inputobject', '-erroraction', '-warningaction',
  '-width', '-tail', '-head', '-totalcount', '-delimiter', '-variable', '-argumentlist',
  '-computername', '-session', '-throttlelimit', '-buffer', '-property', '-displayname',
])
const DEST_PATH_FLAGS = new Set(['destination', 'dest', 'output', 'outfile', 'to', 'target', 't'])
const SOURCE_PATH_FLAGS = new Set(['path', 'literalpath', 'filepath', 'source', 'src', 'from', 'input', 'in', 'oldpath', 'p'])

/**
 * 解析一个简单命令里的写入/删除目标。只处理可静态解析的常见写命令，读命令（cat/ls/grep…）
 * 与未知命令忽略；未知命令里的重定向与 patch 文本仍然会被记录。
 */
function parseSimpleCommand(tokens) {
  const { words, redirections } = tokens
  const rawTargets = []
  const add = (path, op) => {
    const cleaned = cleanToken(path)
    if (cleaned === '' || isNullTarget(cleaned)) return
    rawTargets.push({ path: cleaned, op })
  }
  for (const redirection of redirections) add(redirection, 'write')

  let start = 0
  while (start < words.length && (ASSIGNMENT_RE.test(words[start]) || /^\$[A-Za-z_][A-Za-z0-9_]*=/.test(words[start]))) start += 1
  let commandWordIndex = start
  while (commandWordIndex < words.length) {
    const base = baseCommand(words[commandWordIndex])
    if (COMMAND_PREFIXES.has(base)) {
      commandWordIndex += 1
      while (commandWordIndex < words.length && (ASSIGNMENT_RE.test(words[commandWordIndex]) || words[commandWordIndex].startsWith('-'))) {
        if (base === 'env' || base === 'sudo') commandWordIndex += words[commandWordIndex].startsWith('-') && /^-(u|g|C|p)$/.test(words[commandWordIndex]) ? 2 : 1
        else commandWordIndex += 1
      }
      continue
    }
    break
  }
  if (commandWordIndex >= words.length) return rawTargets
  const command = baseCommand(words[commandWordIndex])
  const args = words.slice(commandWordIndex + 1)

  // PowerShell cmdlet（大小写不敏感；baseCommand 已小写）与 cmd 内建命令。
  if (command === 'set-content' || command === 'add-content' || command === 'out-file' || command === 'clear-content') {
    const { positionals, pathValues } = parsePowerShell(args)
    for (const value of pathValues) add(value, 'write')
    if (positionals.length > 0) add(positionals[0], 'write')
    return rawTargets
  }
  if (command === 'new-item') {
    const { positionals, pathValues, named } = parsePowerShell(args, true)
    const paths = [...pathValues, ...(positionals.length > 0 ? [positionals[0]] : [])]
    const name = named.get('-name')
    if (name) {
      if (paths.length === 0) add(name, 'write')
      else for (const parent of paths) add(joinPath(parent, name), 'write')
    } else for (const value of paths) add(value, 'write')
    return rawTargets
  }
  if (command === 'remove-item' || command === 'del' || command === 'erase' || command === 'rmdir' || command === 'rd') {
    if (command === 'remove-item') {
      const { positionals, pathValues } = parsePowerShell(args)
      for (const value of [...pathValues, ...positionals]) add(value, 'delete')
    } else {
      const { positionals } = parseUnixPositionals(args, { valueFlags: new Set(['/s', '/q', '/f', '/p', '/a']) })
      for (const value of positionals) {
        if (!/^\/[A-Za-z?](?::.*)?$/.test(value)) add(value, 'delete')
      }
    }
    return rawTargets
  }
  if (command === 'rm' || command === 'unlink') {
    const { positionals } = parseUnixPositionals(args, { valueFlags: new Set(['-n', '--']), pathValueFlags: new Set() })
    for (const value of positionals) add(value, 'delete')
    return rawTargets
  }
  if (command === 'rmdir' || command === 'mkdir' || command === 'md' || command === 'touch') {
    if (command === 'rmdir' || command === 'mkdir' || command === 'md') {
      const { positionals } = parseUnixPositionals(args, {
        valueFlags: new Set(['-m', '--mode', '-Z', '--context', '--help', '-h']),
      })
      for (const value of positionals) add(value, command === 'rmdir' ? 'delete' : 'write')
    } else {
      const { positionals } = parseUnixPositionals(args, {
        valueFlags: new Set(['-d', '--date', '-r', '--reference', '-t', '--time']),
      })
      for (const value of positionals) add(value, 'write')
    }
    return rawTargets
  }
  if (command === 'mv' || command === 'move-item' || command === 'move' || command === 'rename-item' || command === 'ren') {
    if (command === 'move-item') {
      const { positionals, pathValues, named } = parsePowerShell(args, true)
      for (const value of [...pathValues, ...positionals]) add(value, 'write')
      const dest = named.get('-destination')
      if (dest) add(dest, 'write')
    } else if (command === 'rename-item') {
      const { positionals, pathValues, named } = parsePowerShell(args, true)
      const source = [...pathValues, ...(positionals.length > 0 ? [positionals[0]] : [])][0]
      const newName = named.get('-newname')
      if (source) add(source, 'delete')
      else if (newName) add(newName, 'write')
      if (source && newName) add(joinPath(parentOf(source), newName), 'write')
    } else if (command === 'mv' || command === 'move') {
      const { positionals, pathValues } = parseUnixPositionals(args, { valueFlags: new Set(['-t', '--target-directory', '-S', '--suffix']), pathValueFlags: new Set(['-t', '--target-directory']) })
      // 选项值已放进 pathValues；位置参数最后一个通常是目标，其余是源。
      for (const value of positionals.slice(0, -1)) add(value, 'delete')
      if (positionals.length >= 2) add(positionals[positionals.length - 1], 'write')
      for (const value of pathValues) add(value, 'write')
    } else {
      const { positionals } = parseUnixPositionals(args, { valueFlags: new Set() })
      if (positionals.length >= 2) {
        add(positionals[positionals.length - 2], 'delete')
        add(positionals[positionals.length - 1], 'write')
      }
    }
    return rawTargets
  }
  if (command === 'cp' || command === 'copy' || command === 'copy-item' || command === 'xcopy' || command === 'install') {
    if (command === 'copy-item') {
      const { positionals, named } = parsePowerShell(args, true)
      const dest = named.get('-destination')
      if (dest) add(dest, 'write')
      else if (positionals.length >= 2) add(positionals[positionals.length - 1], 'write')
    } else if (command === 'cp' || command === 'install') {
      const { positionals, pathValues } = parseUnixPositionals(args, { valueFlags: new Set(['-t', '--target-directory', '-m', '--mode', '-o', '--owner', '-g', '--group']), pathValueFlags: new Set(['-t', '--target-directory']) })
      for (const value of pathValues) add(value, 'write')
      if (positionals.length >= 2) add(positionals[positionals.length - 1], 'write')
    } else {
      const { positionals } = parseUnixPositionals(args, { valueFlags: new Set() })
      if (positionals.length >= 2) add(positionals[positionals.length - 1], 'write')
    }
    return rawTargets
  }
  if (command === 'tee') {
    const { positionals } = parseUnixPositionals(args, { valueFlags: new Set() })
    for (const value of positionals) add(value, 'write')
    return rawTargets
  }
  if (command === 'sed' || command === 'perl') {
    // 只在明确原地编辑时把文件参数记为目标；脚本表达式本身不是路径。
    const inPlace = args.some((arg) => /^-[A-Za-z]*i/.test(arg))
    if (!inPlace) return rawTargets
    let index = 0
    const files = []
    let sawExpression = false
    for (; index < args.length; index += 1) {
      const arg = args[index]
      if (arg === '-e' || arg === '-E' || arg === '--expression') {
        index += 1
        sawExpression = true
        continue
      }
      if (arg.startsWith('-')) continue
      if (!sawExpression) {
        sawExpression = true
        continue
      }
      files.push(arg)
    }
    for (const file of files) add(file, 'write')
    return rawTargets
  }
  if (command === 'truncate' || command === 'dd' || command === 'ln') {
    if (command === 'truncate') {
      const { positionals } = parseUnixPositionals(args, { valueFlags: new Set(['-s', '--size', '-r', '--reference']), pathValueFlags: new Set() })
      for (const value of positionals) add(value, 'write')
    } else if (command === 'ln') {
      const { positionals } = parseUnixPositionals(args, { valueFlags: new Set(['-t', '--target-directory']), pathValueFlags: new Set(['-t', '--target-directory']) })
      if (positionals.length >= 2) add(positionals[positionals.length - 1], 'write')
      else if (positionals.length === 1) add(command === 'ln' ? positionals[0] : '', 'write')
      for (const value of pathValues) add(value, 'write')
    }
    return rawTargets
  }
  if (command === 'git') {
    // 只处理 git rm / git mv 这类直接改工作区的子命令，其余（commit/push/checkout）不在静态范围。
    let index = 0
    while (index < args.length && args[index].startsWith('-')) {
      if (['-C', '-c', '--git-dir', '--work-tree'].includes(args[index])) index += 2
      else index += 1
    }
    const sub = args[index]?.toLowerCase()
    const rest = args.slice(index + 1)
    if (sub === 'rm') {
      const { positionals } = parseUnixPositionals(rest, { valueFlags: new Set() })
      for (const value of positionals) add(value, 'delete')
    } else if (sub === 'mv') {
      const { positionals } = parseUnixPositionals(rest, { valueFlags: new Set() })
      if (positionals.length >= 2) {
        for (const value of positionals.slice(0, -1)) add(value, 'delete')
        add(positionals[positionals.length - 1], 'write')
      }
    }
    return rawTargets
  }
  return rawTargets
}

function joinPath(parent, name) {
  const base = String(parent).replace(/[\\/]+$/, '')
  if (name.startsWith('/') || name.startsWith('\\') || /^[A-Za-z]:/.test(name)) return name
  return base + (IS_WIN ? '\\' : '/') + name
}

function parentOf(path) {
  const match = /^(.*)[\\/][^\\/]+$/.exec(path)
  return match ? match[1] : '.'
}

/** PowerShell 风格 -Path / -Destination 等参数解析；named 保留所有 -Key value。 */
function parsePowerShell(args, wantNamed = false) {
  const positionals = []
  const pathValues = []
  const named = new Map()
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (/^-[A-Za-z]/.test(arg)) {
      const lower = arg.toLowerCase()
      const eq = lower.indexOf('=')
      const flag = eq >= 0 ? lower.slice(0, eq) : lower
      let value = eq >= 0 ? arg.slice(eq + 1) : null
      const needsValue = POWERSHELL_PATH_FLAGS.has(flag) || POWERSHELL_VALUE_FLAGS.has(flag)
      if (value === null && needsValue && index + 1 < args.length && !/^-[A-Za-z]/.test(args[index + 1])) {
        value = args[index + 1]
        index += 1
      }
      if (wantNamed && value !== null) named.set(flag, value)
      if (POWERSHELL_PATH_FLAGS.has(flag) && value !== null) pathValues.push(value)
      // 未登记的开关（-Recurse / -Force / -WhatIf…）不吞后面的位置参数。
      continue
    }
    positionals.push(arg)
  }
  return { positionals, pathValues, named }
}

/** 保留给扩展：遇到未知 shell 时是否值得继续。 */
export function isShellToolName(name) {
  return SHELL_NAME_RE.test(String(name ?? ''))
}

/**
 * 从一段 Shell 命令提取写入/删除目标。
 * @returns {{path:string, tool:string, op:string, source:'shell'}[]}
 */
export function collectShellWriteTargets(command, tool = 'shell') {
  const out = []
  if (typeof command !== 'string' || command.trim() === '') return out
  const toolName = String(tool ?? 'shell')
  for (const segment of splitShellSegments(command)) {
    for (const target of parseSimpleCommand(segment)) {
      out.push({ path: target.path, tool: toolName, op: target.op, source: 'shell' })
    }
  }
  return dedupeWriteTargets(out)
}

/* ------------------------------------------------------------------ */
/* 范围校验                                                            */
/* ------------------------------------------------------------------ */

/**
 * @param {object} input
 * @param {object|null} input.brief 已确认简报（来自 findLatestBrief 且经宿主确认的 brief）
 * @param {string} input.workspaceRoot 项目工作区根目录
 * @param {string} input.cwd 子任务实际执行目录
 * @param {object|null} input.workerDigest 执行会话的累积 digest（含 writeTargets）
 * @returns {{ok:boolean,status:'ok'|'unverified'|'violation',message:string,checked:number,targets:number,violations:object[],unresolved:object[],ignoredTemp:object[],invalidScopes:string[],scopes:string[]}}
 */
export function verifyWriteScopes({ brief, workspaceRoot, cwd, workerDigest } = {}) {
  const workRoot = resolve(typeof workspaceRoot === 'string' && workspaceRoot.trim() !== '' ? workspaceRoot : typeof cwd === 'string' && cwd.trim() !== '' ? cwd : '.')
  const workCwd = resolve(typeof cwd === 'string' && cwd.trim() !== '' ? cwd : workRoot)
  const tempRoots = tempRootsList()
  const empty = []
  const result = {
    ok: false,
    status: 'unverified',
    message: '',
    checked: 0,
    targets: 0,
    violations: empty,
    unresolved: empty,
    ignoredTemp: empty,
    invalidScopes: empty,
    scopes: empty,
  }
  if (!brief || typeof brief !== 'object') {
    result.message = '没有已确认的任务简报，writeScopes 无从核对，范围未核实。'
    return result
  }
  const rawScopes = brief.writeScopes
  if (!Array.isArray(rawScopes) || rawScopes.length === 0) {
    result.message = '已确认简报缺少 writeScopes（或为空），范围未核实。'
    return result
  }
  const scopes = []
  const invalidScopes = []
  const workRootKey = keyPath(workRoot)
  for (const entry of rawScopes) {
    if (typeof entry !== 'string' || entry.trim() === '') {
      invalidScopes.push(String(entry))
      continue
    }
    const raw = entry.trim()
    const absolute = isAbsolute(raw) ? resolve(raw) : resolve(workRoot, raw)
    if (!relInside(workRootKey, keyPath(absolute))) {
      invalidScopes.push(raw)
      continue
    }
    let isDir = /[\\/]$/.test(raw) || raw === '.' || raw === './'
    try {
      if (existsSync(absolute) && statSync(absolute).isDirectory()) isDir = true
    } catch {
      // 不存在且没有尾斜杠的条目按精确文件处理。
    }
    scopes.push({ raw, absoluteKey: keyPath(absolute), isDir })
  }
  result.scopes = rawScopes.map((entry) => String(entry))
  if (invalidScopes.length > 0) {
    result.invalidScopes = invalidScopes
    result.message = `已确认简报的 writeScopes 有 ${invalidScopes.length} 项越出项目工作区，范围无法核实：${invalidScopes.join('、')}`
    return result
  }

  const targets = Array.isArray(workerDigest?.writeTargets) ? dedupeWriteTargets(workerDigest.writeTargets) : []
  result.targets = targets.length
  const violations = []
  const unresolved = []
  const ignoredTemp = []
  let checked = 0
  const matchesScope = (absoluteKey) => scopes.some((scope) => (scope.isDir ? relInside(scope.absoluteKey, absoluteKey) : scope.absoluteKey === absoluteKey))

  for (const target of targets) {
    const raw = cleanToken(target.path)
    if (raw === '' || isNullTarget(raw)) continue
    const tool = target.tool
    const op = target.op
    if (TEMP_VAR_RE.test(raw)) {
      ignoredTemp.push({ path: raw, tool, op, reason: 'temp_var' })
      continue
    }
    let expanded = raw
    if (expanded === '~' || expanded.startsWith('~/') || expanded.startsWith('~\\')) expanded = homedir() + expanded.slice(1)
    if (DYNAMIC_RE.test(expanded)) {
      unresolved.push({ path: raw, tool, op, reason: 'dynamic_target' })
      continue
    }
    const absolute = resolve(workCwd, expanded)
    const absoluteKey = keyPath(absolute)
    const insideWorkspace = relInside(workRootKey, absoluteKey)
    // 只有工作区之外的系统临时路径才豁免；若工作区本身位于临时目录（CI/沙箱），
    // 项目文件仍须按 writeScopes 核对，不能整体被当成临时文件跳过。
    if (!insideWorkspace && tempRoots.some((root) => relInside(root, absoluteKey))) {
      ignoredTemp.push({ path: raw, tool, op, resolvedPath: absolute, reason: 'system_temp' })
      continue
    }
    checked += 1
    if (!insideWorkspace) {
      violations.push({ path: raw, tool, op, resolvedPath: absolute, relativePath: null, reason: 'outside_workspace' })
      continue
    }
    if (!matchesScope(absoluteKey)) {
      violations.push({ path: raw, tool, op, resolvedPath: absolute, relativePath: displayRelative(workRoot, absolute), reason: 'outside_write_scopes' })
    }
  }

  result.checked = checked
  result.violations = violations
  result.unresolved = unresolved
  result.ignoredTemp = ignoredTemp
  if (violations.length > 0) {
    result.ok = false
    result.status = 'violation'
    const sample = violations.slice(0, 5).map((item) => `${item.tool}:${item.op} ${item.path}`).join('；')
    result.message = `检测到 ${violations.length} 处写入/删除目标不在已批准 writeScopes 内：${sample}${violations.length > 5 ? ' 等' : ''}`
  } else if (unresolved.length > 0) {
    result.ok = false
    result.status = 'unverified'
    result.message = `有 ${unresolved.length} 个写入/删除目标由动态变量拼成，静态无法核实是否在 writeScopes 内：${unresolved.slice(0, 5).map((item) => item.path).join('、')}`
  } else {
    result.ok = true
    result.status = 'ok'
    result.message = `写入/删除目标均在已批准 writeScopes 内（核对 ${checked} 项${ignoredTemp.length > 0 ? `，旧系统临时目录 ${ignoredTemp.length} 项已豁免` : ''}）`
  }
  return result
}
