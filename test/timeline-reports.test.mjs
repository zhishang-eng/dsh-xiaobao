import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 会话时间线进展报告（v0.11）：纯函数、模型摘要、脚本调度与 HTTP/工具接入。
process.env.DSH_BAO_NO_SECRETS = '1'
const SANDBOX = mkdtempSync(join(tmpdir(), 'dsh-bao-timeline-'))
process.env.DSH_HOME = SANDBOX
process.env.DSH_BAO_LOCAL_STORE = join(SANDBOX, 'local-store')

const {
  extractSessionProgress,
  parseModelSummary,
  buildRuleReport,
  buildTimelinePrompt,
  summarizeWithModel,
  renderTimelineReport,
  createTimelineReportManager,
  summarizeRuleText,
  stripMarkdownForSummary,
  RULE_LATEST_MAX_CHARS,
} = await import('../lib/timeline-reports.mjs')
const { apply } = await import('../lib/index.mjs')

// ------------------------------------------------ 事件夹具（贴近真实 DSH SessionEvent）
const assistant = (content) => ({
  type: 'assistant/message',
  data: { turn: 1, step: 1, message: { role: 'assistant', content, source: { kind: 'model', provider: 'p', model: 'm' } }, stream: [] },
})
const textBlock = (text) => ({ type: 'text', text })
const toolCallBlock = (id, name, args = {}) => ({ type: 'tool-call', id, name, arguments: JSON.stringify(args) })
const toolResult = (callId, text = 'ok', extra = {}) => ({
  type: 'tool/result',
  data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: callId, content: [textBlock(text)], source: { kind: 'tool', callId } }, ...extra },
})
const toolError = (callId, text) => ({
  type: 'tool/result',
  data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: callId, isError: true, content: [textBlock(text)], source: { kind: 'tool', callId } } },
})
const turnEnd = (kind = 'completed', extra = {}) => ({ type: 'turn/end', data: { turn: 1, reason: { kind, ...extra } } })

function fakeSession(id, events = [], overrides = {}) {
  // 贴近真实宿主：Session 只暴露 header + snapshotEvents()，没有 meta/.cwd/.events。
  return {
    id,
    header: { id, createdAt: 1, isSeeded: false, cwd: 'E:\\work\\demo' },
    snapshotEvents() { return events.slice() },
    ...overrides,
  }
}

function captureEvents() {
  const listeners = new Map()
  return {
    emit(name, ...args) { for (const fn of listeners.get(name) ?? []) fn(...args) },
    on(name, fn) {
      const list = listeners.get(name) ?? []
      list.push(fn)
      listeners.set(name, list)
      return () => { listeners.set(name, (listeners.get(name) ?? []).filter((item) => item !== fn)) }
    },
    listeners,
  }
}

function llmWith(chunks, capture) {
  return {
    stream(options) {
      if (capture) capture.options = options
      return {
        async *[Symbol.asyncIterator]() {
          for (const chunk of chunks) yield chunk
        },
      }
    },
  }
}

function makeManager({ cfg = {}, storageFile, services = {}, events, getSelection } = {}) {
  const bus = events ?? captureEvents()
  const ctx = {
    on: (name, fn) => bus.on(name, fn),
    get: (name) => services[name],
  }
  return {
    bus,
    manager: createTimelineReportManager({
      ctx,
      cfg: { timelineReportsEnabled: false, timelineReportMode: 'rules', ...cfg },
      getSelection: getSelection ?? (() => null),
      storageFile,
    }),
  }
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(check, { timeout = 2000, interval = 10, label = '条件' } = {}) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (await check()) return
    await delay(interval)
  }
  assert.ok(await check(), '等待超时：' + label)
}

// ------------------------------------------------ 1. 有界摘录
test('extractSessionProgress：摘录文本/工具计数/错误/回合，并抹掉凭据', () => {
  const events = [
    assistant([textBlock('检查配置 token=supersecret123456 并开始修复'), toolCallBlock('c1', 'read_file'), toolCallBlock('c2', 'shell')]),
    toolResult('c1', 'ok'),
    toolResult('c2', 'done', { error: { name: 'bash', code: 'E1', reason: 'data.error 形态的失败' } }),
    toolError('c2', 'exit 1: 3 tests failed sk-abcdefgh12345678'),
    assistant([textBlock('已经定位到失败原因，下一步补测试。')]),
    turnEnd('error', { error: { message: 'provider 500', code: 'E500' } }),
    { type: 'step/start', data: { turn: 1, step: 1 } },
  ]
  const digest = extractSessionProgress(events)
  assert.equal(digest.scanned, events.length)
  assert.equal(digest.totalEvents, events.length)
  assert.equal(digest.assistantMessages, 2)
  assert.equal(digest.textCount, 2)
  assert.equal(digest.latestText, '已经定位到失败原因，下一步补测试。')
  assert.equal(digest.toolCalls, 2)
  assert.deepEqual(digest.tools, { read_file: 1, shell: 1 })
  assert.equal(digest.toolResultCount, 3)
  assert.equal(digest.toolErrors.length, 2)
  assert.equal(digest.toolErrors[0].tool, 'shell')
  assert.match(digest.toolErrors[0].message, /data\.error/)
  assert.match(digest.toolErrors[1].message, /3 tests failed/)
  assert.equal(digest.hasProgress, true)
  assert.equal(digest.lastTurnEnd.kind, 'error')
  assert.match(digest.lastTurnEnd.message, /provider 500/)
  assert.equal(digest.skippedEvents, 1)
  const serialized = JSON.stringify(digest)
  assert.ok(!serialized.includes('supersecret123456'), '凭据不能进入摘要')
  assert.ok(!serialized.includes('sk-abcdefgh12345678'), '凭据不能进入摘要')
})

test('extractSessionProgress：data.error 与缺失 message 也能取到错误；窗口与文本都有上限', () => {
  const noMessage = {
    type: 'tool/result',
    data: { error: { name: 'bash', code: 'E1', reason: 'bare error without message' } },
  }
  const lone = extractSessionProgress([noMessage])
  assert.equal(lone.toolErrors.length, 1)
  assert.equal(lone.toolErrors[0].tool, 'bash')
  assert.match(lone.toolErrors[0].message, /bare error/)
  assert.equal(lone.hasProgress, true)

  const many = []
  for (let i = 0; i < 10; i += 1) many.push(assistant([textBlock('进展' + i + ' ' + 'x'.repeat(300))]))
  // 一共 30 条：前 20 条在窗口外，窗口内最后 2 条是非 assistant 事件。
  const windowedEvents = [
    ...Array(20).fill({ type: 'step/start' }),
    ...many.slice(0, 8),
    { type: 'step/start' },
    { type: 'step/start' },
  ]
  const windowed = extractSessionProgress(windowedEvents, { maxEvents: 6, maxTexts: 2, maxTextChars: 100 })
  assert.equal(windowed.scanned, 6)
  assert.equal(windowed.totalEvents, 30)
  assert.equal(windowed.texts.length, 2)
  assert.ok(windowed.texts.every((text) => text.length <= 100), '每段文本必须截断')
  assert.equal(windowed.latestText, windowed.texts[1])
  assert.equal(windowed.skippedEvents, 2, '窗口前 2 条是非 assistant 事件')

  const noContent = extractSessionProgress([{ type: 'assistant/message', data: { message: {} } }])
  assert.equal(noContent.assistantMessages, 0)
  assert.equal(noContent.skippedEvents, 1)
})

test('extractSessionProgress：工具活动与中间旁白不算实时里程碑，最终答复或异常回合才算', () => {
  const toolOnly = extractSessionProgress([assistant([toolCallBlock('c1', 'read_file')]), toolResult('c1')])
  assert.equal(toolOnly.hasProgress, true, '工具活动仍是可总结的新进展')
  assert.equal(toolOnly.hasMilestone, false, '只有工具活动不能触发实时报告')

  const narration = extractSessionProgress([assistant([textBlock('我先看日志'), toolCallBlock('c1', 'read_file')])])
  assert.equal(narration.hasProgress, true)
  assert.equal(narration.hasMilestone, false, '带工具调用的中间旁白不能触发实时报告')
  assert.equal(narration.latestText, '我先看日志', '旁白仍进入摘录，随后并入里程碑报告')

  assert.equal(extractSessionProgress([assistant([textBlock('修复完成，测试通过')])]).hasMilestone, true, '最终答复是里程碑')
  assert.equal(extractSessionProgress([toolResult('c1')]).hasMilestone, false)
  assert.equal(extractSessionProgress([turnEnd('completed')]).hasMilestone, false, '正常回合边界不算里程碑')
  assert.equal(extractSessionProgress([turnEnd('error', { error: { message: 'provider 500' } })]).hasMilestone, true, '异常回合是里程碑')
})

// ------------------------------------------------ 2. 模型输出校验与渲染
test('parseModelSummary：只接受非空对象 + summary + 非空 progress，并限制条数/长度/凭据', () => {
  const long = '长'.repeat(300)
  const raw = JSON.stringify({
    title: '修复配置\n第二行 ' + '标'.repeat(100),
    summary: '推进了 token=supersecret123456 的排查',
    progress: ['进展1', '', 3, long, '进展4 sk-abcdefgh12345678', '进展6', '进展7', '进展8'],
    nextSteps: ['下一步1', null, '下一步3', '下一步4', '下一步5'],
  })
  const parsed = parseModelSummary('```json\n' + raw + '\n```')
  assert.ok(parsed !== null)
  assert.ok(!parsed.title.includes('\n'), '标题必须单行')
  assert.ok(parsed.title.length <= 60)
  assert.ok(!parsed.summary.includes('supersecret123456'))
  assert.match(parsed.summary, /已隐去/)
  assert.equal(parsed.progress.length, 6)
  assert.equal(parsed.nextSteps.length, 4)
  assert.ok(parsed.progress.every((item) => item.length <= 200))
  assert.ok(parsed.nextSteps.every((item) => item.length <= 160))
  assert.ok(!JSON.stringify(parsed).includes('sk-abcdefgh12345678'))
})

test('parseModelSummary：非 JSON / 空 / 数组 / 缺 summary / 缺 progress 一律拒绝', () => {
  for (const raw of [
    '',
    '   ',
    '不是 JSON',
    '[]',
    '{"summary":"有摘要","progress":["a"]',
    JSON.stringify(['a']),
    JSON.stringify({ progress: ['a'] }),
    JSON.stringify({ summary: '   ', progress: ['a'] }),
    JSON.stringify({ summary: '有摘要', progress: [] }),
    JSON.stringify({ summary: '有摘要' }),
    JSON.stringify({ summary: '有摘要', progress: ['', 2, null] }),
  ]) {
    assert.equal(parseModelSummary(raw), null, '应拒绝：' + raw)
  }
  const wrapped = parseModelSummary('模型说：\n```json\n{"summary":"好的","progress":["a"]}\n```\n以上')
  assert.deepEqual(wrapped, { title: '', summary: '好的', progress: ['a'], nextSteps: [] }, '模型多说了几句话时仍可取出其中的 JSON 对象')
  const titleOnly = parseModelSummary(JSON.stringify({ summary: '好的', progress: ['a'] }))
  assert.deepEqual(titleOnly, { title: '', summary: '好的', progress: ['a'], nextSteps: [] })
})

test('buildRuleReport/buildTimelinePrompt/renderTimelineReport：规则稿含进展、工具与错误，并且有界', () => {
  const digest = extractSessionProgress([
    assistant([textBlock('较早的一段进展')]),
    assistant([textBlock('最新一段进展'), toolCallBlock('c1', 'read_file'), toolCallBlock('c2', 'shell')]),
    toolError('c2', 'exit 1: 失败详情'),
    turnEnd('error', { error: { message: '模型 500' } }),
  ])
  const meta = { title: '时间线报告测试', cwd: 'E:\\work\\demo' }
  const rule = buildRuleReport({ sessionId: 'sess-1', meta, digest, generatedAt: '2026-12-16T00:00:00.000Z' })
  assert.equal(rule.title, '时间线报告测试')
  assert.match(rule.summary, /2 段助手文本/)
  assert.match(rule.summary, /2 次工具调用/)
  assert.match(rule.summary, /1 次工具报错/)
  assert.ok(rule.progress.some((line) => line.startsWith('最新进展：') && line.includes('最新一段进展')))
  assert.ok(rule.progress.some((line) => line.startsWith('此前进展：') && line.includes('较早的一段进展')))
  assert.ok(rule.progress.some((line) => line.includes('read_file×1') && line.includes('shell×1')))
  assert.ok(rule.progress.some((line) => line.startsWith('遇到问题：') && line.includes('失败详情')))
  assert.ok(rule.progress.some((line) => line.includes('回合报错：模型 500')))
  assert.equal(rule.nextSteps.length, 2)

  const prompt = buildTimelinePrompt({ sessionId: 'sess-1', meta, digest })
  assert.match(prompt.system, /不要编造/)
  assert.match(prompt.user, /时间线报告测试/)
  assert.match(prompt.user, /最新一段进展/)
  assert.match(prompt.user, /工具报错：shell/)
  assert.ok(prompt.user.length <= 6000)

  const rendered = renderTimelineReport({
    ...rule,
    source: 'model',
    model: 'provider/model',
    trigger: 'auto',
    fallbackReason: '',
    generatedAt: '2026-12-16T00:00:00.000Z',
  })
  assert.match(rendered, /## 会话时间线报告 · 时间线报告测试/)
  assert.match(rendered, /模型摘要（provider\/model） · 自动生成/)
  assert.match(rendered, /进展：/)
  assert.match(rendered, /下一步：/)

  const fallback = renderTimelineReport({ ...rule, source: 'rules', trigger: 'tool', generatedAt: '2026-12-16T00:00:00.000Z' })
  assert.match(fallback, /规则摘要 · 会话请求/)

  const noProgress = buildRuleReport({
    sessionId: 'sess-2',
    meta: {},
    digest: extractSessionProgress([turnEnd('max-tokens')]),
    generatedAt: '2026-12-16T00:00:00.000Z',
  })
  assert.equal(noProgress.title, '会话 sess-2')
  assert.ok(noProgress.progress.some((line) => line.includes('输出达到上限')))
  assert.equal(noProgress.nextSteps.length, 1)
})

test('summarizeRuleText：按完整句子提炼结论，超长单句只在分句边界收口，不拦腰截断', () => {
  const sentences = Array.from({ length: 40 }, (_, index) => '第' + (index + 1) + '项检查已完成并通过回归。').join('')
  const raw = '以下是执行回执，请查收。\n\n## 结果\n\n' + sentences
  const summary = summarizeRuleText(raw)
  assert.equal(summary, '第1项检查已完成并通过回归。 第2项检查已完成并通过回归。 第3项检查已完成并通过回归。')
  assert.ok(summary.length <= RULE_LATEST_MAX_CHARS)
  assert.equal(summary.endsWith('…'), false, '完整句子收口不带截断省略号')
  assert.equal(summary.includes('以下是执行回执'), false, '开场白不占结论位置')

  const linked = summarizeRuleText('已完成[验收报告](E:/very/long/path/report.md)并修复**三处**问题。工具日志已归档。')
  assert.match(linked, /已完成验收报告并修复三处问题/)
  assert.doesNotMatch(linked, /very\/long|report\.md|\*\*/)
  assert.equal(stripMarkdownForSummary('```txt\ncode only\n```\n\n- 真实结论'), '真实结论')

  const longSentence = '已完成全部验收项，' + Array.from({ length: 90 }, (_, index) => '第' + (index + 1) + '项检查通过，').join('') + '后续可发布。'
  const fitted = summarizeRuleText(longSentence, 200)
  assert.ok(fitted.length <= 200)
  assert.ok(fitted.endsWith('……'), '单句超预算时明确标出省略')
  assert.ok(longSentence.startsWith(fitted.slice(0, -2)), '只保留开头完整分句，不从半句中间硬切')

  const report = buildRuleReport({
    sessionId: 'sess-long',
    meta: { title: '长文报告', cwd: 'E:\\work\\demo' },
    digest: { textCount: 1, toolCalls: 0, tools: {}, toolErrors: [], texts: [longSentence], latestText: longSentence, lastTurnEnd: null },
    generatedAt: '2026-12-21T00:00:00Z',
  })
  const latest = report.progress.find((line) => line.startsWith('最新进展：'))
  assert.ok(latest.length <= RULE_LATEST_MAX_CHARS + '最新进展：'.length)
  assert.ok(latest.endsWith('……'))
  assert.doesNotMatch(latest.slice(0, -2), /…$/)
})

// ------------------------------------------------ 3. 模型摘要（协议/失败/超时）
test('summarizeWithModel：未配置模型或 llm 时返回可回落原因，不抛错', async () => {
  assert.match((await summarizeWithModel({ llm: null, selection: { provider: 'p', model: 'm' }, prompt: { system: 's', user: 'u' } })).reason, /未配置|llm/)
  assert.match((await summarizeWithModel({ llm: { stream() {} }, selection: {}, prompt: { system: 's', user: 'u' } })).reason, /未配置/)
  assert.match((await summarizeWithModel({ llm: {}, selection: { provider: 'p', model: 'm' }, prompt: { system: 's', user: 'u' } })).reason, /llm/)
})

test('summarizeWithModel：text-delta 与仅 block-end 两种协议都能得到摘要；options 正确', async () => {
  const json = JSON.stringify({ title: '修复完成', summary: '补上了时间线报告', progress: ['新增事件摘录'], nextSteps: ['观察自动摘要'] })
  const capture = {}
  const parts = [json.slice(0, 20), json.slice(20, 45), json.slice(45)]
  const result = await summarizeWithModel({
    llm: llmWith(parts.map((text) => ({ type: 'text-delta', index: 0, text })), capture),
    selection: { provider: 'deepseek-official', model: 'deepseek-v4', reasoningEffort: 'medium' },
    prompt: { system: '系统提示', user: '用户摘录' },
    timeoutMs: 1000,
  })
  assert.equal(result.ok, true)
  assert.equal(result.parsed.title, '修复完成')
  assert.deepEqual(result.parsed.progress, ['新增事件摘录'])
  assert.equal(capture.options.provider, 'deepseek-official')
  assert.equal(capture.options.model, 'deepseek-v4')
  assert.equal(capture.options.system, '系统提示')
  assert.equal(capture.options.messages[0].content[0].text, '用户摘录')
  assert.equal(capture.options.maxTokens, 800)
  assert.equal(capture.options.reasoningEffort, 'medium')
  assert.ok(capture.options.signal instanceof AbortSignal)

  const blockOnly = await summarizeWithModel({
    llm: llmWith([{ type: 'block-end', index: 0, block: { type: 'text', text: json } }]),
    selection: { provider: 'p', model: 'm' },
    prompt: { system: 's', user: 'u' },
    timeoutMs: 1000,
  })
  assert.equal(blockOnly.ok, true)
  assert.equal(blockOnly.parsed.summary, '补上了时间线报告')

  const both = await summarizeWithModel({
    llm: llmWith([
      { type: 'text-delta', index: 0, text: json },
      { type: 'block-end', index: 0, block: { type: 'text', text: json } },
    ]),
    selection: { provider: 'p', model: 'm' },
    prompt: { system: 's', user: 'u' },
    timeoutMs: 1000,
  })
  assert.equal(both.ok, true, '已有 delta 时不能再拼接 block-end 造成重复')
})

test('summarizeWithModel：非 JSON / finish=error / tool-calls / 空 max-tokens / throw / 超长输出都回落', async () => {
  const selection = { provider: 'p', model: 'm' }
  const prompt = { system: 's', user: 'u' }
  const run = (chunks, timeoutMs = 1000) => summarizeWithModel({ llm: llmWith(chunks), selection, prompt, timeoutMs })

  assert.match((await run([{ type: 'text-delta', text: '不是 JSON' }])).reason, /可解析/)
  assert.match((await run([{ type: 'finish', reason: { kind: 'error', failure: { message: '401 invalid key' } } }])).reason, /模型调用失败：401/)
  assert.match((await run([{ type: 'text-delta', text: JSON.stringify({ summary: '半截', progress: ['a'] }) }, { type: 'finish', reason: { kind: 'aborted', failure: { message: 'aborted' } } }])).reason, /被中止/)
  assert.match((await run([{ type: 'finish', reason: { kind: 'tool-calls' } }])).reason, /意外的工具调用/)
  assert.match((await run([{ type: 'finish', reason: { kind: 'max-tokens' } }])).reason, /超出上限且为空/)
  assert.match((await run([{ type: 'text-delta', text: 'x'.repeat(6001) }])).reason, /输出过长/)

  const throwing = {
    stream() {
      return { [Symbol.asyncIterator]() { return { next() { return Promise.reject(new Error('network down')) } } } }
    },
  }
  const thrown = await summarizeWithModel({ llm: throwing, selection, prompt, timeoutMs: 1000 })
  assert.equal(thrown.ok, false)
  assert.match(thrown.reason, /模型摘要失败：network down/)
})

test('summarizeWithModel：模型卡住会按预算超时并回落，不永久挂起', async () => {
  const hanging = {
    stream() {
      return {
        [Symbol.asyncIterator]() {
          return { next() { return new Promise(() => {}) } }
        },
      }
    },
  }
  const started = Date.now()
  const result = await summarizeWithModel({
    llm: hanging,
    selection: { provider: 'p', model: 'm' },
    prompt: { system: 's', user: 'u' },
    timeoutMs: 40,
  })
  assert.equal(result.ok, false)
  assert.match(result.reason, /模型摘要超时/)
  assert.ok(Date.now() - started < 2000)
})

// ------------------------------------------------ 4. 管理器：采集、增量、规则稿
test('manager：采集真实形态会话事件（header.cwd），生成规则稿并保留标题/cwd；无新事件不重复生成，force 可重申', async () => {
  const { manager, bus } = makeManager()
  try {
    assert.equal(bus.listeners.get('session/event')?.length, 1, '必须监听 session/event')
    const session = fakeSession('sess-abc12345')
    manager._recordEvent(session, assistant([textBlock('已经实现解析器，下一步补测试。'), toolCallBlock('c1', 'read_file')]))
    manager._recordEvent(session, toolResult('c1', 'ok'))
    manager._recordEvent(session, turnEnd('completed'))

    const summary = manager.listSessions()[0]
    assert.equal(summary.sessionId, 'sess-abc12345')
    assert.equal(summary.title, '会话 sess-abc', '真机会话无 title 时用短 id 占位')
    assert.equal(summary.cwd, 'E:\\work\\demo', 'cwd 必须从 session.header.cwd 取')
    assert.equal(summary.eventCount, 3)
    assert.equal(summary.newEvents, 3)

    const first = await manager.generate({ sessionId: 'sess-abc12345' })
    assert.equal(first.created, true)
    assert.equal(first.report.source, 'rules')
    assert.equal(first.report.trigger, 'manual')
    assert.equal(first.report.fromCursor, 0)
    assert.equal(first.report.toCursor, 3)
    assert.equal(first.report.window.eventsScanned, 3)
    assert.equal(first.report.window.toolCalls, 1)
    assert.equal(first.report.window.assistantTexts, 1)
    assert.match(first.report.text, /## 会话时间线报告 · 会话 sess-abc/)
    assert.match(first.report.text, /最新进展：已经实现解析器/)
    assert.equal(first.session.newEvents, 0)

    const again = await manager.generate({ sessionId: 'sess-abc12345' })
    assert.equal(again.created, false)
    assert.equal(again.unchanged, true)
    assert.match(again.reason, /没有新进展/)
    assert.equal(again.report.id, first.report.id)
    assert.equal(manager.overview().reports.length, 1)

    manager._recordEvent(session, assistant([textBlock('测试通过 17/17。')]))
    const second = await manager.generate({ sessionId: 'sess-abc12345' })
    assert.equal(second.created, true)
    assert.equal(second.report.fromCursor, 3)
    assert.equal(second.report.toCursor, 4)
    assert.match(second.report.text, /测试通过 17\/17/)
    assert.equal(manager.overview().reports.length, 2)

    const forced = await manager.generate({ sessionId: 'sess-abc12345', force: true })
    assert.equal(forced.created, true)
    assert.equal(forced.report.fromCursor, 0, '无新事件时强制重生成使用最近窗口')
    assert.equal(forced.report.toCursor, 4)
    assert.equal(forced.report.window.eventsScanned, 4)
    assert.equal(manager.overview().reports.length, 3)
    assert.equal(manager.latest({ sessionId: 'sess-abc12345' }).report.id, forced.report.id)
  } finally {
    await manager.dispose()
  }
})

test('manager：只有回合边界/未知事件时不算进展，但游标前进；之后有新助手文本可生成', async () => {
  const { manager } = makeManager()
  try {
    const session = fakeSession('sess-edge')
    manager._recordEvent(session, { type: 'step/start' })
    manager._recordEvent(session, turnEnd('completed'))
    const pending = manager.generate({ sessionId: 'sess-edge' })
    assert.equal(pending instanceof Promise, true)
    const none = await pending
    assert.equal(none.created, false)
    assert.match(none.reason, /没有可读的助手进展/)
    assert.equal(manager.overview().reports.length, 0)
    assert.equal(manager.listSessions()[0].newEvents, 0, '无进展事件也要推进游标')
    manager._recordEvent(session, assistant([textBlock('现在有真实进展了。')]))
    const created = await manager.generate({ sessionId: 'sess-edge' })
    assert.equal(created.created, true)
    assert.equal(created.report.fromCursor, 2)
  } finally {
    await manager.dispose()
  }
})

test('manager：会话 id 唯一前缀可定位，歧义前缀明确报错，找不到也报错', async () => {
  const { manager } = makeManager()
  try {
    manager._recordEvent(fakeSession('sess-aaa111'), assistant([textBlock('A 会话进展')]))
    manager._recordEvent(fakeSession('sess-aaa222'), assistant([textBlock('B 会话进展')]))
    const unique = await manager.generate({ sessionId: 'sess-aaa1' })
    assert.equal(unique.created, true)
    assert.equal(unique.report.sessionId, 'sess-aaa111')
    await assert.rejects(() => manager.generate({ sessionId: 'sess-aaa' }), /不唯一/)
    await assert.rejects(() => manager.generate({ sessionId: 'sess-zzz' }), /没找到会话/)
    const listed = manager.listSessions()
    assert.equal(listed.length, 2)
    const filtered = manager.overview({ sessionId: 'sess-aaa222' })
    assert.equal(filtered.reports.length, 0)
    assert.deepEqual(filtered.sessions.map((item) => item.sessionId), ['sess-aaa222'])
  } finally {
    await manager.dispose()
  }
})

// ------------------------------------------------ 5. 持久化与游标回退
test('manager：报告与会话游标落盘，重启后可恢复且不重复总结旧事件', async () => {
  const storageFile = join(SANDBOX, 'timeline-store', 'reports.json')
  const events = [
    assistant([textBlock('第一段已完成，且这一步很长需要保留下来。')]),
    turnEnd('completed'),
  ]
  const session = fakeSession('sess-persist', events)
  const first = makeManager({ storageFile })
  let reportId
  try {
    first.manager._recordEvent(session, events[0])
    first.manager._recordEvent(session, events[1])
    const created = await first.manager.generate({ sessionId: 'sess-persist' })
    assert.equal(created.created, true)
    reportId = created.report.id
    await first.manager.flush()
  } finally {
    await first.manager.dispose()
  }
  const stored = JSON.parse(readFileSync(storageFile, 'utf8'))
  assert.equal(stored.reports.length, 1)
  assert.equal(stored.sessions['sess-persist'].cursor, 2)
  assert.equal(stored.sessions['sess-persist'].cwd, 'E:\\work\\demo')

  const services = { sessions: { get: (id) => (id === 'sess-persist' ? session : undefined), list: () => [session] } }
  const second = makeManager({ storageFile, services })
  try {
    const overview = second.manager.overview()
    assert.equal(overview.reports.length, 1)
    assert.equal(overview.reports[0].id, reportId)
    assert.match(overview.reports[0].text, /第一段已完成/)
    const summary = second.manager.listSessions()[0]
    assert.equal(summary.eventCount, 2)
    assert.equal(summary.newEvents, 0, '重启后游标应保持，旧事件不当新进展')
    const unchanged = await second.manager.generate({ sessionId: 'sess-persist' })
    assert.equal(unchanged.created, false)
    assert.equal(unchanged.report.id, reportId)
  } finally {
    await second.manager.dispose()
  }
})

test('manager：事件窗口回退（截断/会话重建）时游标归零，避免漏掉新事件', async () => {
  const storageFile = join(SANDBOX, 'timeline-store', 'reset.json')
  const longSession = fakeSession('sess-reset', [assistant([textBlock('旧一')]), assistant([textBlock('旧二')]), assistant([textBlock('旧三')])])
  const first = makeManager({ storageFile })
  try {
    for (const event of longSession.snapshotEvents()) first.manager._recordEvent(longSession, event)
    await first.manager.generate({ sessionId: 'sess-reset' })
    await first.manager.flush()
  } finally {
    await first.manager.dispose()
  }
  const shortSession = fakeSession('sess-reset', [assistant([textBlock('窗口回退后的新事件')])])
  const services = { sessions: { get: () => shortSession, list: () => [shortSession] } }
  const second = makeManager({ storageFile, services })
  try {
    const summary = second.manager.listSessions()[0]
    assert.equal(summary.eventCount, 1)
    assert.equal(summary.newEvents, 1, '事件数小于旧游标时应视为从头待总结')
    const regenerated = await second.manager.generate({ sessionId: 'sess-reset' })
    assert.equal(regenerated.created, true)
    assert.equal(regenerated.report.fromCursor, 0)
    assert.equal(regenerated.report.toCursor, 1)
    assert.match(regenerated.report.text, /窗口回退后的新事件/)
  } finally {
    await second.manager.dispose()
  }
})

// ------------------------------------------------ 6. 模型增强与回落
test('manager：model 模式使用 getSelection + llm.stream 生成模型摘要，保存来源与模型名', async () => {
  const json = JSON.stringify({
    title: '模型标题',
    summary: '模型归纳的本轮进展',
    progress: ['完成模块实现', '回归测试通过'],
    nextSteps: ['观察自动调度'],
  })
  const capture = {}
  const { manager } = makeManager({
    cfg: { timelineReportMode: 'model' },
    services: { llm: llmWith([{ type: 'text-delta', text: json }], capture) },
    getSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-v4' }),
  })
  try {
    manager._recordEvent(fakeSession('sess-model1'), assistant([textBlock('实现模块并跑通测试。'), toolCallBlock('c1', 'shell')]))
    const result = await manager.generate({ sessionId: 'sess-model1' })
    assert.equal(result.created, true)
    assert.equal(result.report.source, 'model')
    assert.equal(result.report.model, 'deepseek-official/deepseek-v4')
    assert.equal(result.report.fallbackReason, '')
    assert.equal(result.report.title, '模型标题')
    assert.equal(result.report.summary, '模型归纳的本轮进展')
    assert.deepEqual(result.report.progress, ['完成模块实现', '回归测试通过'])
    assert.deepEqual(result.report.nextSteps, ['观察自动调度'])
    assert.match(result.report.text, /模型摘要（deepseek-official\/deepseek-v4）/)
    assert.equal(capture.options.provider, 'deepseek-official')
    // 规则稿里的客观统计仍保留
    assert.equal(result.report.window.toolCalls, 1)
    assert.equal(result.report.window.assistantTexts, 1)
  } finally {
    await manager.dispose()
  }
})

test('manager：模型不可用/未配置默认模型/输出非法时回落规则稿并写明 fallbackReason', async () => {
  const cases = [
    { label: '没有 llm 服务', services: {}, getSelection: () => ({ provider: 'p', model: 'm' }), match: /llm/ },
    { label: '默认选择为空对象', services: { llm: llmWith([{ type: 'text-delta', text: '{}' }]) }, getSelection: () => ({}), match: /未配置/ },
    { label: '输出不是 JSON', services: { llm: llmWith([{ type: 'text-delta', text: '我拒绝输出 JSON' }]) }, getSelection: () => ({ provider: 'p', model: 'm' }), match: /可解析/ },
  ]
  for (const item of cases) {
    const { manager } = makeManager({
      cfg: { timelineReportMode: 'model' },
      services: item.services,
      getSelection: item.getSelection,
    })
    try {
      manager._recordEvent(fakeSession('sess-fb-' + cases.indexOf(item)), assistant([textBlock('规则稿兜底的进展')]))
      const result = await manager.generate({ sessionId: 'sess-fb-' + cases.indexOf(item) })
      assert.equal(result.created, true, item.label)
      assert.equal(result.report.source, 'rules', item.label)
      assert.match(result.report.fallbackReason, item.match, item.label)
      assert.match(result.report.text, /已使用规则摘要/, item.label)
      assert.match(result.report.text, /规则稿兜底的进展/, item.label)
    } finally {
      await manager.dispose()
    }
  }
})

test('manager：显式 timelineReportProvider/Model 配置优先于默认模型；rules 配置不调用模型', async () => {
  const json = JSON.stringify({ summary: '配置模型摘要', progress: ['a'] })
  const capture = {}
  const llm = llmWith([{ type: 'text-delta', text: json }], capture)
  const explicit = makeManager({
    cfg: { timelineReportMode: 'model', timelineReportProvider: 'local-provider', timelineReportModel: 'local-model' },
    services: { llm },
    getSelection: () => ({ provider: 'default-provider', model: 'default-model' }),
  })
  try {
    explicit.manager._recordEvent(fakeSession('sess-explicit'), assistant([textBlock('有进展')]))
    const result = await explicit.manager.generate({ sessionId: 'sess-explicit' })
    assert.equal(result.report.source, 'model')
    assert.equal(result.report.model, 'local-provider/local-model')
    assert.equal(capture.options.provider, 'local-provider')
  } finally {
    await explicit.manager.dispose()
  }

  const rulesOnly = makeManager({
    cfg: { timelineReportMode: 'rules' },
    services: { llm: { stream() { throw new Error('rules 模式不应调用模型') } } },
    getSelection: () => ({ provider: 'p', model: 'm' }),
  })
  try {
    rulesOnly.manager._recordEvent(fakeSession('sess-rules'), assistant([textBlock('规则模式进展')]))
    const result = await rulesOnly.manager.generate({ sessionId: 'sess-rules' })
    assert.equal(result.report.source, 'rules')
    assert.equal(result.report.fallbackReason, '')
    assert.equal(result.report.model, '')
  } finally {
    await rulesOnly.manager.dispose()
  }
})

test('manager：同一会话并发生成只跑一次，后到的请求直接返回“正在生成”', async () => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const json = JSON.stringify({ summary: '慢模型摘要', progress: ['完成了'] })
  const slowLlm = {
    stream() {
      return {
        async *[Symbol.asyncIterator]() {
          await gate
          yield { type: 'text-delta', text: json }
        },
      }
    },
  }
  const { manager } = makeManager({
    cfg: { timelineReportMode: 'model' },
    services: { llm: slowLlm },
    getSelection: () => ({ provider: 'p', model: 'm' }),
  })
  try {
    manager._recordEvent(fakeSession('sess-par'), assistant([textBlock('并发控制验证')]))
    const first = manager.generate({ sessionId: 'sess-par' })
    const second = await manager.generate({ sessionId: 'sess-par' })
    assert.equal(second.created, false)
    assert.match(second.reason, /正在生成/)
    release()
    const done = await first
    assert.equal(done.created, true)
    assert.equal(done.report.source, 'model')
    assert.equal(manager.overview().reports.length, 1)
  } finally {
    await manager.dispose()
  }
})

// ------------------------------------------------ 7. 实时跟进（事件驱动，无定时巡检）与清理
test('realtime：有新进展就去抖生成规则摘要（零模型调用），非正常回合算进展，关闭/清理后不生成', async () => {
  let modelCalls = 0
  const bus = captureEvents()
  const events = []
  const session = fakeSession('sess-live', events)
  const llm = { stream() { modelCalls += 1; throw new Error('实时默认规则不应调用模型') } }
  const services = { llm, sessions: { get: () => session, list: () => [session] } }
  const ctx = { on: (name, fn) => bus.on(name, fn), get: (name) => services[name] }
  const manager = createTimelineReportManager({
    ctx,
    cfg: {
      timelineReportsEnabled: true,
      timelineRealtimeEnabled: true,
      timelineRealtimeDebounceMs: 25,
      timelineReportMode: 'auto',
    },
    getSelection: () => ({ provider: 'p', model: 'm' }),
    storageFile: join(SANDBOX, 'timeline-store', 'live.json'),
  })
  try {
    assert.equal(manager.realtimeStatus().enabled, true)
    assert.equal(manager.realtimeStatus().mode, 'rules')
    const emit = (event) => {
      events.push(event)
      bus.emit('session/event', session, event)
    }
    emit({ type: 'step/start', data: { turn: 1, step: 1 } })
    // 中间旁白 + 工具调用不单独出报告；等最终答复（无工具调用的正文）才触发。
    emit(assistant([textBlock('实时一'), toolCallBlock('c1', 'read_file')]))
    await delay(70)
    assert.equal(manager.overview().reports.length, 0, '工具调用与中间旁白不得单独触发实时报告')
    emit(assistant([textBlock('实时二')]))
    await waitFor(() => manager.overview().reports.length === 1, { label: '去抖后生成首份实时报告' })
    const report = manager.latest({ sessionId: 'sess-live' }).report
    assert.equal(report.trigger, 'realtime')
    assert.equal(report.source, 'rules')
    assert.match(report.text, /实时生成/)
    assert.match(report.text, /实时一/, '本回合中间旁白并入最终报告')
    assert.match(report.text, /实时二/)
    assert.match(report.text, /read_file×1/, '本回合工具活动并入最终报告')
    assert.equal(modelCalls, 0)

    // 只有正常结束的边界不算新进展；异常结束本身就是用户该知道的新进展。
    emit(turnEnd('completed'))
    await delay(80)
    assert.equal(manager.overview().reports.length, 1, '普通回合边界不应触发新报告')
    emit(turnEnd('error', { error: { message: 'provider 500' } }))
    await waitFor(() => manager.overview().reports.length === 2, { label: '异常回合触发实时报告' })
    assert.equal(manager.latest({ sessionId: 'sess-live' }).report.trigger, 'realtime')

    // 关闭后新事件不再触发。
    const off = manager.setRealtimeEnabled(false)
    assert.equal(off.enabled, false)
    emit(assistant([textBlock('关闭后的新进展')]))
    await delay(80)
    assert.equal(manager.overview().reports.length, 2, '关闭实时跟进后不得自动生成')

    // 重新打开时积压的新进展会补排；随后立刻 dispose 必须清掉定时器与监听。
    const on = manager.setRealtimeEnabled(true)
    assert.equal(on.enabled, true)
    emit(assistant([textBlock('dispose 前不得落盘')]))
    await manager.dispose()
    await delay(90)
    assert.equal(manager.overview().reports.length, 2, 'dispose 后定时器不得再触发')
    assert.equal(bus.listeners.get('session/event')?.length ?? 0, 0, 'dispose 必须移除事件监听')
  } finally {
    await manager.dispose()
  }
})

test('realtime：旧开关 timelineReportAuto=false 时初始关闭、可手动打开并持久化；打开时补排积压进展', async () => {
  const bus = captureEvents()
  const events = []
  const session = fakeSession('sess-live-off', events)
  const services = { sessions: { get: () => session, list: () => [session] } }
  const ctx = { on: (name, fn) => bus.on(name, fn), get: (name) => services[name] }
  const storageFile = join(SANDBOX, 'timeline-store', 'live-persist.json')
  const manager = createTimelineReportManager({
    ctx,
    cfg: { timelineReportsEnabled: true, timelineReportAuto: false, timelineRealtimeDebounceMs: 25, timelineReportMode: 'rules' },
    getSelection: () => null,
    storageFile,
  })
  const emit = (event) => {
    events.push(event)
    bus.emit('session/event', session, event)
  }
  try {
    assert.equal(manager.realtimeStatus().enabled, false)
    emit(assistant([textBlock('旧开关关闭期间不该自动总结')]))
    await delay(80)
    assert.equal(manager.overview().reports.length, 0)
    const opened = manager.setRealtimeEnabled(true)
    assert.equal(opened.enabled, true)
    await waitFor(() => manager.overview().reports.length === 1, { label: '打开后补排积压进展' })
    assert.equal(manager.latest({ sessionId: 'sess-live-off' }).report.trigger, 'realtime')
    await manager.flush()
    const stored = JSON.parse(readFileSync(storageFile, 'utf8'))
    assert.equal(stored.realtimeEnabled, true, '开关必须落盘')
  } finally {
    await manager.dispose()
  }
  // 新实例从持久化文件恢复开关状态，即使旧配置本身是关闭的。
  const reopened = createTimelineReportManager({
    ctx,
    cfg: { timelineReportsEnabled: true, timelineReportAuto: false, timelineRealtimeDebounceMs: 25, timelineReportMode: 'rules' },
    getSelection: () => null,
    storageFile,
  })
  try {
    assert.equal(reopened.realtimeStatus().enabled, true)
    reopened.setRealtimeEnabled(false)
    assert.equal(reopened.realtimeStatus().enabled, false)
  } finally {
    await reopened.dispose()
  }
})

test('realtime：正在生成时到达的新进展会排队，生成结束后自动补一份（不丢最新进展）', async () => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  let streams = 0
  const llm = {
    stream() {
      streams += 1
      const first = streams === 1
      return {
        async *[Symbol.asyncIterator]() {
          if (first) await gate
          yield { type: 'text-delta', text: JSON.stringify({ summary: first ? '第一份慢摘要' : '第二份补排摘要', progress: ['已完成'] }) }
        },
      }
    },
  }
  const bus = captureEvents()
  const events = []
  const session = fakeSession('sess-live-queue', events)
  const services = { llm, sessions: { get: () => session, list: () => [session] } }
  const ctx = { on: (name, fn) => bus.on(name, fn), get: (name) => services[name] }
  const manager = createTimelineReportManager({
    ctx,
    cfg: {
      timelineReportsEnabled: true,
      timelineRealtimeEnabled: true,
      timelineRealtimeMode: 'model',
      timelineRealtimeDebounceMs: 20,
      timelineReportMode: 'auto',
    },
    getSelection: () => ({ provider: 'p', model: 'm' }),
    storageFile: join(SANDBOX, 'timeline-store', 'live-queue.json'),
  })
  try {
    events.push(assistant([textBlock('第一段进展')]))
    bus.emit('session/event', session, events[0])
    await waitFor(() => streams >= 1, { label: '首份实时模型摘要开始' })
    assert.equal(manager.realtimeStatus().busy, true)
    events.push(assistant([textBlock('生成期间到达的第二段进展')]))
    bus.emit('session/event', session, events[1])
    assert.ok(manager.realtimeStatus().pending >= 1, '生成期间到达的进展应排队')
    release()
    await waitFor(() => manager.overview().reports.length === 2, { label: '首份完成后补排第二份' })
    assert.equal(streams, 2)
    assert.equal(manager.latest({ sessionId: 'sess-live-queue' }).report.trigger, 'realtime')
    assert.equal(manager.latest({ sessionId: 'sess-live-queue' }).report.source, 'model')
  } finally {
    release()
    await manager.dispose()
  }
})

test('realtime：手动模型生成进行中打开实时开关，积压进展在手动生成结束后由 generate 统一补排', async () => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  let streams = 0
  const llm = {
    stream() {
      streams += 1
      return {
        async *[Symbol.asyncIterator]() {
          await gate
          yield { type: 'text-delta', text: JSON.stringify({ summary: '手动模型摘要', progress: ['手动部分完成'] }) }
        },
      }
    },
  }
  const bus = captureEvents()
  const events = []
  const session = fakeSession('sess-live-manual', events)
  const services = { llm, sessions: { get: () => session, list: () => [session] } }
  const ctx = { on: (name, fn) => bus.on(name, fn), get: (name) => services[name] }
  const manager = createTimelineReportManager({
    ctx,
    cfg: {
      timelineReportsEnabled: true,
      timelineRealtimeEnabled: false,
      timelineRealtimeDebounceMs: 20,
      timelineReportMode: 'auto',
      timelineRealtimeMode: 'rules',
    },
    getSelection: () => ({ provider: 'p', model: 'm' }),
    storageFile: join(SANDBOX, 'timeline-store', 'live-manual-queue.json'),
  })
  try {
    events.push(assistant([textBlock('手动任务第一段')]))
    bus.emit('session/event', session, events[0])
    const manual = manager.generate({ sessionId: 'sess-live-manual', trigger: 'manual' })
    await waitFor(() => streams >= 1, { label: '手动模型生成已开始' })
    events.push(assistant([textBlock('手动生成期间到达的新进展')]))
    bus.emit('session/event', session, events[1])
    const toggled = manager.setRealtimeEnabled(true)
    assert.equal(toggled.enabled, true)
    assert.ok(manager.realtimeStatus().pending >= 1, '生成中打开实时开关应把积压进展排队')
    release()
    const manualResult = await manual
    assert.equal(manualResult.created, true)
    assert.equal(manualResult.report.trigger, 'manual')
    await waitFor(() => manager.overview().reports.length === 2, { label: '手动生成结束后补排实时报告' })
    const reports = manager.overview().reports
    assert.equal(reports[0].trigger, 'realtime')
    assert.equal(reports[0].source, 'rules')
    assert.match(reports[0].text, /手动生成期间到达的新进展/)
    assert.equal(streams, 1, '补排的实时报告默认走规则，不再调用模型')
    assert.equal(manager.realtimeStatus().pending, 0)
  } finally {
    release()
    await manager.dispose()
  }
})

// ------------------------------------------------ 8. 真 apply：HTTP 路由 + bao_report 工具
function mockCtx(services) {
  const tools = []
  const sections = []
  const routes = []
  const disposers = []
  const listeners = new Map()
  return {
    tools,
    sections,
    routes,
    disposers,
    emit(name, ...args) { for (const fn of listeners.get(name) ?? []) fn(...args) },
    ctx: {
      tools: { register(tool) { tools.push(tool); return () => {} } },
      systemPrompt: { section(section) { sections.push(section); return () => {} } },
      webServer: { register(route) { routes.push(route); return () => {} } },
      on(name, fn) {
        const list = listeners.get(name) ?? []
        list.push(fn)
        listeners.set(name, list)
        return () => { listeners.set(name, (listeners.get(name) ?? []).filter((item) => item !== fn)) }
      },
      effect(factory) {
        const dispose = factory()
        disposers.push(typeof dispose === 'function' ? dispose : () => {})
        return () => {}
      },
      logger: { info() {}, warn() {}, error() {}, debug() {} },
      get(name) { return services?.[name] },
    },
  }
}

function callRoute(route, { method = 'GET', query = '', body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? '' : JSON.stringify(body)
    const listeners = {}
    const req = {
      method,
      url: route.path + query,
      socket: { remoteAddress: '127.0.0.1' },
      headers: { host: '127.0.0.1:1', 'content-type': 'application/json' },
      on(event, fn) {
        listeners[event] = fn
        return req
      },
      destroy() {},
    }
    const res = {
      statusCode: 200,
      setHeader() {},
      end(text) {
        try {
          resolve({ status: res.statusCode, body: JSON.parse(String(text ?? '{}')) })
        } catch (error) {
          reject(error)
        }
      },
    }
    Promise.resolve(route.handler(req, res)).catch(reject)
    if (payload !== '') listeners.data?.(Buffer.from(payload, 'utf8'))
    listeners.end?.()
  })
}

test('apply 接入：bao_report 工具生成/列表/最新，HTTP GET/POST 同源可见且方法受控', async () => {
  const events = [
    assistant([textBlock('完成时间线报告模块接入。'), toolCallBlock('c1', 'shell')]),
    toolResult('c1', 'ok'),
    assistant([textBlock('回归测试通过，等待界面验收。')]),
    turnEnd('completed'),
  ]
  const session = fakeSession('sess-http-0001', events)
  let selection = { provider: 'deepseek-official', model: 'deepseek-v4' }
  const services = {
    sessions: {
      get(id) { return id === 'sess-http-0001' ? session : undefined },
      list() { return [session] },
    },
    agentDefaultModel: { currentSelection() { return selection } },
  }
  const mock = mockCtx(services)
  apply(mock.ctx, {
    backend: 'local',
    pollMinutes: 60,
    timelineReportsEnabled: false,
    timelineReportMode: 'rules',
  })
  const tool = mock.tools.find((item) => item.name === 'bao_report')
  const route = mock.routes.find((item) => item.path === '/api/dsh-bao/timeline-reports')
  assert.ok(tool !== undefined, '必须注册 bao_report 工具')
  assert.ok(route !== undefined, '必须注册 /api/dsh-bao/timeline-reports 路由')

  try {
    const initial = await tool.execute({ action: 'list' })
    assert.equal(initial.ok, true)
    assert.match(initial.text, /还没有时间线报告/)

    const generated = await tool.execute({ action: 'generate', sessionId: 'sess-http-0001' })
    assert.equal(generated.ok, true)
    assert.equal(generated.action, 'generate')
    assert.equal(generated.created, true)
    assert.equal(generated.report.source, 'rules')
    assert.match(generated.text, /## 会话时间线报告/)
    assert.match(generated.text, /回归测试通过，等待界面验收/)

    const again = await tool.execute({ action: 'generate', sessionId: 'sess-http-0001' })
    assert.equal(again.created, false)
    assert.match(again.text, /没有新进展/)
    assert.match(again.text, /上一份报告/)

    const forced = await tool.execute({ action: 'generate', sessionId: 'sess-http-0001', force: true })
    assert.equal(forced.created, true)

    const listed = await tool.execute({ action: 'list', limit: 2 })
    assert.equal(listed.reports.length, 2)
    assert.match(listed.text, /会话时间线报告/)

    const latest = await tool.execute({ action: 'latest' })
    assert.equal(latest.report.id, forced.report.id)
    assert.match(latest.text, /## 会话时间线报告/)
    await assert.rejects(() => tool.execute({ action: 'bogus' }), /未知 action/)

    const getRes = await callRoute(route, { method: 'GET', query: '?limit=2' })
    assert.equal(getRes.status, 200)
    assert.equal(getRes.body.ok, true)
    assert.equal(getRes.body.reports.length, 2)
    assert.equal(getRes.body.latest.id, forced.report.id)
    assert.equal(getRes.body.realtime.enabled, false)

    const latestRes = await callRoute(route, { method: 'POST', body: { action: 'latest', sessionId: 'sess-http-0001' } })
    assert.equal(latestRes.status, 200)
    assert.equal(latestRes.body.action, 'latest')
    assert.equal(latestRes.body.report.id, forced.report.id)

    const postRes = await callRoute(route, { method: 'POST', body: { action: 'generate', sessionId: 'sess-http-0001', force: true } })
    assert.equal(postRes.status, 200)
    assert.equal(postRes.body.ok, true)
    assert.equal(postRes.body.created, true)
    assert.equal(postRes.body.action, 'generate')

    const badAction = await callRoute(route, { method: 'POST', body: { action: 'list' } })
    assert.equal(badAction.status, 400)
    assert.equal(badAction.body.ok, false)

    const badMethod = await callRoute(route, { method: 'PUT' })
    assert.equal(badMethod.status, 405)

    const badRealtime = await callRoute(route, { method: 'POST', body: { action: 'realtime' } })
    assert.equal(badRealtime.status, 400)
    assert.match(badRealtime.body.error, /布尔值 enabled/)
    const onRes = await callRoute(route, { method: 'POST', body: { action: 'realtime', enabled: true } })
    assert.equal(onRes.status, 200)
    assert.equal(onRes.body.action, 'realtime')
    assert.equal(onRes.body.realtime.enabled, true)
    assert.equal(onRes.body.realtime.mode, 'rules')
    const onGet = await callRoute(route, { method: 'GET' })
    assert.equal(onGet.body.realtime.enabled, true)
    const offRes = await callRoute(route, { method: 'POST', body: { action: 'realtime', enabled: false } })
    assert.equal(offRes.status, 200)
    assert.equal(offRes.body.realtime.enabled, false)

    const missing = await callRoute(route, { method: 'POST', body: { action: 'generate', sessionId: 'sess-nope' } })
    assert.equal(missing.status, 400)
    assert.equal(missing.body.ok, false)
    assert.match(missing.body.error, /没找到会话/)
  } finally {
    for (const dispose of mock.disposers) await dispose()
  }
})

test('apply 接入：session/event 真事件到达后 bao_report 不传 sessionId 也能取最近活跃会话', async () => {
  const session = fakeSession('sess-live-0001', [])
  const services = {
    sessions: { get(id) { return id === session.id ? session : undefined }, list() { return [session] } },
    agentDefaultModel: { currentSelection() { return {} } },
  }
  const mock = mockCtx(services)
  apply(mock.ctx, { backend: 'local', pollMinutes: 60, timelineReportsEnabled: false, timelineReportMode: 'rules' })
  const tool = mock.tools.find((item) => item.name === 'bao_report')
  try {
    const event = assistant([textBlock('实时事件推进了这一步。')])
    session.snapshotEvents = () => [event]
    mock.emit('session/event', session, event)
    const result = await tool.execute({ action: 'generate' })
    assert.equal(result.created, true)
    assert.equal(result.report.sessionId, 'sess-live-0001')
    assert.match(result.report.text, /实时事件推进了这一步/)
    const summary = result.session
    assert.equal(summary.cwd, 'E:\\work\\demo')
  } finally {
    for (const dispose of mock.disposers) await dispose()
    rmSync(SANDBOX, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})
