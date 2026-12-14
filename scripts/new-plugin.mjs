#!/usr/bin/env node
/**
 * 插件脚手架：把今天踩过的契约固化成模板。
 *
 *   node scripts/new-plugin.mjs ../my-plugin --name my-plugin --title "我的插件" --description "一句话说明"
 *
 * 生成（host-only，先跑通再谈 UI）：
 *   package.json / cordis.patch.yml / lib/index.mjs / test/apply.test.mjs
 *   verify.mjs / scripts/check-encoding.mjs / locale/en.json / locale/zh.json / icon.svg / README.md
 *
 * 模板里已经带好：ctx.effect + 清理、loopback 校验、降级返回、mock ctx 冒烟、编码守卫。
 */

import { cp, mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '..')

function parseArgs(argv) {
  const args = { dir: '', name: '', title: '', description: '' }
  for (let i = 0; i < argv.length; i += 1) {
    const item = argv[i]
    if (item === '--name') args.name = argv[++i]
    else if (item === '--title') args.title = argv[++i]
    else if (item === '--description') args.description = argv[++i]
    else if (!item.startsWith('--') && args.dir === '') args.dir = item
  }
  return args
}

const args = parseArgs(process.argv.slice(2))
if (args.dir === '') {
  console.error('用法：node scripts/new-plugin.mjs <目标目录> --name <插件名> --title <中文名> [--description ...]')
  process.exit(2)
}

const dir = path.resolve(args.dir)
const name = (args.name === '' ? path.basename(dir) : args.name).replace(/[^a-z0-9-]/gi, '-').toLowerCase()
const title = args.title === '' ? name : args.title
const description = args.description === '' ? title + '（DSH 插件）' : args.description

await mkdir(dir, { recursive: true })

const write = async (file, content) => {
  const full = path.join(dir, file)
  await mkdir(path.dirname(full), { recursive: true })
  await writeFile(full, content, 'utf8')
}

await write('package.json', JSON.stringify({
  name: '@local/dsh-' + name,
  version: '0.1.0',
  private: true,
  type: 'module',
  description,
  exports: {
    '.': './lib/index.mjs',
    './locale/*.json': './locale/*.json',
    './icon': './icon.svg',
  },
  files: ['lib', 'locale', 'icon.svg', 'cordis.patch.yml', 'README.md'],
  dsh: { bundle: { patch: './cordis.patch.yml' } },
  scripts: {
    test: 'node --test test/*.test.mjs',
    verify: 'node verify.mjs',
  },
}, null, 2) + '\n')

await write('cordis.patch.yml', [
  '- insert:',
  '    - id: ' + name,
  "      name: '@local/dsh-" + name + "'",
  '      config: {}',
  '',
].join('\n'))

await write('lib/index.mjs', `import { readFileSync } from 'node:fs'

export const name = '${name}'
export const inject = ['tools', 'systemPrompt', 'webServer']

const VERSION = '0.1.0'

const DEFAULTS = {
  greeting: '你好',
}

function writeJson(res, status, body) {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.end(JSON.stringify(body))
}

/** 只允许本机回环访问（浏览器面板同源请求也走这里）。 */
function isLoopbackRequest(req) {
  const address = String(req.socket?.remoteAddress ?? '')
  if (address === '127.0.0.1' || address === '::1' || address.startsWith('127.')) return true
  const host = String(req.headers?.host ?? '')
  return /^(127\\.0\\.0\\.1|\\[::1\\]|localhost)(:\\d+)?$/.test(host)
}

export function apply(ctx, config) {
  const cfg = { ...DEFAULTS, ...(config ?? {}) }
  const state = { startedAt: new Date().toISOString(), calls: 0 }

  ctx.effect(() => ctx.systemPrompt.section({
    name: '${name}',
    order: 210,
    text: [
      '## ${title}（本机）',
      '- 这个插件只做一件事：${description}',
      '- 需要数据时调用 ${name}_hello，不要凭记忆回答。',
    ].join('\\n'),
  }), '${name}: prompt')

  ctx.effect(() => ctx.tools.register({
    name: '${name}_hello',
    description: '返回插件状态与问候语，用于确认插件已装好。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: { type: 'object' },
      render: (value) => [{ type: 'text', text: '${title} v' + VERSION + ' · ' + JSON.stringify(value) }],
    },
    async execute() {
      state.calls += 1
      return { ok: true, version: VERSION, greeting: cfg.greeting, calls: state.calls, startedAt: state.startedAt }
    },
  }), '${name}: tool')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/${name}/health',
    handler: (req, res) => {
      if (!isLoopbackRequest(req)) return writeJson(res, 403, { error: 'forbidden: loopback-only' })
      writeJson(res, 200, { ok: true, version: VERSION, startedAt: state.startedAt })
    },
  }), '${name}: route')
}

export { VERSION }
`)

await write('test/apply.test.mjs', `import { test } from 'node:test'
import assert from 'node:assert/strict'

process.env.DSH_BAO_NO_SECRETS = '1'

const { apply, name } = await import('../lib/index.mjs')

function mockCtx() {
  const tools = []
  const sections = []
  const routes = []
  const disposers = []
  return {
    tools,
    sections,
    routes,
    disposers,
    ctx: {
      tools: { register: (tool) => (tools.push(tool), () => {}) },
      systemPrompt: { section: (section) => (sections.push(section), () => {}) },
      webServer: { register: (route) => (routes.push(route), () => {}) },
      effect: (factory) => {
        const dispose = factory()
        disposers.push(typeof dispose === 'function' ? dispose : () => {})
        return () => {}
      },
      logger: { info() {}, warn() {}, error() {}, debug() {} },
    },
  }
}

test('apply() 在 mock ctx 上可装配、可清理', () => {
  const mock = mockCtx()
  assert.equal(name, '${name}')
  apply(mock.ctx, {})

  assert.deepEqual(mock.tools.map((tool) => tool.name), ['${name}_hello'])
  assert.equal(mock.sections.length, 1)
  assert.equal(mock.routes.length, 1)
  assert.ok(mock.disposers.length > 0)
  for (const dispose of mock.disposers) dispose()
})
`)

await write('verify.mjs', `#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { runCheck } from './scripts/check-encoding.mjs'

const root = path.dirname(fileURLToPath(import.meta.url))
const results = []
const record = (level, name, detail) => results.push({ level, name, detail })

const { checked, problems } = await runCheck(root)
record(problems.length === 0 ? 'pass' : 'fail', '编码', problems.length === 0 ? checked + ' 个文件干净' : problems.length + ' 处问题')

const run = spawnSync(process.execPath, ['--test', '--test-reporter=tap'], { cwd: root, encoding: 'utf8', timeout: 120000 })
const out = String(run.stdout ?? '')
const pass = Number((out.match(/# pass (\\d+)/) ?? [])[1] ?? 0)
const fail = Number((out.match(/# fail (\\d+)/) ?? [])[1] ?? 0)
record(run.status === 0 && fail === 0 && pass > 0 ? 'pass' : 'fail', '单测', pass + ' 通过 / ' + fail + ' 失败')

const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
const source = readFileSync(path.join(root, 'lib/index.mjs'), 'utf8')
const version = (source.match(/const VERSION = '([^']+)'/) ?? [])[1]
record(version === pkg.version ? 'pass' : 'fail', '版本', pkg.version + ' / ' + (version ?? 'missing'))

const missing = ['package.json', 'lib/index.mjs', 'cordis.patch.yml'].filter((file) => {
  try { return !statSync(path.join(root, file)).isFile() } catch { return true }
})
record(missing.length === 0 ? 'pass' : 'fail', '入口', missing.length === 0 ? '齐全' : '缺失 ' + missing.join('、'))

const icon = { pass: '✅', fail: '❌', warn: '⚠️ ' }
for (const item of results) console.log(icon[item.level] + ' ' + item.name + ' — ' + item.detail)
const failed = results.filter((item) => item.level === 'fail').length
console.log(failed === 0 ? 'verify PASSED' : 'verify FAILED')
process.exit(failed === 0 ? 0 : 1)
`)

await cp(path.join(repoRoot, 'scripts/check-encoding.mjs'), path.join(dir, 'scripts/check-encoding.mjs'))
await cp(path.join(repoRoot, 'icon.svg'), path.join(dir, 'icon.svg'))

await write('locale/en.json', JSON.stringify({ meta: { title, description } }, null, 2) + '\n')
await write('locale/zh.json', JSON.stringify({ meta: { title, description } }, null, 2) + '\n')

await write('README.md', [
  '# ' + title,
  '',
  description,
  '',
  '## 开发',
  '',
  '```',
  'node verify.mjs          # 编码 + 单测 + 版本 + 入口（出厂检验）',
  'node --test test/*.test.mjs',
  '```',
  '',
  '## 安装',
  '',
  '```',
  'plugin_manager install_bundle → ' + dir,
  'plugin_manager set_plugin target=include:' + name + ' enabled=true',
  '```',
  '',
  '## 定式（模板已带，别删）',
  '',
  '- 所有注册写在 `ctx.effect(() => ...)` 里，返回清理函数；',
  '- HTTP 路由先做 loopback 校验；',
  '- 失败返回 JSON 错误，不要 throw 到宿主；',
  '- 改完必须 `node verify.mjs` PASS 才算完成。',
  '',
].join('\n'))

console.log('已生成：' + dir)
console.log('下一步：cd ' + dir + ' && node verify.mjs')
