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

function loadClient(fetchImpl) {
  let definition = null
  const document = { createElement: (tag) => new FakeElement(tag) }
  const window = { __ModuleLoader__: { load(def) { definition = def } } }
  const unrefTimeout = (fn, ms) => {
    const timer = setTimeout(fn, ms)
    timer.unref?.()
    return timer
  }
  const sandbox = {
    window,
    document,
    console,
    Date,
    Intl,
    setTimeout: unrefTimeout,
    clearTimeout,
    AbortSignal,
  }
  if (fetchImpl !== undefined) sandbox.fetch = fetchImpl
  vm.runInNewContext(source, sandbox, { filename: 'lib/client.js' })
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

function pickerOf(root) {
  return descendants(root).find((node) => node.tagName === 'DETAILS' && node.className.includes('dshb-picker'))
}

function optionsOf(root) {
  return descendants(root).filter((node) => node.tagName === 'BUTTON' && node.className.split(' ').includes('dshb-option'))
}

function pickerInput(root) {
  return descendants(root).find((node) => node.tagName === 'INPUT' && node.getAttribute('data-dshb-field') === 'pickerText')
}

function typeInto(input, value) {
  input.value = value
  for (const fn of input.events.input ?? []) fn({})
}

function fixtureTriage() {
  const first = {
    kind: 'todo', taskId: 't-a', identifier: 'LOCAL-1', title: '修复登录筛选', status: 'todo',
    projectName: '宝', reason: '普通待办', ageText: '2 天前',
  }
  const second = {
    kind: 'waiting', taskId: 't-b', identifier: 'LOCAL-2', title: '确认费用方案', status: 'in_review',
    projectName: '财务', reason: '等你审核交付', ageText: '3 小时前',
  }
  return {
    summary: '等你拍板 1 件 · 该做 2 件',
    focus: [first],
    attention: [
      second,
      first,
      { kind: 'risk', taskId: 't-done', identifier: 'LOCAL-8', title: '已完成的不算', status: 'done', projectName: '宝', reason: '已完成' },
      { kind: 'todo', taskId: 't-c', identifier: 'LOCAL-3', title: '登录筛选回归测试', status: 'todo', projectName: '宝', reason: '普通待办' },
      { kind: 'risk', taskId: 't-cancel', identifier: 'LOCAL-9', title: '取消的不算', status: 'canceled', projectName: '宝', reason: '已取消' },
    ],
    todos: [
      first,
      { kind: 'todo', taskId: 't-c', identifier: 'LOCAL-3', title: '登录筛选回归测试', status: 'todo', projectName: '宝', reason: '普通待办' },
      { kind: 'todo', taskId: 't-e', identifier: 'LOCAL-5', title: '更新说明', status: 'todo', projectName: '宝', reason: '普通待办' },
    ],
    counts: { todos: 3 },
    byProject: [],
    risks: [],
  }
}

function jsonResponse(data, responseOk = true) {
  return { ok: responseOk, status: responseOk ? 200 : 500, async json() { return data } }
}

function ids(items) {
  return Array.from(items, (item) => item.taskId)
}

async function waitFor(check, label, timeoutMs = 1000) {
  const started = Date.now()
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error('等待超时：' + label)
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

test('客户端：选任务候选去重、排除已结束任务，卡号/标题匹配区分精确与多处命中', () => {
  const client = loadClient()
  const { taskPickerCandidates, matchPickerTasks } = client.__test
  const triage = fixtureTriage()

  assert.deepEqual(ids(taskPickerCandidates(triage)), ['t-a', 't-b', 't-c', 't-e'])
  assert.deepEqual(ids(matchPickerTasks(' local-2 ', triage)), ['t-b'])
  assert.deepEqual(ids(matchPickerTasks('确认费用方案', triage)), ['t-b'])
  assert.deepEqual(ids(matchPickerTasks('登录筛选', triage)), ['t-a', 't-c'])
  assert.deepEqual(ids(matchPickerTasks('不存在的任务', triage)), [])
  assert.deepEqual(ids(matchPickerTasks('   ', triage)), [])
  assert.deepEqual(ids(matchPickerTasks('LOCAL-8', triage)), [], '已完成任务不可再选')

  const exactTitle = {
    ...triage,
    attention: [
      { taskId: 't-short', identifier: 'LOCAL-10', title: '登录', status: 'todo' },
      { taskId: 't-long', identifier: 'LOCAL-11', title: '登录筛选修复', status: 'todo' },
    ],
    todos: [],
    focus: [],
  }
  assert.deepEqual(ids(matchPickerTasks('登录', exactTitle)), ['t-short'], '标题精确优先于包含')
})

test('客户端：面板先展示「选任务」折叠区，展开后直接列候选；点选后展示任务动作并可取消', () => {
  const client = loadClient()
  const { state, renderPanelInner } = client.__test
  state.open = true
  state.triage = fixtureTriage()
  state.subtasks = []
  state.created = null
  state.subtaskPage = 'main'
  state.timelineReports = []
  state.pickerText = ''
  state.pickerMessage = ''
  state.pickerPending = ''
  state.pickedTaskId = ''
  const container = new FakeElement('div')
  renderPanelInner(container)

  const text = allText(container)
  assert.ok(text.indexOf('选任务 · 点选候选 / 手写卡号、标题或新任务') >= 0, '选任务区应出现在面板里')
  assert.ok(text.indexOf('选任务 ·') < text.indexOf('交办一件事'), '选任务折叠区在交办之前，打开面板就能看到入口')
  const picker = pickerOf(container)
  assert.ok(picker)
  assert.equal(picker.getAttribute('data-dshb-detail-key'), 'task-picker')
  assert.match(allText(picker), /共 4 张待选/)
  const options = optionsOf(container)
  assert.equal(options.length, 4)
  assert.match(allText(options[0]), /LOCAL-1/)
  assert.match(allText(options[0]), /修复登录筛选/)
  assert.match(allText(options[0]), /宝 +待开工/)
  assert.match(allText(options[0]), /普通待办/)
  assert.doesNotMatch(allText(picker), /已完成的不算|取消的不算/)
  assert.equal(options[0].getAttribute('aria-pressed'), 'false')

  options[0].click()
  assert.equal(state.pickedTaskId, 't-a')
  assert.equal(state.pickerText, 'LOCAL-1')
  renderPanelInner(container)
  let picked = descendants(container).find((node) => node.className === 'dshb-pickerPicked')
  assert.ok(picked, '点选候选后应展示已选任务')
  assert.match(allText(picked), /已选 +LOCAL-1/)
  assert.match(allText(picked), /修复登录筛选/)
  assert.match(allText(picked), /普通待办/)
  assert.ok(buttonByText(picked, '开始'))
  assert.ok(buttonByText(picked, '派小宝干'))
  assert.ok(buttonByText(picked, '搁置'))
  assert.equal(optionsOf(container)[0].getAttribute('aria-pressed'), 'true')
  assert.equal(optionsOf(container)[1].getAttribute('aria-pressed'), 'false')

  optionsOf(container)[1].click()
  assert.equal(state.pickedTaskId, 't-b')
  assert.equal(state.pickerText, 'LOCAL-2')
  renderPanelInner(container)
  picked = descendants(container).find((node) => node.className === 'dshb-pickerPicked')
  assert.match(allText(picked), /确认费用方案/)
  assert.ok(buttonByText(picked, '完成'))

  buttonByText(picked, '取消选择').click()
  assert.equal(state.pickedTaskId, '')
  assert.equal(state.pickerText, '')
  renderPanelInner(container)
  assert.equal(descendants(container).find((node) => node.className === 'dshb-pickerPicked'), undefined)
})

test('客户端：手写卡号/标题可选中；多处命中列出候选，空输入只提示不建卡', () => {
  const client = loadClient(async () => { throw new Error('这些交互不应该发网络请求') })
  const { state, renderPanelInner } = client.__test
  state.open = true
  state.triage = fixtureTriage()
  state.subtasks = []
  state.created = null
  state.timelineReports = []
  state.pickerText = ''
  state.pickerMessage = ''
  state.pickerPending = ''
  state.pickedTaskId = ''
  const container = new FakeElement('div')
  renderPanelInner(container)
  let input = pickerInput(container)
  assert.ok(input)
  assert.match(input.placeholder, /手写卡号 \/ 标题/)
  const submit = buttonByText(container, '选定 / 交办')
  assert.ok(submit)

  typeInto(input, 'local-3')
  submit.click()
  assert.equal(state.pickedTaskId, 't-c')
  assert.equal(state.pickerText, 'LOCAL-3')
  renderPanelInner(container)
  assert.match(allText(descendants(container).find((node) => node.className === 'dshb-pickerPicked')), /登录筛选回归测试/)

  input = pickerInput(container)
  typeInto(input, '登录筛选')
  buttonByText(container, '选定 / 交办').click()
  assert.equal(state.pickedTaskId, '')
  assert.equal(state.pickerPending, '')
  assert.match(state.pickerMessage, /找到 2 张匹配的任务/)
  assert.match(state.pickerMessage, /LOCAL-1/)
  assert.match(state.pickerMessage, /LOCAL-3/)
  renderPanelInner(container)
  assert.match(allText(container), /请直接点候选/)
  assert.equal(descendants(container).find((node) => node.className === 'dshb-pickerPicked'), undefined)

  input = pickerInput(container)
  typeInto(input, '   ')
  buttonByText(container, '选定 / 交办').click()
  assert.match(state.pickerMessage, /先点一张候选/)
  assert.equal(state.pickerPending, '')
})

test('客户端：选中的任务可直接开始，动作写回对应任务卡并刷新分诊', async () => {
  const calls = []
  const client = loadClient(async (url, init) => {
    calls.push({ url: String(url), init })
    if (String(url).startsWith('/api/dsh-bao/action')) return jsonResponse({ ok: true })
    if (String(url).startsWith('/api/dsh-bao/triage')) return jsonResponse({ ok: true, triage: fixtureTriage(), subtasks: [] })
    throw new Error('unexpected ' + url)
  })
  const { state, renderPanelInner } = client.__test
  state.open = true
  state.triage = fixtureTriage()
  state.subtasks = []
  state.created = null
  state.timelineReports = []
  state.pickedTaskId = ''
  const container = new FakeElement('div')
  renderPanelInner(container)
  optionsOf(container)[0].click()
  renderPanelInner(container)
  const picked = descendants(container).find((node) => node.className === 'dshb-pickerPicked')
  buttonByText(picked, '开始').click()
  await waitFor(() => calls.some((call) => call.url.startsWith('/api/dsh-bao/triage')), '刷新分诊')
  const action = calls.find((call) => call.url.startsWith('/api/dsh-bao/action'))
  assert.ok(action)
  assert.equal(action.init.method, 'POST')
  assert.deepEqual(JSON.parse(action.init.body), { id: 't-a', action: 'status', status: 'in_progress' })
  assert.equal(state.actionId, '')
  assert.match(state.toast, /已开始 LOCAL-1/)
})

test('客户端：没找到已有任务时先确认；作为新任务交办会走深化接口并保留原有草稿', async () => {
  const calls = []
  const createdTask = { id: 'new-id', identifier: 'LOCAL-20', title: '给报价页加一个重置按钮', projectName: '宝' }
  const client = loadClient(async (url, init) => {
    const parsed = { url: String(url), init, body: init.body === undefined ? undefined : JSON.parse(init.body) }
    calls.push(parsed)
    if (parsed.url.startsWith('/api/dsh-bao/intake')) {
      return jsonResponse({
        ok: true,
        created: true,
        task: createdTask,
        brief: { source: 'model', model: 'test-model', lane: 'A', goal: '报价页能一键重置', briefText: '六段稿' },
      })
    }
    if (parsed.url.startsWith('/api/dsh-bao/triage')) {
      return jsonResponse({ ok: true, triage: fixtureTriage(), subtasks: [] })
    }
    throw new Error('unexpected ' + parsed.url)
  })
  const { state, renderPanelInner } = client.__test
  state.open = true
  state.triage = fixtureTriage()
  state.subtasks = []
  state.created = null
  state.timelineReports = []
  state.draft = '保留的旧草稿'
  state.acceptance = '保留的旧验收'
  state.projectId = 'proj-bao'
  state.pickerText = ''
  state.pickerMessage = ''
  state.pickerPending = ''
  state.pickedTaskId = ''
  const container = new FakeElement('div')
  renderPanelInner(container)

  typeInto(pickerInput(container), '给报价页加一个重置按钮')
  buttonByText(container, '选定 / 交办').click()
  assert.equal(state.pickerPending, '给报价页加一个重置按钮')
  assert.equal(state.pickedTaskId, '')
  assert.equal(calls.length, 0, '没确认前不能自动建卡')
  renderPanelInner(container)
  const pending = descendants(container).find((node) => node.className === 'dshb-pickerPending')
  assert.ok(pending)
  assert.match(allText(pending), /没有找到匹配的已有任务/)
  assert.match(allText(pending), /作为新任务交办/)
  assert.match(allText(pending), /自动深化/)
  const create = buttonByText(pending, '作为新任务交办')
  assert.ok(create)

  create.click()
  await waitFor(() => !state.busy && calls.filter((call) => call.url.startsWith('/api/dsh-bao/triage')).length > 0, '交办并刷新分诊')
  const intake = calls.find((call) => call.url.startsWith('/api/dsh-bao/intake'))
  assert.ok(intake)
  assert.equal(intake.init.method, 'POST')
  assert.deepEqual(intake.body, { request: '给报价页加一个重置按钮', project: 'proj-bao' })
  assert.equal(state.created.task.identifier, 'LOCAL-20')
  assert.equal(state.brief.goal, '报价页能一键重置')
  assert.equal(state.pickerPending, '')
  assert.equal(state.pickerText, '')
  assert.equal(state.pickedTaskId, '')
  assert.equal(state.pickerMessage, '')
  assert.equal(state.draft, '保留的旧草稿', '从选任务新建不应清掉交办草稿')
  assert.equal(state.acceptance, '保留的旧验收')
  assert.equal(state.message, '')
  assert.match(state.toast, /已交办 LOCAL-20/)
  renderPanelInner(container)
  assert.equal(descendants(container).find((node) => node.className === 'dshb-pickerPending'), undefined)
})

test('客户端：作为新任务交办失败时给出错误且保留待交办文本，不建重复卡', async () => {
  let intakeCalls = 0
  const client = loadClient(async (url) => {
    if (String(url).startsWith('/api/dsh-bao/intake')) {
      intakeCalls += 1
      return jsonResponse({ ok: false, error: '看板写不进' })
    }
    throw new Error('unexpected ' + url)
  })
  const { state, renderPanelInner } = client.__test
  state.open = true
  state.triage = fixtureTriage()
  state.subtasks = []
  state.timelineReports = []
  state.draft = '保留的旧草稿'
  state.busy = false
  state.pickerPending = ''
  state.pickerText = ''
  state.pickerMessage = ''
  state.pickedTaskId = ''
  const container = new FakeElement('div')
  renderPanelInner(container)
  typeInto(pickerInput(container), '一个暂时写不进看板的新任务')
  buttonByText(container, '选定 / 交办').click()
  renderPanelInner(container)
  const pending = descendants(container).find((node) => node.className === 'dshb-pickerPending')
  buttonByText(pending, '作为新任务交办').click()
  renderPanelInner(container)
  const busyPending = descendants(container).find((node) => node.className === 'dshb-pickerPending')
  assert.ok(busyPending)
  const create = buttonByText(busyPending, '交办中…')
  assert.ok(create)
  assert.equal(create.disabled, true, '提交中按钮应禁用，避免重复触发')
  await waitFor(() => state.busy === false, '交办失败收尾')
  assert.equal(intakeCalls, 1)
  assert.match(state.pickerMessage, /交办失败：看板写不进/)
  assert.equal(state.pickerPending, '一个暂时写不进看板的新任务')
  assert.equal(state.draft, '保留的旧草稿')
  assert.equal(state.created, null)
})
