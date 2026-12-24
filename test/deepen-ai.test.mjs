import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 隔离：不读真实凭据、不写真实存储目录。必须在 import index/local 之前设置。
const SANDBOX = await mkdtemp(join(tmpdir(), 'dsh-bao-deepen-ai-'))
process.env.DSH_BAO_NO_SECRETS = '1'
process.env.DSH_BAO_LOCAL_STORE = join(SANDBOX, 'store')
process.env.DSH_HOME = SANDBOX

const {
  DEFAULT_DEEPEN_TIMEOUT_MS,
  MAX_FILE_CHARS,
  buildDeepenPrompt,
  composeModelBrief,
  deepenModeOf,
  deepenWithModel,
  parseModelBrief,
  readCandidateFiles,
  resolveDeepenSelection,
  resolveDeepenTimeoutMs,
} = await import('../lib/deepen-ai.mjs')
const { deepenRequest } = await import('../lib/deepen.mjs')
const { apply } = await import('../lib/index.mjs')
const { createLocalBackend } = await import('../lib/backends/local.mjs')

const MODEL_JSON = {
  goal: '让报价页记住筛选条件，刷新后仍保留',
  context: '项目「本地清单」；src/quote.mjs 里有筛选状态。',
  scope: '只改 src/quote.mjs 的筛选状态持久化，不动后端。',
  files: ['src/quote.mjs'],
  acceptance: '选择筛选条件后刷新页面，筛选条件与原选择一致',
  verify: 'npm test 后手测刷新保留',
  risk: '不改存储结构，不动其他页面',
  questions: ['筛选条件是否需要跨设备同步？'],
}

function fakeLlm({ text = JSON.stringify(MODEL_JSON), chunks = null, finish = { kind: 'stop' }, hang = false, throwError = null } = {}) {
  const calls = []
  return {
    calls,
    stream(options) {
      calls.push(options)
      return (async function* () {
        if (throwError !== null) throw throwError
        if (hang) {
          if (options.signal?.aborted) throw new Error('aborted')
          await new Promise((resolve) => options.signal?.addEventListener('abort', resolve, { once: true }))
          throw new Error('aborted by signal')
        }
        if (chunks !== null) {
          for (const chunk of chunks) yield chunk
          return
        }
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'finish', reason: finish }
      })()
    },
  }
}

function baseBrief(workspacePath, overrides = {}) {
  return deepenRequest({
    request: '把报价页的筛选条件记住，刷新后仍保留',
    acceptance: '刷新后筛选条件还在',
    project: { name: '本地清单', workspacePath },
    scan: { stack: 'Node', testCommand: 'npm test', docs: [], fileCount: 12, candidates: ['src/quote.mjs'], ...overrides },
  })
}

test('resolveDeepenTimeoutMs / deepenModeOf / resolveDeepenSelection 的默认值与边界', () => {
  assert.equal(resolveDeepenTimeoutMs(undefined), DEFAULT_DEEPEN_TIMEOUT_MS)
  assert.equal(resolveDeepenTimeoutMs('abc'), DEFAULT_DEEPEN_TIMEOUT_MS)
  assert.equal(resolveDeepenTimeoutMs(0), DEFAULT_DEEPEN_TIMEOUT_MS)
  assert.equal(resolveDeepenTimeoutMs(20), 20000)
  assert.equal(resolveDeepenTimeoutMs(1), 5000)
  assert.equal(resolveDeepenTimeoutMs(999), 300000)

  assert.equal(deepenModeOf(undefined), 'auto')
  assert.equal(deepenModeOf({ deepenMode: 'rules' }), 'rules')
  assert.equal(deepenModeOf({ deepenMode: 'OFF' }), 'rules')
  assert.equal(deepenModeOf({ deepenMode: false }), 'rules')
  assert.equal(deepenModeOf({ deepenMode: 'auto' }), 'auto')
  assert.equal(deepenModeOf({ deepenMode: 'something' }), 'auto')

  assert.deepEqual(
    resolveDeepenSelection({ deepenProvider: 'local', deepenModel: 'gpt-oss:20b' }, { provider: 'cloud', model: 'big' }),
    { provider: 'local', model: 'gpt-oss:20b' },
  )
  assert.deepEqual(
    resolveDeepenSelection({}, { provider: 'cloud', model: 'big', reasoningEffort: 'high' }),
    { provider: 'cloud', model: 'big', reasoningEffort: 'high' },
  )
  assert.equal(resolveDeepenSelection({ deepenProvider: 'only-provider' }, { provider: 'cloud', model: 'big' }).provider, 'cloud')
  assert.equal(resolveDeepenSelection({}, null), null)
  assert.equal(resolveDeepenSelection({}, { provider: '', model: 'big' }), null)
})

test('readCandidateFiles 限读、截断、跳过二进制/超大/越界路径', async () => {
  const root = join(SANDBOX, 'ws-1')
  await mkdir(join(root, 'src'), { recursive: true })
  const bigText = 'export const a = 1\n'.repeat(800)
  await writeFile(join(root, 'src', 'quote.mjs'), bigText, 'utf8')
  await writeFile(join(root, 'src', 'blob.js'), 'const x = "\u0000"\n', 'utf8')
  await writeFile(join(root, 'src', 'huge.js'), 'x'.repeat(250 * 1024), 'utf8')
  await writeFile(join(root, 'src', 'logo.png'), 'not-text', 'utf8')
  await writeFile(join(SANDBOX, 'outside.js'), 'export const secret = 1\n', 'utf8')
  for (const name of ['b.mjs', 'c.mjs', 'd.mjs', 'e.mjs']) await writeFile(join(root, 'src', name), 'export const v = 1\n', 'utf8')

  const files = await readCandidateFiles(root, ['../outside.js', join(SANDBOX, 'outside.js'), 'src/blob.js', 'src/huge.js', 'src/logo.png', 'src/quote.mjs'])
  assert.equal(files.length, 1)
  assert.equal(files[0].path, 'src/quote.mjs')
  assert.ok(files[0].text.length <= MAX_FILE_CHARS + '\n…（已截断）'.length)
  assert.ok(files[0].text.endsWith('…（已截断）'))
  assert.ok(!files[0].text.includes('outside'))
  assert.ok(!files[0].text.includes('\u0000'))

  const capped = await readCandidateFiles(root, ['src/b.mjs', 'src/c.mjs', 'src/d.mjs', 'src/e.mjs'])
  assert.equal(capped.length, 3)
  assert.deepEqual(capped.map((file) => file.path), ['src/b.mjs', 'src/c.mjs', 'src/d.mjs'])

  assert.deepEqual(await readCandidateFiles('', ['src/quote.mjs']), [])
  assert.deepEqual(await readCandidateFiles(join(SANDBOX, 'ws-not-exists'), ['src/quote.mjs']), [])
})

test('readCandidateFiles 拒绝通过符号链接/联接点逃出工作区的候选文件', async () => {
  const root = join(SANDBOX, 'ws-link')
  await mkdir(root, { recursive: true })
  await writeFile(join(SANDBOX, 'outside-link.js'), 'export const secret = 1\n', 'utf8')
  await writeFile(join(root, 'inside.js'), 'export const ok = 1\n', 'utf8')
  // Windows 上 junction 无需管理员权限，最贴近真实逃逸路径；其他平台用普通目录符号链接。
  const linkType = process.platform === 'win32' ? 'junction' : 'dir'
  const linkPath = join(root, 'linked')
  try {
    await symlink(join(SANDBOX), linkPath, linkType)
  } catch (error) {
    // 某些受限环境禁止建链接：跳过而不误报；核心越界校验已由上一用例覆盖。
    if (error?.code === 'EPERM' || error?.code === 'EACCES' || error?.code === 'ENOTSUP') return
    throw error
  }
  const files = await readCandidateFiles(root, ['linked/outside-link.js', 'linked/..', 'inside.js'])
  assert.deepEqual(files.map((file) => file.path), ['inside.js'])
  assert.ok(!files.some((file) => file.text.includes('secret')))
})

test('buildDeepenPrompt 带上请求、验收、项目信息与文件节选', () => {
  const base = baseBrief(join(SANDBOX, 'ws-1'))
  const prompt = buildDeepenPrompt({
    request: '把报价页的筛选条件记住',
    acceptance: '刷新后还在',
    project: { name: '查询系统', workspacePath: 'E:\\ws' },
    scan: { stack: 'Node', testCommand: 'npm test', docs: ['AGENTS.md'], fileCount: 20 },
    base,
    files: [{ path: 'src/quote.mjs', text: 'const filters = []' }],
  })
  assert.match(prompt.system, /只输出一个 JSON 对象/)
  assert.match(prompt.user, /把报价页的筛选条件记住/)
  assert.match(prompt.user, /刷新后还在/)
  assert.match(prompt.user, /技术栈：Node/)
  assert.match(prompt.user, /已知测试命令：npm test/)
  assert.match(prompt.user, /--- FILE: src\/quote\.mjs ---/)
  assert.match(prompt.user, /const filters = \[\]/)
  assert.match(prompt.user, new RegExp('"lane": "' + base.lane + '"'))
})

test('parseModelBrief 容错解析：围栏、夹带文字、非法输出', () => {
  const plain = parseModelBrief(JSON.stringify(MODEL_JSON))
  assert.equal(plain.goal, MODEL_JSON.goal)
  assert.deepEqual(plain.files, ['src/quote.mjs'])
  assert.deepEqual(plain.questions, MODEL_JSON.questions)

  const fenced = parseModelBrief('```json\n' + JSON.stringify(MODEL_JSON) + '\n```')
  assert.equal(fenced.verify, MODEL_JSON.verify)

  const wrapped = parseModelBrief('好的，稿子如下：\n' + JSON.stringify(MODEL_JSON) + '\n以上。')
  assert.equal(wrapped.acceptance, MODEL_JSON.acceptance)

  assert.equal(parseModelBrief('不是 JSON'), null)
  assert.equal(parseModelBrief('{"goal":""}'), null)
  assert.equal(parseModelBrief('["not","object"]'), null)
  assert.equal(parseModelBrief(null), null)

  const partial = parseModelBrief('{"goal":"只有目标","files":["a.js","a.js",3,"b.js"],"questions":["q1",7,"q2"]}')
  assert.equal(partial.goal, '只有目标')
  assert.deepEqual(partial.files, ['a.js', 'b.js'])
  assert.deepEqual(partial.questions, ['q1', 'q2'])
  assert.equal(parseModelBrief('{"goal":"没有 questions"}').questions, null)

  const longGoal = parseModelBrief(JSON.stringify({ goal: '长'.repeat(500) }))
  assert.equal(longGoal.goal.length, 241)
  assert.ok(longGoal.goal.endsWith('…'))
})

test('composeModelBrief 丢弃候选外的文件，A 类采用模型风险边界', () => {
  const base = baseBrief(join(SANDBOX, 'ws-1'))
  const model = parseModelBrief(JSON.stringify({ ...MODEL_JSON, files: ['src/quote.mjs', '../outside.js', 'invented.js'] }))
  const composed = composeModelBrief({
    base,
    model,
    files: [{ path: 'src/quote.mjs', text: '...' }],
    meta: { label: 'deepseek/deepseek-chat' },
  })
  assert.equal(composed.source, 'model')
  assert.equal(composed.model, 'deepseek/deepseek-chat')
  assert.deepEqual(composed.files, ['src/quote.mjs'])
  assert.deepEqual(composed.readFiles, ['src/quote.mjs'])
  assert.equal(composed.risk, MODEL_JSON.risk)
  assert.equal(composed.lane, 'A')
  assert.match(composed.briefText, /由模型深化（deepseek\/deepseek-chat）/)
  assert.match(composed.briefText, /### 风险边界/)
  assert.match(composed.briefText, new RegExp(MODEL_JSON.goal))

  const onlyOutside = composeModelBrief({ base, model: parseModelBrief(JSON.stringify({ ...MODEL_JSON, files: ['nope.js'] })), files: [] })
  assert.deepEqual(onlyOutside.files, base.files)
})

test('composeModelBrief 不让模型把 C 类高风险降级，并保留规则问题', () => {
  const base = deepenRequest({
    request: '执行生产数据库迁移并回滚旧表',
    project: { name: '查询系统' },
    scan: { stack: 'Python', testCommand: '', docs: [], fileCount: 0, paths: [] },
  })
  assert.equal(base.lane, 'C')
  const model = parseModelBrief(JSON.stringify({
    ...MODEL_JSON,
    files: [],
    risk: '没有风险，直接上线即可',
    questions: ['旧表回滚脚本在哪？'],
  }))
  const composed = composeModelBrief({ base, model, files: [], meta: { label: 'x/y' } })
  assert.equal(composed.lane, 'C')
  assert.match(composed.risk, /高风险/)
  assert.ok(composed.questions.some((question) => question.includes('维护窗口')))
  assert.ok(composed.questions.some((question) => question.includes('旧表回滚脚本')))
  assert.match(composed.briefText, /高风险/)
})

test('deepenWithModel 用模型输出生成模型稿，并把文件节选发给所选模型', async () => {
  const base = baseBrief(join(SANDBOX, 'ws-1'))
  const llm = fakeLlm()
  const outcome = await deepenWithModel({
    request: '把报价页的筛选条件记住，刷新后仍保留',
    acceptance: '刷新后筛选条件还在',
    project: { name: '本地清单', workspacePath: join(SANDBOX, 'ws-1') },
    scan: { stack: 'Node', testCommand: 'npm test', docs: [], fileCount: 12, candidates: ['src/quote.mjs'] },
    base,
    llm,
    selection: { provider: 'deepseek', model: 'deepseek-chat' },
    timeoutMs: 1000,
  })
  assert.equal(outcome.usedModel, true)
  assert.equal(outcome.reason, '')
  assert.equal(outcome.brief.source, 'model')
  assert.equal(outcome.brief.model, 'deepseek/deepseek-chat')
  assert.equal(outcome.brief.goal, MODEL_JSON.goal)
  assert.equal(outcome.brief.acceptance, MODEL_JSON.acceptance)
  assert.equal(outcome.brief.fallbackReason, null)
  assert.deepEqual(outcome.brief.files, ['src/quote.mjs'])
  assert.deepEqual(outcome.brief.readFiles, ['src/quote.mjs'])
  assert.equal(llm.calls.length, 1)
  assert.equal(llm.calls[0].provider, 'deepseek')
  assert.equal(llm.calls[0].model, 'deepseek-chat')
  assert.ok(llm.calls[0].signal instanceof AbortSignal)
  assert.equal(llm.calls[0].messages[0].role, 'user')
  assert.equal(llm.calls[0].messages[0].content[0].type, 'text')
  assert.match(llm.calls[0].messages[0].content[0].text, /const a = 1/)
  assert.match(outcome.brief.briefText, /### 目标/)
  assert.match(outcome.brief.briefText, /### 待确认问题/)
})

test('deepenWithModel 支持只在 block-end 给文本的适配器', async () => {
  const base = baseBrief(join(SANDBOX, 'ws-1'))
  const llm = fakeLlm({ chunks: [
    { type: 'block-end', index: 0, block: { type: 'text', text: JSON.stringify(MODEL_JSON) } },
    { type: 'finish', reason: { kind: 'stop' } },
  ] })
  const outcome = await deepenWithModel({ request: 'r', project: { workspacePath: join(SANDBOX, 'ws-1') }, scan: { candidates: ['src/quote.mjs'] }, base, llm, selection: { provider: 'p', model: 'm' }, timeoutMs: 1000 })
  assert.equal(outcome.usedModel, true)
  assert.equal(outcome.brief.source, 'model')
})

test('deepenWithModel 合同护栏：无模型/超时/错误/不合规输出都回落规则稿', async () => {
  const base = baseBrief(join(SANDBOX, 'ws-1'))
  const project = { name: '本地清单', workspacePath: join(SANDBOX, 'ws-1') }
  const scan = { stack: 'Node', testCommand: 'npm test', docs: [], fileCount: 12, candidates: ['src/quote.mjs'] }

  const noSelection = await deepenWithModel({ request: 'r', project, scan, base, llm: fakeLlm(), selection: null })
  assert.equal(noSelection.usedModel, false)
  assert.match(noSelection.reason, /未配置可用模型/)
  assert.equal(noSelection.brief.briefText, base.briefText)

  const noLlm = await deepenWithModel({ request: 'r', project, scan, base, llm: null, selection: { provider: 'p', model: 'm' } })
  assert.equal(noLlm.usedModel, false)
  assert.match(noLlm.reason, /llm 服务不可用/)

  const invalid = await deepenWithModel({ request: 'r', project, scan, base, llm: fakeLlm({ text: '我不是 JSON' }), selection: { provider: 'p', model: 'm' } })
  assert.equal(invalid.usedModel, false)
  assert.equal(invalid.brief.source, 'rules')
  assert.match(invalid.reason, /可解析的 JSON/)
  assert.equal(invalid.brief.briefText, base.briefText)
  assert.equal(invalid.brief.fallbackReason, invalid.reason)

  const errored = await deepenWithModel({ request: 'r', project, scan, base, llm: fakeLlm({ finish: { kind: 'error', failure: { message: '额度用尽', code: 'quota' } } }), selection: { provider: 'p', model: 'm' } })
  assert.equal(errored.usedModel, false)
  assert.match(errored.reason, /额度用尽/)

  const thrown = await deepenWithModel({ request: 'r', project, scan, base, llm: fakeLlm({ throwError: new Error('网络断了') }), selection: { provider: 'p', model: 'm' } })
  assert.equal(thrown.usedModel, false)
  assert.match(thrown.reason, /网络断了/)

  const started = Date.now()
  const hung = await deepenWithModel({ request: 'r', project, scan, base, llm: fakeLlm({ hang: true }), selection: { provider: 'p', model: 'm' }, timeoutMs: 40 })
  assert.ok(Date.now() - started < 1500)
  assert.equal(hung.usedModel, false)
  assert.match(hung.reason, /超时/)
  assert.equal(hung.brief.briefText, base.briefText)
})

function mockCtx(services) {
  const tools = []
  const disposers = []
  return {
    tools,
    disposers,
    ctx: {
      tools: {
        register(tool) {
          tools.push(tool)
          return () => {}
        },
      },
      systemPrompt: { section() { return () => {} } },
      webServer: { register() { return () => {} } },
      effect(factory) {
        const dispose = factory()
        disposers.push(typeof dispose === 'function' ? dispose : () => {})
        return () => {}
      },
      logger: { info() {}, warn() {}, error() {}, debug() {} },
      get(name) {
        return services[name]
      },
    },
  }
}

test('bao_intake 集成：auto 模式用默认模型深化并写入评论；rules 模式不调模型', async () => {
  const llm = fakeLlm()
  const services = {
    llm,
    agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) },
  }
  const mock = mockCtx(services)
  apply(mock.ctx, { backend: 'local', pollMinutes: 60, subtaskPollMs: 60000, deepenMode: 'auto', deepenTimeoutSeconds: 5 })
  const intake = mock.tools.find((tool) => tool.name === 'bao_intake')
  try {
    const result = await intake.execute({ request: '把报价页的筛选条件记住，刷新后仍保留', acceptance: '刷新后筛选条件还在' })
    assert.equal(result.created, true)
    assert.equal(result.brief.source, 'model')
    assert.equal(result.brief.model, 'deepseek/deepseek-chat')
    assert.equal(result.brief.goal, MODEL_JSON.goal)
    assert.equal(llm.calls.length, 1)
    assert.equal(llm.calls[0].provider, 'deepseek')
    const comments = await createLocalBackend().getComments(result.task.id)
    assert.equal(comments.length, 1)
    assert.match(comments[0].body, /由模型深化（deepseek\/deepseek-chat）/)
    assert.match(comments[0].body, /### 目标/)
    const rendered = intake.output.render({}, result)[0].text
    assert.match(rendered, /模型深化：deepseek\/deepseek-chat/)
  } finally {
    for (const dispose of mock.disposers) dispose()
  }

  const spy = fakeLlm()
  const rulesMock = mockCtx({ llm: spy, agentDefaultModel: services.agentDefaultModel })
  apply(rulesMock.ctx, { backend: 'local', pollMinutes: 60, subtaskPollMs: 60000, deepenMode: 'rules' })
  const rulesIntake = rulesMock.tools.find((tool) => tool.name === 'bao_intake')
  try {
    const result = await rulesIntake.execute({ request: '整理一下发布说明文档', acceptance: 'README 包含 v0.10 章节' })
    assert.equal(result.created, true)
    assert.equal(result.brief, null, 'rules 模式只建卡、不深化')
    assert.equal(spy.calls.length, 0)
    const comments = await createLocalBackend().getComments(result.task.id)
    assert.equal(comments.length, 0, 'rules 模式不写深化评论')
    const rendered = rulesIntake.output.render({}, result)[0].text
    assert.match(rendered, /只建了卡/)
  } finally {
    for (const dispose of rulesMock.disposers) dispose()
  }
})

test('bao_intake 集成：模型报错时回落规则稿，卡片评论照常写入', async () => {
  const services = {
    llm: fakeLlm({ throwError: new Error('模型服务不可达') }),
    agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) },
  }
  const mock = mockCtx(services)
  apply(mock.ctx, { backend: 'local', pollMinutes: 60, subtaskPollMs: 60000, deepenMode: 'auto' })
  const intake = mock.tools.find((tool) => tool.name === 'bao_intake')
  try {
    const result = await intake.execute({ request: '给设置页加一个导出按钮', acceptance: '点导出能下载设置文件' })
    assert.equal(result.created, true)
    assert.equal(result.brief.source, 'rules')
    assert.match(result.brief.fallbackReason, /模型服务不可达/)
    const comments = await createLocalBackend().getComments(result.task.id)
    assert.equal(comments.length, 1)
    assert.match(comments[0].body, /### 验收标准/)
    const rendered = intake.output.render({}, result)[0].text
    assert.match(rendered, /模型深化未采纳/)
  } finally {
    for (const dispose of mock.disposers) dispose()
  }
})

test('bao_intake 默认只建卡：不调模型、不写评论、不深化', async () => {
  const llm = fakeLlm()
  const mock = mockCtx({ llm, agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) } })
  apply(mock.ctx, { backend: 'local', pollMinutes: 60, subtaskPollMs: 60000 })
  const intake = mock.tools.find((tool) => tool.name === 'bao_intake')
  try {
    const result = await intake.execute({ request: '记一下：给设置页加一个导出按钮', acceptance: '点导出能下载设置文件' })
    assert.equal(result.created, true)
    assert.equal(result.brief, null)
    assert.equal(llm.calls.length, 0, '默认不调模型')
    const comments = await createLocalBackend().getComments(result.task.id)
    assert.equal(comments.length, 0, '默认不写深化评论')
    const rendered = intake.output.render({}, result)[0].text
    assert.match(rendered, /只建了卡/)
  } finally {
    for (const dispose of mock.disposers) dispose()
  }
})
