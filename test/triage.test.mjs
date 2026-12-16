import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  ageTextOf,
  buildTriage,
  findProject,
  isRunning,
  isWaitingUser,
  renderTriage,
  resolveProject,
} from '../lib/triage.mjs'
import { buildDescription, deriveTitle, findDuplicate } from '../lib/index.mjs'

const NOW = Date.parse('2026-12-14T10:00:00.000Z')
const HOUR = 3600 * 1000

function project(id, name, workspacePath) {
  return { id, name, workspacePath }
}

function task(overrides) {
  return {
    id: 'task-' + Math.random().toString(16).slice(2),
    identifier: 'T-1',
    projectId: 'p1',
    title: '示例任务',
    status: 'todo',
    priority: 'none',
    labels: [],
    updatedAt: new Date(NOW - HOUR).toISOString(),
    createdAt: new Date(NOW - HOUR).toISOString(),
    ...overrides,
  }
}

const PROJECTS = [
  project('p1', '查询系统', 'E:\\project\\query'),
  project('local', '全局', ''),
]

test('isWaitingUser 识别标签与标题', () => {
  assert.equal(isWaitingUser(task({ labels: ['intake:prepared'] })), true)
  assert.equal(isWaitingUser(task({ labels: ['intake:clarify'] })), true)
  assert.equal(isWaitingUser(task({ title: '[需用户] 等确认' })), true)
  assert.equal(isWaitingUser(task({ title: '正常任务' })), false)
})

test('isRunning 识别 in_progress 与运行标签', () => {
  assert.equal(isRunning(task({ status: 'in_progress' })), true)
  assert.equal(isRunning(task({ labels: ['worker:running'] })), true)
  assert.equal(isRunning(task({ labels: ['intake:running'] })), true)
  // 真实看板里没有 dispatch:running；dispatch:ready 只是待领取，不等于正在跑。
  assert.equal(isRunning(task({ labels: ['dispatch:ready'] })), false)
  assert.equal(isRunning(task({ labels: ['dispatch:running'] })), false)
  assert.equal(isRunning(task({ status: 'todo' })), false)
})

test('分诊把等待项排在焦点头部，并计入 counts', () => {
  const board = {
    projects: PROJECTS,
    tasks: [
      task({ id: 'a', identifier: 'T-1', title: '[需用户] 批准需求稿', labels: ['intake:prepared'], priority: 'high' }),
      task({
        id: 'b',
        identifier: 'T-2',
        title: '卡住的迁移',
        status: 'blocked',
        priority: 'low',
        updatedAt: new Date(NOW - 72 * HOUR).toISOString(),
        createdAt: new Date(NOW - 72 * HOUR).toISOString(),
      }),
      task({ id: 'c', identifier: 'T-3', title: '正常推进', status: 'in_progress' }),
    ],
  }
  const triage = buildTriage(board, { now: NOW })
  assert.equal(triage.counts.waitingUser, 1)
  assert.equal(triage.focus[0].taskId, 'a')
  assert.equal(triage.focus[0].kind, 'waiting')
  assert.ok(triage.risks.some((risk) => risk.kind === 'stale-blocked'))
  assert.ok(triage.risks.some((risk) => risk.kind === 'wip') === false)
})

test('WIP 超限与空转项目进入风险', () => {
  const idleProject = project('p3', '闲置项目', 'E:\\idle')
  const board = {
    projects: [...PROJECTS, idleProject],
    tasks: [
      task({ id: 'a', status: 'in_progress' }),
      task({ id: 'b', status: 'in_progress' }),
      task({ id: 'c', status: 'in_progress' }),
      task({ id: 'd', projectId: 'p3', status: 'todo', updatedAt: new Date(NOW - 10 * 24 * HOUR).toISOString() }),
    ],
  }
  const triage = buildTriage(board, { now: NOW, wipLimit: 2 })
  assert.equal(triage.counts.running, 3)
  assert.ok(triage.risks.some((risk) => risk.kind === 'wip'))
  assert.ok(triage.byProject.find((entry) => entry.id === 'p1').wipOver)
  assert.ok(triage.risks.some((risk) => risk.kind === 'idle'))
})

test('没有急事时，普通待办也会进入焦点', () => {
  const board = { projects: PROJECTS, tasks: [task({ id: 'a', title: '待开工', status: 'todo' })] }
  const triage = buildTriage(board, { now: NOW })
  assert.equal(triage.focus.length, 1)
  assert.equal(triage.focus[0].kind, 'todo')
  assert.equal(triage.counts.todos, 1)
})

test('最近有评论的 blocked 不算卡死（P1）', () => {
  const board = {
    projects: PROJECTS,
    tasks: [
      task({
        id: 'x',
        title: '等外部回复',
        status: 'blocked',
        updatedAt: new Date(NOW - 72 * HOUR).toISOString(),
        createdAt: new Date(NOW - 72 * HOUR).toISOString(),
      }),
    ],
  }
  const stale = buildTriage(board, { now: NOW })
  assert.ok(stale.risks.some((risk) => risk.kind === 'stale-blocked'))
  const active = buildTriage(board, { now: NOW, activity: { x: new Date(NOW - HOUR).toISOString() } })
  assert.equal(active.risks.some((risk) => risk.kind === 'stale-blocked'), false)
  assert.equal(active.counts.staleBlocked, 0)
})

test('普通待办按截止日期与优先级排序，且写进 summary', () => {
  const board = {
    projects: PROJECTS,
    tasks: [
      task({ id: 'low', title: '低优', priority: 'low' }),
      task({ id: 'urgent', title: '紧急', priority: 'urgent', dueDate: new Date(NOW + 24 * HOUR).toISOString() }),
    ],
  }
  const triage = buildTriage(board, { now: NOW })
  assert.equal(triage.todos[0].taskId, 'urgent')
  assert.ok(triage.summary.includes('该做 2 件'))
})

test('resolveProject 按目录匹配并回退全局', () => {
  const byWorkspace = resolveProject(PROJECTS, undefined, 'E:\\project\\query\\src')
  assert.equal(byWorkspace.project.id, 'p1')
  const fallback = resolveProject(PROJECTS, undefined, 'E:\\elsewhere')
  assert.equal(fallback.project.id, 'local')
  const byName = resolveProject(PROJECTS, '查询', undefined)
  assert.equal(byName.project.id, 'p1')
  assert.throws(() => resolveProject(PROJECTS, '不存在的项目', undefined))
  assert.equal(findProject(PROJECTS, '全局').id, 'local')
})

test('ageTextOf 与 renderTriage 输出可读', () => {
  assert.equal(ageTextOf(0.5), '刚刚')
  assert.equal(ageTextOf(3), '3 小时前')
  assert.equal(ageTextOf(48), '2 天前')
  const triage = buildTriage({
    projects: PROJECTS,
    tasks: [task({ title: '[需用户] 决定', labels: ['intake:prepared'] })],
  }, { now: NOW })
  const text = renderTriage(triage)
  assert.match(text, /等你拍板/)
  assert.match(text, /建议先做/)
})

test('deriveTitle 取首行并去掉符号', () => {
  assert.equal(deriveTitle('## 修复筛选\n细节'), '修复筛选')
  assert.equal(deriveTitle('- 把报价页修好。'), '把报价页修好')
  assert.equal(deriveTitle('   '), '')
})

test('buildDescription 保留原话并写入验收或缺省提示', () => {
  const text = buildDescription({ request: '第一行\n第二行', acceptance: '', source: '测试' })
  assert.match(text, /> 第一行\n> 第二行/)
  assert.match(text, /请先澄清验收标准/)
  const withAcceptance = buildDescription({ request: 'x', acceptance: '页面能打开', source: '测试' })
  assert.match(withAcceptance, /页面能打开/)
})

test('findDuplicate 只找同项目未结束的同名卡', () => {
  const tasks = [
    task({ id: 'a', title: '同名卡', status: 'todo' }),
    task({ id: 'b', title: '同名卡', status: 'done' }),
    task({ id: 'c', projectId: 'p2', title: '同名卡' }),
  ]
  assert.equal(findDuplicate(tasks, 'p1', '同名卡').id, 'a')
  assert.equal(findDuplicate(tasks, 'p1', '别的卡'), undefined)
})
