#!/usr/bin/env node
/**
 * 出厂检验：一条命令跑完「编码 + 单测 + 版本 + 契约」。
 *
 *   node verify.mjs        # PASS 则 exit 0，否则 exit 1
 *
 * 检查项：
 *   1. 编码      BOM / U+FFFD / 私用区 / CRLF（复用 scripts/check-encoding.mjs）
 *   2. 单测      node --test（必须全绿）
 *   3. 版本      package.json version 与 lib/index.mjs 的 VERSION 一致
 *   4. 契约      package.json 的 engines.dsh 与真实运行时版本比对（缺失则 WARN）
 *   5. 乱码      中文串里混入 GBK 双向解码产物（PUA 之外的语义级坏编码）
 *   6. 孤儿      lib/ 下遗留的 *.recovered / *.bak-* / *.corrupt*
 *   7. 入口      bundle 必需文件齐全
 */

import { spawnSync } from 'node:child_process'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { runCheck } from './scripts/check-encoding.mjs'

const root = path.dirname(fileURLToPath(import.meta.url))
const results = []

function record(level, name, detail) {
  results.push({ level, name, detail })
}

function textFile(file) {
  return readFileSync(path.join(root, file), 'utf8')
}

// 1. 编码 ---------------------------------------------------------------
{
  const { checked, problems } = await runCheck(root)
  if (problems.length === 0) {
    record('pass', '编码', checked + ' 个文件，BOM/FFFD/PUA/CRLF 全部干净')
  } else {
    record('fail', '编码', problems.length + ' 处问题，首个：' + problems[0].file + ':' + problems[0].line)
  }
}

// 2. 单测 ---------------------------------------------------------------
{
  const run = spawnSync(process.execPath, ['--test', '--test-reporter=tap'], {
    cwd: root,
    encoding: 'utf8',
    timeout: 180_000,
  })
  const output = String(run.stdout ?? '')
  const pass = Number((output.match(/# pass (\d+)/) ?? [])[1] ?? 0)
  const fail = Number((output.match(/# fail (\d+)/) ?? [])[1] ?? 0)
  const exitOk = run.status === 0
  if (exitOk && fail === 0 && pass > 0) {
    record('pass', '单测', pass + ' 通过 / 0 失败')
  } else {
    const tail = output.trim().split('\n').slice(-6).join(' | ')
    record('fail', '单测', 'pass=' + pass + ' fail=' + fail + ' exit=' + run.status + ' :: ' + tail)
  }
}

// 3. 版本一致性 ---------------------------------------------------------
{
  const pkg = JSON.parse(textFile('package.json'))
  const source = textFile('lib/index.mjs')
  const match = source.match(/const VERSION = '([^']+)'/)
  const version = match === null ? null : match[1]
  if (version === null) {
    record('fail', '版本', 'lib/index.mjs 里没有 VERSION 常量')
  } else if (pkg.version !== version) {
    record('fail', '版本', 'package.json=' + pkg.version + ' 但 index.mjs=' + version)
  } else {
    record('pass', '版本', version)
  }
}

// 4. engines 契约 -------------------------------------------------------
{
  const pkg = JSON.parse(textFile('package.json'))
  const declared = pkg.engines?.dsh
  const detected = detectRuntime()
  const runtime = detected.version
  const source = detected.source
  if (runtime === '') {
    record('warn', 'engines', '无法读取运行时版本（DSH_RUNTIME_VERSION / 桌面运行时描述 / dsh --version 都不可用），跳过比对')
  } else if (typeof declared !== 'string' || declared === '') {
    record('warn', 'engines', 'package.json 未声明 engines.dsh；运行时 dsh=' + runtime + '（' + source + '），建议声明 ">=0.3.0-rc.4 <0.4.0-alpha.2"')
  } else if (satisfies(declared, runtime)) {
    record('pass', 'engines', 'dsh=' + runtime + '（' + source + '）满足 ' + declared)
  } else {
    record('fail', 'engines', 'dsh=' + runtime + '（' + source + '）不满足 ' + declared)
  }
}

// 5. 语义级乱码（GBK 双向解码产物）------------------------------------
{
  // 这些码位在正常中文里几乎不出现，却是「UTF-8 被当 GBK 解码」的高频产物。
  const SIGNAL = new RegExp('[' + [0x950b, 0x3006, 0x9428, 0x93c4, 0x6769, 0x7ed4, 0x9354, 0x6d60, 0x9353, 0x93c3, 0x95c3, 0x7f01, 0x935a, 0x934f, 0x9351, 0x93b4, 0x95bf].map((code) => String.fromCodePoint(code)).join('') + ']')
  const files = []
  collect(path.join(root, 'lib'), files)
  collect(path.join(root, 'locale'), files)
  files.push(path.join(root, 'package.json'), path.join(root, 'cordis.patch.yml'), path.join(root, 'README.md'))
  let hits = 0
  let first = ''
  for (const file of files) {
    let text = ''
    try {
      text = readFileSync(file, 'utf8')
    } catch {
      continue
    }
    const count = (text.match(SIGNAL) ?? []).length
    if (count > 0) {
      hits += count
      if (first === '') {
        const index = text.indexOf(text.match(SIGNAL)[0])
        first = path.relative(root, file) + ' @' + index
      }
    }
  }
  if (hits === 0) record('pass', '乱码', '未发现 GBK 双向解码痕迹')
  else record('fail', '乱码', hits + ' 处疑似，首个：' + first)
}

// 6. 孤儿文件 ------------------------------------------------------------
{
  const stray = []
  for (const dir of ['lib', 'test', 'scripts']) {
    const full = path.join(root, dir)
    let names = []
    try {
      names = readdirSync(full)
    } catch {
      continue
    }
    for (const name of names) {
      const st = statSync(path.join(full, name))
      if (!st.isFile()) continue
      if (/\.(recovered|corrupt)|\.bak-/.test(name)) stray.push(dir + '/' + name)
    }
  }
  if (stray.length === 0) record('pass', '孤儿文件', '无 *.recovered / *.corrupt / *.bak-*')
  else record('warn', '孤儿文件', '存在：' + stray.join('、'))
}

// 7. 入口文件 ------------------------------------------------------------
{
  const required = ['lib/index.mjs', 'lib/client.js', 'lib/board.mjs', 'lib/triage.mjs', 'lib/deepen.mjs', 'lib/deepen-ai.mjs', 'lib/subtask.mjs', 'lib/subtask-render.mjs', 'lib/subtask-store.mjs', 'lib/timeline-reports.mjs', 'lib/scan.mjs', 'lib/wecom.mjs', 'lib/json-store.mjs', 'lib/storage-control.mjs', 'scripts/bao-backup.mjs', 'cordis.patch.yml', 'package.json', 'README.md', 'CHANGELOG.md', 'LICENSE']
  const missing = required.filter((file) => {
    try {
      return !statSync(path.join(root, file)).isFile()
    } catch {
      return true
    }
  })
  if (missing.length === 0) record('pass', '入口', required.length + ' 个必需文件齐全')
  else record('fail', '入口', '缺失：' + missing.join('、'))
}

// 输出 -------------------------------------------------------------------
const icon = { pass: '✅', fail: '❌', warn: '⚠️ ' }
for (const item of results) {
  console.log(icon[item.level] + ' ' + item.name + ' — ' + item.detail)
}
const failed = results.filter((item) => item.level === 'fail').length
const warned = results.filter((item) => item.level === 'warn').length

if (failed === 0) {
  console.log('verify PASSED（' + results.length + ' 项，' + warned + ' 项提醒）')
  process.exit(0)
}
console.log('verify FAILED（' + failed + ' 项失败，' + warned + ' 项提醒）')
process.exit(1)

function collect(dir, out) {
  let names = []
  try {
    names = readdirSync(dir)
  } catch {
    return
  }
  for (const name of names) {
    if (/\.(recovered|corrupt)|\.bak-/.test(name)) continue
    const full = path.join(dir, name)
    const st = statSync(full)
    if (st.isDirectory()) collect(full, out)
    else out.push(full)
  }
}

function detectRuntime() {
  const override = String(process.env.DSH_RUNTIME_VERSION ?? '').trim().replace(/^v/i, '')
  if (override !== '') return { version: override, source: '环境变量 DSH_RUNTIME_VERSION' }

  const installed = readPackageVersion(process.env.DSH_INSTALL_DIR)
  if (installed !== '') return { version: installed, source: 'DSH_INSTALL_DIR/package.json' }

  // 在 DSH 会话里优先信当前桌面运行时描述，避免 PATH 上残留的旧 dsh CLI 误报。
  // CI 等非 DSH 环境没有 DSH_HOME，会直接回退到 dsh --version。
  if (process.env.DSH_SHELL === '1' || process.env.DSH_HOME) {
    const descriptor = readRuntimeDescriptor()
    if (descriptor !== '') return { version: descriptor, source: '桌面运行时 runtime.json' }
  }

  try {
    const run = spawnSync('dsh', ['--version'], {
      encoding: 'utf8',
      shell: process.platform === 'win32',
      timeout: 20_000,
    })
    const match = String(run.stdout ?? '').trim().match(/\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/)
    if (match !== null) return { version: match[0], source: 'dsh --version' }
  } catch {
    // 没装 CLI 时继续下面的兜底
  }

  const descriptor = readRuntimeDescriptor()
  if (descriptor !== '') return { version: descriptor, source: '桌面运行时 runtime.json' }
  return { version: '', source: '未找到' }
}

function validVersion(value) {
  return /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(value)
}

function readPackageVersion(dir) {
  const root = String(dir ?? '').trim()
  if (root === '') return ''
  const manifest = path.join(root, 'package.json')
  let raw = ''
  try {
    raw = readFileSync(manifest, 'utf8')
  } catch {
    // DSH Desktop 的安装目录位于 app.asar 内，普通 Node 读不到；借 Electron 可执行文件读取。
    raw = readAsarManifest(manifest)
  }
  try {
    const parsed = JSON.parse(raw)
    const version = String(parsed?.version ?? '').trim().replace(/^v/i, '')
    return validVersion(version) ? version : ''
  } catch {
    return ''
  }
}

function readAsarManifest(manifest) {
  const executable = String(process.env.DSH_NODE_EXECUTABLE ?? '').trim()
  if (executable === '' || !manifest.includes('.asar')) return ''
  try {
    const run = spawnSync(executable, [
      '-e',
      'process.stdout.write(require("fs").readFileSync(process.argv[1], "utf8"))',
      manifest,
    ], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      encoding: 'utf8',
      timeout: 20_000,
      windowsHide: true,
    })
    if (run.status !== 0) return ''
    return String(run.stdout ?? '')
  } catch {
    return ''
  }
}

function readRuntimeDescriptor() {
  const home = String(process.env.DSH_HOME ?? '').trim() || path.join(homedir(), '.dsh')
  try {
    const parsed = JSON.parse(readFileSync(path.join(home, 'dsh-runtimes', 'dsh-primary-runtime', 'runtime.json'), 'utf8'))
    const version = String(parsed?.desktopVersion ?? '').trim().replace(/^v/i, '')
    return validVersion(version) ? version : ''
  } catch {
    return ''
  }
}

/** 极简 semver：支持空格分隔的复合比较（">=x <y"、">x"、"<=y"）、"^x.y.z"、精确版本。 */
function satisfies(range, version) {
  const parse = (text) => {
    const match = String(text).trim().match(/^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/)
    if (match === null) return null
    return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), pre: match[4] ?? '' }
  }
  const left = parse(version)
  if (left === null) return false
  const compare = (a, b) => {
    if (a.major !== b.major) return a.major - b.major
    if (a.minor !== b.minor) return a.minor - b.minor
    if (a.patch !== b.patch) return a.patch - b.patch
    if (a.pre === b.pre) return 0
    if (a.pre === '') return 1
    if (b.pre === '') return -1
    const ap = a.pre.split('.')
    const bp = b.pre.split('.')
    for (let i = 0; i < Math.max(ap.length, bp.length); i++) {
      const x = ap[i]
      const y = bp[i]
      if (x === undefined) return -1
      if (y === undefined) return 1
      if (x === y) continue
      const xn = /^\d+$/.test(x)
      const yn = /^\d+$/.test(y)
      if (xn && yn) return Number(x) - Number(y)
      if (xn) return -1
      if (yn) return 1
      return x < y ? -1 : 1
    }
    return 0
  }
  const tokens = String(range).trim().split(/\s+/).filter(Boolean)
  if (tokens.length === 0) return false
  return tokens.every((token) => {
    let op = '='
    let raw = token
    for (const candidate of ['>=', '<=', '>', '<', '^']) {
      if (token.startsWith(candidate)) {
        op = candidate
        raw = token.slice(candidate.length)
        break
      }
    }
    const right = parse(raw)
    if (right === null) return false
    const cmp = compare(left, right)
    if (op === '>=') return cmp >= 0
    if (op === '>') return cmp > 0
    if (op === '<=') return cmp <= 0
    if (op === '<') return cmp < 0
    if (op === '^') return cmp >= 0 && left.major === right.major
    return cmp === 0
  })
}
