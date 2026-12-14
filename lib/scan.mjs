/**
 * 工作区快速扫描：为「同步深化」提供项目类型、测试命令、文档与文件清单。
 * 有界深度/数量，失败即降级，不阻塞交办。
 */
import { existsSync } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'

const SKIP = new Set(['node_modules', '.git', '.hg', '.svn', 'dist', 'build', 'out', 'target', '.venv', 'venv', '__pycache__', '.next', 'coverage'])
const CACHE = new Map()

/** 测试/配置变更时清缓存。 */
export function clearScanCache() {
  CACHE.clear()
}

export async function scanWorkspace(dir) {
  if (typeof dir !== 'string' || dir.trim() === '' || !existsSync(dir)) return emptyScan()
  const key = path.resolve(dir)
  const cached = CACHE.get(key)
  if (cached !== undefined && Date.now() - cached.at < 60_000) return cached.value
  let value
  try {
    value = await scan(key)
  } catch {
    value = emptyScan()
  }
  CACHE.set(key, { at: Date.now(), value })
  return value
}

function emptyScan() {
  return { stack: '', testCommand: '', docs: [], fileCount: 0, paths: [] }
}

async function scan(root) {
  const result = { stack: '', testCommand: '', docs: [], fileCount: 0, paths: [] }
  const names = new Set()
  await walk(root, '', 0, result, names)
  result.fileCount = result.paths.length
  result.stack = await detectStack(root, names)
  result.testCommand = await detectTest(root, names)
  for (const doc of ['AGENTS.md', 'README.md', 'CONTRIBUTING.md', 'docs']) {
    if (names.has(doc)) result.docs.push(doc)
  }
  return result
}

async function walk(root, rel, depth, result, names) {
  if (depth > 2 || result.paths.length >= 800) return
  let entries
  try {
    entries = await readdir(path.join(root, rel), { withFileTypes: true })
  } catch {
    return
  }
  const PREFERRED = ['web', 'api', 'src', 'lib', 'app', 'pages', 'components', 'ops', 'tests']
  const rank = (entry) => (entry.isDirectory() ? (PREFERRED.includes(entry.name) ? 3 : 2) : 1)
  entries.sort((a, b) => rank(b) - rank(a))
  for (const entry of entries) {
    if (SKIP.has(entry.name)) continue
    const childRel = rel === '' ? entry.name : rel + '/' + entry.name
    if (entry.isDirectory()) {
      if (depth < 2) await walk(root, childRel, depth + 1, result, names)
      continue
    }
    result.paths.push(childRel)
    names.add(entry.name)
    if (result.paths.length >= 800) return
  }
}

async function detectStack(root, names) {
  const parts = []
  if (names.has('package.json')) {
    try {
      const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'))
      const deps = Object.keys({ ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) })
      const known = ['electron', 'react', 'vue', 'next', 'express', 'fastify', 'cordis', 'typescript', 'vite']
      const hits = known.filter((dep) => deps.includes(dep))
      parts.push('Node ' + (hits.length > 0 ? hits.join('/') : (pkg.type === 'module' ? 'ESM' : 'CJS')))
    } catch {
      parts.push('Node')
    }
  }
  if (names.has('pyproject.toml') || names.has('requirements.txt')) parts.push('Python')
  if (names.has('go.mod')) parts.push('Go')
  if (names.has('Cargo.toml')) parts.push('Rust')
  if (names.has('pom.xml')) parts.push('Java')
  return parts.join(' + ')
}

async function detectTest(root, names) {
  if (names.has('package.json')) {
    try {
      const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'))
      if (pkg.scripts?.test) return 'npm test'
    } catch {
      /* ignore */
    }
  }
  if (names.has('go.mod')) return 'go test ./...'
  if (names.has('Cargo.toml')) return 'cargo test'
  if (names.has('pyproject.toml')) return 'pytest'
  if (names.has('requirements.txt')) {
    try {
      const text = await readFile(path.join(root, 'requirements.txt'), 'utf8')
      if (/pytest/i.test(text)) return 'pytest'
    } catch {
      /* ignore */
    }
  }
  return ''
}

/** 目录是否可读（给 index 判断是否值得扫）。 */
export async function canScan(dir) {
  try {
    const info = await stat(dir)
    return info.isDirectory()
  } catch {
    return false
  }
}
