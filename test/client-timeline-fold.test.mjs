import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

class FakeElement {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase()
    this.className = ''
    this.children = []
    this.attrs = {}
    this.events = {}
    this.style = {}
    this.textContent = ''
    this.disabled = false
    this.open = false
  }
  setAttribute(key, value) { this.attrs[key] = String(value) }
  getAttribute(key) { return Object.prototype.hasOwnProperty.call(this.attrs, key) ? this.attrs[key] : null }
  append(...nodes) { this.children.push(...nodes) }
  replaceChildren(...nodes) { this.children = [...nodes] }
  addEventListener(type, fn) { (this.events[type] ??= []).push(fn) }
  click() { emit(this, 'click') }
}

function loadClient() {
  let definition = null
  const document = { createElement: (tag) => new FakeElement(tag) }
  const window = { __ModuleLoader__: { load(def) { definition = def } } }
  vm.runInNewContext(source, { window, document, console, Date, Intl, setTimeout, clearTimeout }, { filename: 'lib/client.js' })
  assert.ok(definition, 'client.js 应注册模块')
  return definition.factory(() => ({}))
}

function emit(node, type, extra = {}) {
  for (const fn of node.events[type] ?? []) fn({ stopPropagation() {}, preventDefault() {}, ...extra })
}

function descendants(node, out = []) {
  for (const child of node.children ?? []) {
    if (child !== null && typeof child === 'object') {
      out.push(child)
      descendants(child, out)
    }
  }
  return out
}

function allText(node) {
  const parts = []
  if (typeof node.textContent === 'string' && node.textContent !== '') parts.push(node.textContent)
  for (const child of node.children ?? []) parts.push(allText(child))
  return parts.join(' ')
}

function buttonByText(root, text) {
  return descendants(root).find((node) => node.tagName === 'BUTTON' && node.textContent === text)
}

const ANCHOR = Date.parse('2026-12-17T12:00:00.000Z')
const HOUR = 60 * 60 * 1000
const MINUTE = 60 * 1000

function reportAt(id, at, extra = {}) {
  return {
    id,
    sessionId: 'session-a',
    title: '报告-' + id,
    summary: '摘要-' + id,
    progress: ['进展-' + id],
    nextSteps: ['下一步-' + id],
    text: '完整报告-' + id,
    source: 'rules',
    trigger: 'realtime',
    generatedAt: typeof at === 'number' ? new Date(at).toISOString() : at,
    ...extra,
  }
}

test('时间线分段：按有效生成时间倒序，仅间隔超过 2 小时才生成空档，不伪造无效时间', () => {
  const client = loadClient()
  const input = [
    { id: 'bad', generatedAt: 'not-a-date' },
    reportAt('e3', ANCHOR - 5 * HOUR),
    reportAt('e1', ANCHOR),
    null,
    { id: 'missing' },
    reportAt('e4', ANCHOR - 7 * HOUR),
    reportAt('e5', ANCHOR - 8 * HOUR - 59 * MINUTE),
    reportAt('e2', ANCHOR - 2 * HOUR),
    reportAt('e6', ANCHOR - 15 * HOUR),
  ]
  const beforeIds = input.filter((item) => item !== null).map((item) => item.id)
  const segments = client.__test.buildTimelineSegments(input)

  assert.deepEqual(
    Array.from(segments, (segment) => segment.type === 'gap' ? 'gap' : segment.key),
    ['report:e1', 'report:e2', 'gap', 'report:e3', 'report:e4', 'report:e5', 'gap', 'report:e6', 'report:bad', 'report:missing'],
  )
  const firstGap = segments[2]
  assert.equal(firstGap.key, 'gap:' + (ANCHOR - 5 * HOUR) + ':' + (ANCHOR - 2 * HOUR))
  assert.equal(firstGap.from, ANCHOR - 5 * HOUR)
  assert.equal(firstGap.to, ANCHOR - 2 * HOUR)
  assert.equal(firstGap.durationMs, 3 * HOUR)
  const secondGap = segments[6]
  assert.equal(secondGap.from, ANCHOR - 15 * HOUR)
  assert.equal(secondGap.to, ANCHOR - 8 * HOUR - 59 * MINUTE)
  assert.equal(secondGap.durationMs, 6 * HOUR + MINUTE)
  // 正好 2 小时（e1→e2、e3→e4）与不满 2 小时（e4→e5）都不生成空档。
  assert.equal(segments.filter((segment) => segment.type === 'gap').length, 2)
  // 无效/缺失生成时间保留为无时间事件，排在有效时间事件之后，不编造 at。
  assert.equal(segments.find((segment) => segment.key === 'report:bad').at, null)
  assert.equal(segments.find((segment) => segment.key === 'report:missing').at, null)
  assert.equal(segments.find((segment) => segment.key === 'report:e2').report, input[7])
  // 只额外产生分段对象，不改输入顺序和报告对象。
  assert.deepEqual(input.filter((item) => item !== null).map((item) => item.id), beforeIds)
  assert.deepEqual(Array.from(client.__test.buildTimelineSegments(null)), [])
  assert.equal(client.__test.formatElapsed(59 * 1000), '59 秒')
  assert.equal(client.__test.formatElapsed(60 * 1000), '1 分')
  assert.equal(client.__test.formatElapsed((2 * 60 + 12) * 60 * 1000), '2 小时 12 分')
})

test('时间线空档：默认折叠为窄条，摘要显示时长与起止时间，展开状态跨重渲染保留', () => {
  const client = loadClient()
  const { renderTimelineGap } = client.__test
  const gap = {
    type: 'gap',
    key: 'gap:test',
    from: ANCHOR - 2 * HOUR,
    to: ANCHOR,
    durationMs: 2 * HOUR,
  }
  const details = renderTimelineGap(gap)
  assert.equal(details.tagName, 'DETAILS')
  assert.equal(details.className, 'dshb-timelineGap')
  assert.equal(details.open, false)
  assert.equal(details.getAttribute('data-dshb-detail-key'), 'gap:test')
  assert.equal(details.children.length, 2)
  assert.equal(details.children[0].tagName, 'SUMMARY')
  const when = (value) => new Date(value).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
  assert.equal(details.children[0].textContent, '空档 2 小时 0 分 · ' + when(gap.from) + ' → ' + when(gap.to))
  assert.equal(details.children[1].className, 'dshb-timelineGapBody')
  assert.match(details.children[1].textContent, /没有生成时间线报告/)
  assert.match(details.children[1].textContent, /不代表会话期间没有活动/)

  details.open = true
  emit(details, 'toggle')
  assert.equal(renderTimelineGap(gap).open, true, '重渲染后展开的空档应保持展开')
  details.open = false
  emit(details, 'toggle')
  assert.equal(renderTimelineGap(gap).open, false, '收起状态也应同步回重渲染')
})

test('时间线面板：前 3 个事件及空档正常展开，更早的报告与空档折叠；随机刷新保留展开状态和原操作', () => {
  const client = loadClient()
  const { state, renderTimelineSection } = client.__test
  state.timelineReports = [
    reportAt('r6', ANCHOR),
    reportAt('r5', ANCHOR - 3 * HOUR),
    reportAt('r4', ANCHOR - 3 * HOUR - 10 * MINUTE),
    reportAt('r3', ANCHOR - 6 * HOUR),
    reportAt('r2', ANCHOR - 6 * HOUR - 10 * MINUTE),
    reportAt('r1', ANCHOR - 12 * HOUR),
  ]
  state.timelineSessions = [
    { sessionId: 'session-a', title: '活跃会话-A', newEvents: 2, eventCount: 10, lastActivityAt: new Date(ANCHOR).toISOString() },
  ]
  state.timelineRealtime = { enabled: true, busy: false, pending: 0 }
  state.timelineRealtimeToggling = false
  state.timelineLoading = false
  state.timelineGenerating = ''
  state.timelineError = ''

  const section = renderTimelineSection()
  const text = allText(section)
  assert.match(text, /每份报告按生成时间视作一个节点/)
  assert.match(text, /不代表没有会话活动/)
  assert.ok(buttonByText(section, '● 实时跟进：开'), '保留实时跟进开关')
  assert.ok(buttonByText(section, '刷新时间线'), '保留刷新按钮')
  assert.ok(buttonByText(section, '总结最近活跃会话'), '保留手动总结按钮')
  assert.match(text, /活跃会话-A/)
  assert.ok(buttonByText(section, '总结这个会话'), '有新进展的会话仍可单独总结')
  const realtimeButton = buttonByText(section, '● 实时跟进：开')
  assert.equal(realtimeButton.getAttribute('aria-pressed'), 'true')
  assert.equal(realtimeButton.disabled, false)
  assert.match(realtimeButton.title, /事件驱动/)

  const track = descendants(section).find((node) => node.className === 'dshb-timelineTrack')
  assert.ok(track, '应有时间线容器')
  assert.equal(track.children.length, 5)
  assert.equal(track.children[0].className, 'dshb-card dshb-timelineReport')
  assert.equal(track.children[1].className, 'dshb-timelineGap')
  assert.equal(track.children[1].open, false)
  assert.match(allText(track.children[1]), /空档 3 小时 0 分/)
  assert.equal(track.children[2].className, 'dshb-card dshb-timelineReport')
  assert.equal(track.children[3].className, 'dshb-card dshb-timelineReport')
  assert.match(allText(track.children[0]), /报告-r6/)
  assert.match(allText(track.children[2]), /报告-r5/)
  assert.match(allText(track.children[3]), /报告-r4/)
  assert.equal(track.children[4].tagName, 'DETAILS')
  assert.equal(track.children[4].className, 'dshb-timelineOlder')
  assert.equal(track.children[4].open, false)
  assert.equal(track.children[4].children[0].textContent, '展开更早的 3 份报告（含空档）')
  const olderList = track.children[4].children[1]
  assert.equal(olderList.className, 'dshb-timelineOlderList')
  assert.deepEqual(olderList.children.map((node) => node.className), [
    'dshb-timelineGap',
    'dshb-card dshb-timelineReport',
    'dshb-card dshb-timelineReport',
    'dshb-timelineGap',
    'dshb-card dshb-timelineReport',
  ])
  assert.match(allText(olderList.children[0]), /空档 2 小时 50 分/)
  assert.match(allText(olderList.children[1]), /报告-r3/)
  assert.match(allText(olderList.children[2]), /报告-r2/)
  assert.match(allText(olderList.children[3]), /空档 5 小时 50 分/)
  assert.match(allText(olderList.children[4]), /报告-r1/)
  assert.doesNotMatch(allText(olderList), /报告-r4/)

  // 每份事件卡完整展开入口仍在；更早的报告与空档展开后跨重渲染保留。
  const fullDetails = descendants(track.children[0]).find((node) => node.className === 'dshb-timelineDetails')
  assert.ok(fullDetails)
  assert.equal(fullDetails.children[0].textContent, '展开完整报告')
  assert.equal(fullDetails.children[1].textContent, '完整报告-r6')
  const older = track.children[4]
  older.open = true
  emit(older, 'toggle')
  const primaryGap = track.children[1]
  primaryGap.open = true
  emit(primaryGap, 'toggle')

  const refreshed = renderTimelineSection()
  const refreshedTrack = descendants(refreshed).find((node) => node.className === 'dshb-timelineTrack')
  assert.equal(refreshedTrack.children[4].open, true, '更早报告折叠区的展开状态刷新后保留')
  assert.equal(refreshedTrack.children[1].open, true, '当前可见空档的展开状态刷新后保留')
  assert.equal(refreshedTrack.children.length, 5)
})

test('时间线面板：少于等于 3 个事件不出现更早折叠区；无报告时保留空态与操作', () => {
  const client = loadClient()
  const { state, renderTimelineSection } = client.__test
  state.timelineSessions = []
  state.timelineRealtime = { enabled: false, busy: false, pending: 0 }
  state.timelineRealtimeToggling = false
  state.timelineLoading = false
  state.timelineGenerating = ''
  state.timelineError = ''
  state.timelineReports = [
    reportAt('only-3', ANCHOR),
    reportAt('only-2', ANCHOR - HOUR),
    reportAt('only-1', ANCHOR - 2 * HOUR),
  ]
  const section = renderTimelineSection()
  const track = descendants(section).find((node) => node.className === 'dshb-timelineTrack')
  assert.equal(track.children.length, 3)
  assert.equal(descendants(section).some((node) => node.className === 'dshb-timelineOlder'), false)
  assert.equal(buttonByText(section, '○ 实时跟进：关').getAttribute('aria-pressed'), 'false')

  state.timelineReports = []
  const empty = renderTimelineSection()
  assert.equal(descendants(empty).some((node) => node.className === 'dshb-timelineTrack'), false)
  assert.match(allText(empty), /还没有时间线报告/)
  assert.ok(buttonByText(empty, '刷新时间线'))
  assert.ok(buttonByText(empty, '○ 实时跟进：关'))
})
