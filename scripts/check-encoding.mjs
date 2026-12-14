#!/usr/bin/env node
/**
 * 编码守卫：插件源码里不允许出现「坏编码」痕迹。
 *
 * 背景：本机发生过 UTF-8 源码被 GBK 往返写坏的事故（PowerShell 5.1
 * Get-Content | Set-Content 的默认编码陷阱），测试全绿但文件已不可用。
 *
 * 检查项：
 *   - UTF-8 BOM
 *   - U+FFFD 替换字符（解码时的坏字节）
 *   - 私用区字符 U+E000–U+F8FF（GBK 双字节被误读的典型产物）
 *   - CRLF（跨平台补丁/回放会把 \r 带进来）
 *
 * 用法：node scripts/check-encoding.mjs [目录]   # 默认当前目录
 */

import { execFile } from 'node:child_process'
import { readdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'

const run = promisify(execFile)
const TEXT_EXT = new Set(['.js', '.mjs', '.cjs', '.json', '.md', '.yml', '.yaml', '.svg', '.css', '.html', '.txt'])
const TEXT_NAME = new Set(['.gitignore', '.gitattributes', '.npmignore', '.editorconfig', '.npmrc', 'LICENSE', 'Dockerfile', 'Makefile'])
const BINARY_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.woff', '.woff2', '.ttf', '.otf', '.zip', '.gz', '.tgz', '.tar', '.pdf', '.pyc', '.exe', '.dll', '.so', '.dylib', '.mp4', '.mp3'])
const SKIP_DIRS = new Set(['node_modules', '.git', '_tmp', '.ptc-repl', 'storages'])
const SKIP_NAME = /\.(bak|corrupt|log)(\.|$)|\.bak-/
const PUA = /[\uE000-\uF8FF]/

function isTextFile(name) {
  if (TEXT_NAME.has(name)) return true
  const ext = path.extname(name).toLowerCase()
  if (BINARY_EXT.has(ext)) return false
  return TEXT_EXT.has(ext)
}

/** 优先用 git 清单（含未跟踪、不含忽略项），保证 .gitignore/.gitattributes 这类无扩展名文件也在守卫内。 */
async function collectViaGit(root) {
  try {
    const { stdout } = await run('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: root, maxBuffer: 8 * 1024 * 1024 })
    return stdout.split('\0').filter(Boolean).map((file) => path.resolve(root, file)).filter((file) => isTextFile(path.basename(file)))
  } catch {
    return null
  }
}

async function collect(dir, out) {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      await collect(full, out)
      continue
    }
    if (SKIP_NAME.test(entry.name)) continue
    if (!isTextFile(entry.name)) continue
    out.push(full)
  }
}

/** 返回问题列表 [{ file, line, kind, detail }]。 */
export async function runCheck(root) {
  const files = await collectViaGit(root) ?? []
  if (files.length === 0) await collect(root, files)
  const problems = []
  for (const file of files) {
    let buffer
    try {
      buffer = await readFile(file)
    } catch {
      continue
    }
    if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
      problems.push({ file, line: 1, kind: 'bom', detail: 'UTF-8 BOM' })
    }
    const text = buffer.toString('utf8')
    const lines = text.split('\n')
    lines.forEach((line, index) => {
      const lineNo = index + 1
      if (line.includes('\uFFFD')) {
        problems.push({ file, line: lineNo, kind: 'replacement', detail: excerpt(line) })
      }
      if (PUA.test(line)) {
        problems.push({ file, line: lineNo, kind: 'pua', detail: excerpt(line) })
      }
      if (line.endsWith('\r')) {
        problems.push({ file, line: lineNo, kind: 'crlf', detail: excerpt(line) })
      }
    })
  }
  return { checked: files.length, problems }
}

function excerpt(line) {
  const text = line.slice(0, 160).trim()
  return text === '' ? '(空行)' : text
}

const isMain = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const root = path.resolve(process.argv[2] ?? '.')
  const info = await stat(root).catch(() => null)
  if (info === null || !info.isDirectory()) {
    console.error('不是目录：' + root)
    process.exit(2)
  }
  const { checked, problems } = await runCheck(root)
  if (problems.length === 0) {
    console.log('编码检查通过：' + checked + ' 个文件')
    process.exit(0)
  }
  for (const problem of problems.slice(0, 40)) {
    console.error(problem.file + ':' + problem.line + ' [' + problem.kind + '] ' + problem.detail)
  }
  if (problems.length > 40) console.error('... 其余 ' + (problems.length - 40) + ' 条省略')
  console.error('编码检查失败：' + problems.length + ' 处（共 ' + checked + ' 个文件）')
  process.exit(1)
}
