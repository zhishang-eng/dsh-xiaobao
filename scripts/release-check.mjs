#!/usr/bin/env node
/**
 * 发布门禁：版本 / README / CHANGELOG / 包清单 / tag 一致性 / 干净检出打包 / 安装注册冒烟。
 *
 *   node scripts/release-check.mjs           # 静态门禁（CI 每次 push/PR 可跑）
 *   node scripts/release-check.mjs --tag     # 另要求干净工作区、tag 指向 HEAD
 *   node scripts/release-check.mjs --pack    # 另要求干净工作区，从 HEAD 检出打包到 dist/v<version>/
 *   node scripts/release-check.mjs --tag --pack   # 正式发布：tag 校验 + 打包 + SHA256 + 安装冒烟
 *
 * 退出码：0 通过；1 有失败项。
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const flags = new Set(process.argv.slice(2))
const wantTag = flags.has('--tag')
const wantPack = flags.has('--pack')
const results = []

function record(level, name, detail) {
  results.push({ level, name, detail })
}

function text(file) {
  return readFileSync(path.join(root, file), 'utf8')
}

function git(args, cwd = root) {
  return spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 60_000 })
}

function npm(args, cwd = root) {
  const command = process.platform === 'win32' ? 'npm.cmd' : 'npm'
  return spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    timeout: 120_000,
    shell: process.platform === 'win32',
    env: { ...process.env, NO_COLOR: '1' },
  })
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

let version = ''
let pkg = null

// 1. package.json 与源码 VERSION -----------------------------------------
try {
  pkg = JSON.parse(text('package.json'))
  version = String(pkg.version ?? '')
  const source = text('lib/index.mjs')
  const match = source.match(/const VERSION = '([^']+)'/)
  const sourceVersion = match === null ? null : match[1]
  if (version === '') record('fail', '版本', 'package.json 没有 version')
  else if (sourceVersion !== version) record('fail', '版本', 'package.json=' + version + ' 但 lib/index.mjs VERSION=' + sourceVersion)
  else record('pass', '版本', version + '（package.json 与 lib/index.mjs 一致）')
} catch (error) {
  record('fail', '版本', '读取 package.json/lib/index.mjs 失败：' + (error instanceof Error ? error.message : String(error)))
}

// 2. README 安装入口与版本记录 -------------------------------------------
try {
  const readme = text('README.md')
  const escaped = escapeRegExp(version)
  const hasRecord = new RegExp('^###\\s+v?' + escaped + '(?:\\s|$)', 'm').test(readme)
  record(hasRecord ? 'pass' : 'fail', 'README 版本记录', hasRecord ? '包含 v' + version + ' 的增量记录' : '缺少 "### v' + version + '" 段落')

  const releasePattern = new RegExp('releases/download/v' + escaped + '/dsh-xiaobao-' + escaped + '\\.tgz')
  const hasInstallLink = releasePattern.test(readme)
  record(hasInstallLink ? 'pass' : 'fail', 'README 安装入口', hasInstallLink ? '安装命令/链接指向 v' + version + ' 的 tgz 附件' : 'README 里找不到 releases/download/v' + version + '/dsh-xiaobao-' + version + '.tgz')
} catch (error) {
  record('fail', 'README 检查', '读取 README.md 失败：' + (error instanceof Error ? error.message : String(error)))
}

// 3. CHANGELOG -----------------------------------------------------------
try {
  const changelog = text('CHANGELOG.md')
  const hasEntry = new RegExp('^## \\[' + escapeRegExp(version) + '\\]', 'm').test(changelog)
  record(hasEntry ? 'pass' : 'fail', 'CHANGELOG', hasEntry ? '包含 [' + version + '] 条目' : '缺少 "## [' + version + ']" 条目')
} catch (error) {
  record('fail', 'CHANGELOG', '读取 CHANGELOG.md 失败：' + (error instanceof Error ? error.message : String(error)))
}

// 4. 发布包清单（npm pack --dry-run） -------------------------------------
try {
  const run = npm(['pack', '--dry-run', '--json', '--ignore-scripts'])
  let packed = null
  try {
    const parsed = JSON.parse(String(run.stdout ?? ''))
    packed = Array.isArray(parsed) ? parsed[0] : parsed
  } catch {
    packed = null
  }
  if (run.status !== 0 || packed === null || !Array.isArray(packed.files)) {
    record('fail', '包清单', 'npm pack --dry-run 失败：' + String(run.error?.message ?? run.stderr ?? run.stdout ?? '').trim().split('\n').slice(-3).join(' | '))
  } else {
    const paths = packed.files.map((item) => String(item.path).replace(/\\/g, '/'))
    const required = ['package.json', 'README.md', 'CHANGELOG.md', 'LICENSE', 'icon.svg', 'cordis.patch.yml', 'lib/index.mjs', 'lib/client.js', 'lib/json-store.mjs', 'lib/storage-control.mjs', 'scripts/bao-backup.mjs']
    const missing = required.filter((file) => !paths.includes(file))
    const forbidden = paths.filter((file) => /^(test|tests|docs|\.github|dist)\//.test(file) || /(^|\/)(_tmp|node_modules|\.git)\//.test(file) || /\.(log|tgz|bak|corrupt|recovered|pyc)$/.test(file) || /\.bak-/.test(file) || /(^|\/)(test-|verify\.mjs$)/.test(file))
    const sameVersion = packed.version === version && packed.name === pkg?.name
    const problems = []
    if (missing.length > 0) problems.push('缺少必需文件：' + missing.join('、'))
    if (forbidden.length > 0) problems.push('混入不应发布的文件：' + forbidden.slice(0, 8).join('、') + (forbidden.length > 8 ? ' 等 ' + forbidden.length + ' 个' : ''))
    if (!sameVersion) problems.push('包名/版本与 package.json 不一致：' + packed.name + '@' + packed.version)
    if (problems.length === 0) record('pass', '包清单', paths.length + ' 个文件，必需项齐全，无测试/日志/临时产物')
    else record('fail', '包清单', problems.join('；'))
  }
} catch (error) {
  record('fail', '包清单', '执行 npm pack --dry-run 出错：' + (error instanceof Error ? error.message : String(error)))
}

// 5. 工作区、tag ---------------------------------------------------------
let worktreeClean = false
try {
  const status = git(['status', '--porcelain'])
  if (status.status !== 0) {
    record('fail', '工作区', 'git status 失败：' + String(status.stderr ?? '').trim())
  } else if (String(status.stdout ?? '').trim() !== '') {
    const dirty = String(status.stdout).trim().split(/\r?\n/)
    const detail = dirty.slice(0, 6).join('；') + (dirty.length > 6 ? ' 等 ' + dirty.length + ' 项' : '')
    if (wantTag || wantPack) record('fail', '工作区', '要求干净工作区：' + detail)
    else record('warn', '工作区', '当前有未提交改动（仅正式发布要求干净）：' + detail)
  } else {
    worktreeClean = true
    record('pass', '工作区', '干净')
  }
} catch (error) {
  record('fail', '工作区', (error instanceof Error ? error.message : String(error)))
}

let tagOk = false
if (version !== '') {
  const tag = 'v' + version
  const exists = git(['rev-parse', '-q', '--verify', 'refs/tags/' + tag])
  if (exists.status !== 0) {
    if (wantTag) record('fail', 'tag', '缺少标签 ' + tag + '（先创建指向当前提交的 tag）')
    else record('warn', 'tag', '尚未创建 ' + tag + '；正式发布需带 --tag 并创建该标签')
  } else {
    const tagCommit = String(git(['rev-parse', tag + '^{commit}']).stdout ?? '').trim()
    const head = String(git(['rev-parse', 'HEAD']).stdout ?? '').trim()
    if (tagCommit === '' || head === '' || tagCommit !== head) {
      record('fail', 'tag', tag + ' 指向 ' + (tagCommit || '未知') + '，不是 HEAD ' + (head || '未知'))
    } else {
      tagOk = true
      record('pass', 'tag', tag + ' → ' + head.slice(0, 12))
    }
  }
}

// 6. 干净检出打包 + SHA256 + 解包注册冒烟 ---------------------------------
if (wantPack) {
  if (!worktreeClean || (wantTag && !tagOk)) {
    record('fail', '打包', '跳过：工作区不干净或 tag 未对齐 HEAD')
  } else if (version === '') {
    record('fail', '打包', '跳过：版本未知')
  } else {
    const tempRoot = mkdtempSync(path.join(tmpdir(), 'bao-release-'))
    const worktree = path.join(tempRoot, 'worktree')
    const extract = path.join(tempRoot, 'extract')
    const home = path.join(tempRoot, 'home')
    let added = false
    try {
      const add = git(['worktree', 'add', '--detach', worktree, 'HEAD'])
      if (add.status !== 0) throw new Error('git worktree add 失败：' + String(add.stderr ?? '').trim())
      added = true

      const packRun = npm(['pack', '--json', '--ignore-scripts'], worktree)
      let info = null
      try {
        const parsed = JSON.parse(String(packRun.stdout ?? ''))
        info = Array.isArray(parsed) ? parsed[0] : parsed
      } catch {
        info = null
      }
      if (packRun.status !== 0 || info === null || typeof info.filename !== 'string') {
        throw new Error('npm pack 失败：' + String(packRun.stderr ?? packRun.stdout ?? '').trim().split('\n').slice(-3).join(' | '))
      }
      const tgzInWorktree = path.join(worktree, info.filename)
      if (!existsSync(tgzInWorktree)) throw new Error('找不到打包产物 ' + info.filename)

      const distDir = path.join(root, 'dist', 'v' + version)
      mkdirSync(distDir, { recursive: true })
      const tgzDest = path.join(distDir, path.basename(info.filename))
      copyFileSync(tgzInWorktree, tgzDest)
      const digest = createHash('sha256').update(readFileSync(tgzDest)).digest('hex')
      writeFileSync(path.join(distDir, 'SHA256SUMS.txt'), digest + '  ' + path.basename(tgzDest) + '\n', 'utf8')
      record('pass', '打包产物', path.relative(root, tgzDest) + '（' + readFileSync(tgzDest).length + ' bytes）')
      record('pass', 'SHA256', digest + '  ' + path.basename(tgzDest))

      // 解包到干净临时目录（不依赖仓库 node_modules）
      mkdirSync(extract, { recursive: true })
      const untar = spawnSync('tar', ['-xzf', tgzDest, '-C', extract], { encoding: 'utf8', timeout: 60_000 })
      if (untar.status !== 0) throw new Error('解包失败：' + String(untar.stderr ?? '').trim())
      const entry = path.join(extract, 'package', 'lib', 'index.mjs')
      if (!existsSync(entry)) throw new Error('解包后缺少 package/lib/index.mjs')

      // 在干净临时目录执行注册与健康检查冒烟
      const smokeFile = path.join(tempRoot, 'smoke.mjs')
      const smokeSource = [
        "import assert from 'node:assert/strict'",
        "import { pathToFileURL } from 'node:url'",
        "const entry = process.env.BAO_PACKAGE_ENTRY",
        "const mod = await import(pathToFileURL(entry).href)",
        "assert.equal(typeof mod.apply, 'function', 'apply 未导出')",
        "const tools = new Map()",
        "const routes = new Map()",
        "let prompt = null",
        "const disposers = []",
        "const ctx = {",
        "  get() { return undefined },",
        "  systemPrompt: { section(def) { prompt = def; return () => {} } },",
        "  tools: { register(def) { tools.set(def.name, def); return () => {} } },",
        "  webServer: { register(route) { routes.set(route.path, route); return () => {} } },",
        "  effect(fn) { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose) },",
        "}",
        "mod.apply(ctx, { backend: 'local', pollMinutes: 99999, digestEnabled: false, imWebhook: '', wecomBotId: '', wecomBotSecret: '' })",
        "for (const name of ['bao_triage', 'bao_intake', 'bao_selfcheck', 'bao_digest', 'bao_knowledge', 'bao_subtask', 'bao_report']) {",
        "  assert.ok(tools.has(name), '缺少工具 ' + name)",
        "}",
        "for (const route of ['/api/dsh-bao/health', '/api/dsh-bao/storage', '/api/dsh-bao/triage', '/api/dsh-bao/subtask']) {",
        "  assert.ok(routes.has(route), '缺少路由 ' + route)",
        "}",
        "assert.ok(prompt !== null, '未注册系统提示词')",
        "const health = routes.get('/api/dsh-bao/health')",
        "let status = 200",
        "let body = ''",
        "const res = {",
        "  setHeader() {},",
        "  writeHead(code) { status = code; return this },",
        "  end(chunk) { body += chunk === undefined ? '' : String(chunk); return this },",
        "}",
        "const req = { method: 'GET', url: '/api/dsh-bao/health', socket: { remoteAddress: '127.0.0.1' }, headers: { host: '127.0.0.1' } }",
        "await health.handler(req, res)",
        "assert.equal(status, 200, 'health 状态码 ' + status + ' body=' + body)",
        "const json = JSON.parse(body)",
        "assert.equal(json.ok, true, 'health.ok 不为 true')",
        "assert.equal(json.version, process.env.BAO_EXPECTED_VERSION, 'health.version 不匹配')",
        "assert.equal(json.storageOk, true, '新环境 storageOk 应为 true')",
        "for (const dispose of disposers.reverse()) { try { await dispose() } catch {} }",
        "console.log(JSON.stringify({ ok: true, version: json.version, tools: tools.size, routes: routes.size, storageOk: json.storageOk }))",
      ].join('\n')
      writeFileSync(smokeFile, smokeSource + '\n', 'utf8')

      const smoke = spawnSync(process.execPath, [smokeFile], {
        cwd: tempRoot,
        encoding: 'utf8',
        timeout: 60_000,
        env: {
          ...process.env,
          DSH_HOME: home,
          DSH_BAO_NO_SECRETS: '1',
          BAO_PACKAGE_ENTRY: entry,
          BAO_EXPECTED_VERSION: version,
        },
      })
      if (smoke.status !== 0) {
        const tail = [smoke.stderr, smoke.stdout].filter(Boolean).join('\n').trim().split(/\r?\n/).slice(-8).join(' | ')
        throw new Error('解包注册冒烟失败（exit ' + smoke.status + '）：' + tail)
      }
      const smokeOut = String(smoke.stdout ?? '').trim().split(/\r?\n/).filter(Boolean).pop() ?? ''
      record('pass', '解包注册冒烟', '干净临时目录安装成功：' + smokeOut)
    } catch (error) {
      record('fail', '打包/冒烟', error instanceof Error ? error.message : String(error))
    } finally {
      if (added) git(['worktree', 'remove', '--force', worktree])
      git(['worktree', 'prune'])
      try { rmSync(tempRoot, { recursive: true, force: true }) } catch {}
    }
  }
}

// 输出 -------------------------------------------------------------------
const icons = { pass: '✅', fail: '❌', warn: '⚠️ ' }
for (const item of results) console.log(icons[item.level] + ' ' + item.name + ' — ' + item.detail)
const failed = results.filter((item) => item.level === 'fail').length
const warned = results.filter((item) => item.level === 'warn').length
if (failed === 0) {
  console.log('release-check PASSED（' + results.length + ' 项，' + warned + ' 项提醒）')
  process.exit(0)
}
console.log('release-check FAILED（' + failed + ' 项失败，' + warned + ' 项提醒）')
process.exit(1)
