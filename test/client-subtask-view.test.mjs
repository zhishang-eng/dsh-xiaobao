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
    this.value = ''
  }
  setAttribute(key, value) { this.attrs[key] = String(value) }
  getAttribute(key) { return Object.prototype.hasOwnProperty.call(this.attrs, key) ? this.attrs[key] : null }
  append(...nodes) { this.children.push(...nodes) }
  replaceChildren(...nodes) { this.children = [...nodes] }
  addEventListener(type, fn) { (this.events[type] ??= []).push(fn) }
  click() {
    for (const fn of this.events.click ?? []) fn({ stopPropagation() {}, preventDefault() {} })
  }
}

function loadClient() {
  let definition = null
  const document = { createElement: (tag) => new FakeElement(tag) }
  const window = { __ModuleLoader__: { load(def) { definition = def } } }
  vm.runInNewContext(source, { window, document, console, Date, Intl, setTimeout, clearTimeout }, { filename: 'lib/client.js' })
  assert.ok(definition, 'client.js 应注册模块')
  return definition.factory(() => ({}))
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

function cardByTitle(root, title) {
  return descendants(root).find((node) => node.className === 'dshb-card dshb-subtask' && allText(node).includes(title))
}

function runs() {
  return [
    { runId: 'run-1', status: 'running', taskIdentifier: 'LOCAL-1', taskTitle: '正在跑的新任务', createdAt: '2026-12-17T10:00:00.000Z', attempt: 1 },
    { runId: 'run-2', status: 'passed', taskIdentifier: 'LOCAL-2', taskTitle: '已通过的旧任务', createdAt: '2026-12-17T10:01:00.000Z', attempt: 1, canRerun: true },
    { runId: 'run-3', status: 'accepted', taskIdentifier: 'LOCAL-3', taskTitle: '已验收的旧任务', createdAt: '2026-12-17T10:02:00.000Z', attempt: 1 },
    { runId: 'run-4', status: 'failed', taskIdentifier: 'LOCAL-4', taskTitle: '失败需处理的任务', createdAt: '2026-12-17T10:03:00.000Z', attempt: 1, error: 'boom' },
    { runId: 'run-5', status: 'awaiting_review', taskIdentifier: 'LOCAL-5', taskTitle: '等审核的任务', createdAt: '2026-12-17T10:04:00.000Z', attempt: 1 },
    { runId: 'run-6', status: 'interrupted', taskIdentifier: 'LOCAL-6', taskTitle: '中断需处理的任务', createdAt: '2026-12-17T10:05:00.000Z', attempt: 1 },
    { runId: 'run-7', status: 'mystery', taskIdentifier: 'LOCAL-7', taskTitle: '未知状态不展示', createdAt: '2026-12-17T10:06:00.000Z', attempt: 1 },
    null,
  ]
}

test('客户端：partitionSubtasks 将已通过/已验收拆出，主区保留需处理记录并排序', () => {
  const client = loadClient()
  const { main, passed } = client.__test.partitionSubtasks(runs())
  assert.deepEqual(main.map((run) => run.status), ['interrupted', 'awaiting_review', 'failed', 'running'])
  assert.deepEqual(passed.map((run) => run.status), ['accepted', 'passed'])
})

test('客户端：主面板子任务区不出现已通过卡片，已通过按钮进入独立页并可返回', () => {
  const client = loadClient()
  const { state, renderSubtaskSection, renderPassedSubtaskPage, renderPanelInner } = client.__test
  state.subtasks = runs()
  state.subtaskPage = 'main'

  const section = renderSubtaskSection()
  const sectionText = allText(section)
  assert.match(sectionText, /待处理的子任务（4）/)
  assert.match(sectionText, /已通过 2/)
  assert.match(sectionText, /正在跑的新任务/)
  assert.match(sectionText, /失败需处理的任务/)
  assert.doesNotMatch(sectionText, /已通过的旧任务/)
  assert.doesNotMatch(sectionText, /已验收的旧任务/)
  assert.equal(descendants(section).filter((node) => node.className === 'dshb-card dshb-subtask').length, 4)
  assert.equal(buttonByText(cardByTitle(section, '正在跑的新任务'), '删除'), undefined, '执行中的子任务不能删除')
  assert.ok(buttonByText(cardByTitle(section, '失败需处理的任务'), '删除'), '待处理/失败记录应可删除')
  assert.ok(buttonByText(cardByTitle(section, '等审核的任务'), '删除'), '等待审核的旧记录应可删除')

  const sectionButton = buttonByText(section, '已通过 2')
  assert.ok(sectionButton, '主区应有「已通过 2」按钮')
  sectionButton.click()
  assert.equal(state.subtaskPage, 'passed')

  const passedText = allText(renderPassedSubtaskPage())
  assert.match(passedText, /已通过的子任务（2）/)
  assert.match(passedText, /已通过的旧任务/)
  assert.match(passedText, /已验收的旧任务/)
  assert.doesNotMatch(passedText, /正在跑的新任务/)
  const passedPage = renderPassedSubtaskPage()
  assert.ok(buttonByText(passedPage, '重跑'), '独立页保留可用操作')
  assert.ok(buttonByText(cardByTitle(passedPage, '已通过的旧任务'), '删除'), '已通过记录可删除')
  assert.ok(buttonByText(cardByTitle(passedPage, '已验收的旧任务'), '删除'), '已验收记录也可删除')
  assert.equal(descendants(passedPage).filter((node) => node.tagName === 'BUTTON' && node.textContent === '删除').length, 2)
})

test('客户端：只有已通过记录时仍保留入口；面板独立页有返回按钮并回到主面板', () => {
  const client = loadClient()
  const { state, renderPanelInner } = client.__test
  state.open = true
  state.triage = null
  state.loading = false
  state.subtasks = runs().filter((run) => run !== null && ['passed', 'accepted'].includes(run.status))
  state.subtaskPage = 'main'

  const container = new FakeElement('div')
  renderPanelInner(container)
  const mainText = allText(container)
  assert.match(mainText, /待处理的子任务（0）/)
  assert.match(mainText, /没有进行中或待处理的子任务/)
  const passedButton = buttonByText(container, '已通过 2')
  assert.ok(passedButton)
  passedButton.click()
  assert.equal(state.subtaskPage, 'passed')

  renderPanelInner(container)
  const pageText = allText(container)
  assert.match(pageText, /已通过的子任务（2）/)
  assert.match(pageText, /已通过的旧任务/)
  assert.doesNotMatch(pageText, /交办一件事/)
  assert.doesNotMatch(pageText, /会话时间线/)
  const backButton = buttonByText(container, '← 返回小宝')
  assert.ok(backButton, '独立页应有返回按钮')
  backButton.click()
  assert.equal(state.subtaskPage, 'main')
})
