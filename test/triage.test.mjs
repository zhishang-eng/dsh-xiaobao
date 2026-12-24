import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  activeSnooze,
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

test('backlog 里等你批准/澄清的卡必须进入分诊（真实 AFF-4 形态）', () => {
  const board = {
    projects: PROJECTS,
    tasks: [
      task({
        id: 'aff-4',
        identifier: 'AFF-4',
        title: '优化 DEFLATE inflate 热路径',
        status: 'backlog',
        priority: 'high',
        labels: ['性能', 'lane:C', 'intake:clarify', 'intake:prepared'],
      }),
    ],
  }
  const triage = buildTriage(board, { now: NOW })
  assert.equal(triage.counts.waitingUser, 1)
  assert.equal(triage.focus[0].taskId, 'aff-4')
  assert.equal(triage.focus[0].kind, 'waiting')
  assert.equal(triage.focus[0].reason, '等你批准需求翻译稿')
  assert.equal(triage.byProject.find((entry) => entry.id === 'p1').waitingUser, 1)
  assert.equal(triage.counts.todos, 0)
  assert.match(renderTriage(triage), /等你批准需求翻译稿/)
})

test('backlog 澄清中的卡算等待；普通 backlog 不消失，进入待排清单与计数（v0.24）', () => {
  const board = {
    projects: PROJECTS,
    tasks: [
      task({ id: 'ask', status: 'backlog', labels: ['intake:clarify'] }),
      task({ id: 'idea', status: 'backlog', title: '以后再说' }),
    ],
  }
  const triage = buildTriage(board, { now: NOW })
  assert.equal(triage.counts.waitingUser, 1)
  assert.equal(triage.focus[0].taskId, 'ask')
  assert.equal(triage.focus[0].reason, '等你回答澄清问题')
  assert.equal(triage.counts.todos, 1)
  assert.equal(triage.todos.length, 1)
  assert.equal(triage.todos[0].taskId, 'idea')
  assert.equal(triage.todos[0].status, 'backlog')
  assert.match(triage.todos[0].reason, /待排期/)
  assert.equal(triage.counts.open, 2)
  assert.equal(triage.counts.backlog, 2)
  assert.match(renderTriage(triage), /待排期/)
})

test('已结束或已归档卡上的等待标签不会重新报警', () => {
  const board = {
    projects: PROJECTS,
    tasks: [
      task({ id: 'done', status: 'done', labels: ['intake:prepared'] }),
      task({ id: 'canceled', status: 'canceled', labels: ['intake:clarify'] }),
      task({ id: 'archived', status: 'backlog', archivedAt: new Date(NOW).toISOString(), labels: ['intake:prepared'] }),
    ],
  }
  const triage = buildTriage(board, { now: NOW })
  assert.equal(triage.counts.waitingUser, 0)
  assert.equal(triage.attention.length, 0)
  assert.equal(triage.focus.length, 0)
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

test('v0.20 backlog 只有旧标题标记不算等待，明确挂等待标签才算', () => {
  // 旧卡标题里可能残留 [需用户]，但已搁置的 backlog 不应该被它“误复活”抢注意力。
  assert.equal(isWaitingUser(task({ status: 'backlog', title: '[需用户] 旧标记' })), false)
  assert.equal(isWaitingUser(task({ status: 'backlog', title: '等你拍板：旧卡' })), false)
  assert.equal(isWaitingUser(task({ status: 'backlog', labels: ['intake:prepared'], title: '正常标题' })), true)
  assert.equal(isWaitingUser(task({ status: 'todo', title: '[需用户] 仍然算' })), true)
})

test('v0.20 等待项超过阈值标为陈旧并降权，不占焦点，但仍在注意力列表里', () => {
  const board = {
    projects: PROJECTS,
    tasks: [
      task({
        id: 'aged',
        identifier: 'T-OLD',
        title: '等你确认很久了',
        status: 'todo',
        priority: 'urgent',
        labels: ['intake:clarify'],
        updatedAt: new Date(NOW - 100 * HOUR).toISOString(),
        createdAt: new Date(NOW - 100 * HOUR).toISOString(),
      }),
      task({
        id: 'fresh',
        identifier: 'T-NEW',
        title: '刚等你回答',
        status: 'todo',
        labels: ['intake:prepared'],
      }),
    ],
  }
  const triage = buildTriage(board, { now: NOW, focusLimit: 1 })
  assert.equal(triage.counts.waitingUser, 2)
  assert.equal(triage.counts.waitingAged, 1)
  assert.equal(triage.focus.length, 1)
  assert.equal(triage.focus[0].taskId, 'fresh')
  const aged = triage.attention.find((item) => item.taskId === 'aged')
  assert.equal(aged.aged, true)
  assert.ok(aged.score < 100)
  assert.match(triage.summary, /其中陈旧等待 1 件/)
  assert.equal(triage.byProject.find((entry) => entry.id === 'p1').waitingAged, 1)
  const text = renderTriage(triage)
  assert.match(text, /陈旧等待（1/)
  assert.match(text, /等你确认很久了/)
  assert.match(text, /### 等你拍板（2）/)
})

test('v0.20 等待时长按最近活动算，阈值可配置，静音到期自动恢复', () => {
  const board = {
    projects: PROJECTS,
    tasks: [
      task({
        id: 'wait',
        identifier: 'T-WAIT',
        title: '等你给信息',
        status: 'todo',
        labels: ['intake:clarify'],
        updatedAt: new Date(NOW - 100 * HOUR).toISOString(),
        createdAt: new Date(NOW - 100 * HOUR).toISOString(),
      }),
      task({
        id: 'quiet',
        identifier: 'T-QUIET',
        title: '等你回复口径',
        status: 'todo',
        labels: ['intake:prepared'],
      }),
    ],
  }
  // 最近有评论活动 → 重新计时，不算陈旧等待。
  const active = buildTriage(board, {
    now: NOW,
    activity: { wait: new Date(NOW - 2 * HOUR).toISOString() },
    waitingStaleHours: 72,
  })
  assert.equal(active.counts.waitingAged, 0)
  assert.equal(active.attention.find((item) => item.taskId === 'wait').aged, false)
  // 阈值可配置。
  const stricter = buildTriage(board, { now: NOW, waitingStaleHours: 12 })
  assert.equal(stricter.counts.waitingAged, 1)
  // 静音生效：不进等待/焦点/该做，保留在 snoozed 里。
  const snoozes = { quiet: { until: NOW + 2 * HOUR, createdAt: NOW, reason: '等供应商回复' } }
  const muted = buildTriage(board, { now: NOW, snoozes, waitingStaleHours: 200 })
  assert.equal(muted.counts.waitingUser, 1)
  assert.equal(muted.counts.snoozed, 1)
  assert.equal(muted.focus.some((item) => item.taskId === 'quiet'), false)
  assert.equal(muted.attention.some((item) => item.taskId === 'quiet'), false)
  assert.equal(muted.snoozed[0].note, '等供应商回复')
  assert.match(muted.summary, /已静音 1 件/)
  assert.match(renderTriage(muted), /已静音（1）/)
  // 到期自动恢复。
  const expired = buildTriage(board, {
    now: NOW,
    snoozes: { quiet: { until: NOW - 1, createdAt: NOW - HOUR, reason: '过期了' } },
    waitingStaleHours: 200,
  })
  assert.equal(expired.counts.snoozed, 0)
  assert.equal(expired.counts.waitingUser, 2)
  assert.equal(activeSnooze({ quiet: { until: NOW - 1 } }, 'quiet', NOW), undefined)
  assert.equal(activeSnooze({ quiet: NOW + 1000 }, 'quiet', NOW).until, NOW + 1000)
})

test('按项目分诊时，别的项目的等待和急事不会抢占本项目的焦点、待办和计数', () => {
  const other = project('p2', '另一个项目', 'E:\\project\\other')
  const board = {
    projects: [...PROJECTS, other],
    tasks: [
      task({
        id: 'mine-wait',
        identifier: 'Q-1',
        title: '查询系统等你批准',
        status: 'backlog',
        labels: ['intake:prepared'],
        updatedAt: new Date(NOW - 100 * HOUR).toISOString(),
        createdAt: new Date(NOW - 100 * HOUR).toISOString(),
      }),
      task({ id: 'mine-todo', identifier: 'Q-2', title: '查询系统待做', status: 'todo' }),
      task({ id: 'mine-run', identifier: 'Q-3', title: '查询系统在跑', status: 'in_progress' }),
      task({ id: 'theirs-wait', identifier: 'O-1', projectId: 'p2', title: '别的项目等你拍板', status: 'todo', labels: ['intake:clarify'], priority: 'urgent' }),
      task({
        id: 'theirs-blocked',
        identifier: 'O-2',
        projectId: 'p2',
        title: '别的项目卡死',
        status: 'blocked',
        priority: 'urgent',
        updatedAt: new Date(NOW - 72 * HOUR).toISOString(),
        createdAt: new Date(NOW - 72 * HOUR).toISOString(),
      }),
      task({ id: 'theirs-run', identifier: 'O-3', projectId: 'p2', title: '别的项目在跑', status: 'in_progress' }),
    ],
  }
  const all = buildTriage(board, { now: NOW, focusLimit: 2 })
  // 全局焦点被另一个项目的急件/等待占满；blocked 不进焦点（v0.24）。
  assert.ok(all.focus.some((item) => item.taskId === 'theirs-wait'))
  assert.equal(all.focus.some((item) => item.taskId === 'theirs-blocked'), false)
  assert.ok(all.blocked.some((item) => item.taskId === 'theirs-blocked'))
  const scoped = buildTriage(board, { now: NOW, focusLimit: 2, projectHint: '查询' })
  assert.equal(scoped.projects.length, 1)
  assert.equal(scoped.projects[0].id, 'p1')
  assert.equal(scoped.counts.projects, 1)
  assert.equal(scoped.counts.open, 3)
  assert.equal(scoped.counts.waitingUser, 1)
  assert.equal(scoped.counts.todos, 1)
  assert.equal(scoped.counts.running, 1)
  assert.equal(scoped.counts.blocked, 0)
  assert.equal(scoped.counts.risks, 0)
  assert.equal(scoped.todos.length, 1)
  assert.equal(scoped.todos[0].taskId, 'mine-todo')
  assert.equal(scoped.focus.some((item) => item.taskId.startsWith('theirs')), false)
  assert.ok(scoped.focus.some((item) => item.taskId === 'mine-wait'))
  assert.deepEqual(scoped.byProject.map((entry) => entry.id), ['p1'])
  assert.match(scoped.summary, /^项目：查询系统 · 等你拍板 1 件（其中待验收 0 件） · 该做 1 件 · 在推进 1 件 · 卡住 0 张 · 风险 0 条（其中陈旧等待 1 件）/)
  assert.throws(() => buildTriage(board, { now: NOW, projectHint: '不存在的项目' }), /没找到项目/)
  assert.equal(renderTriage(scoped).includes('别的项目'), false)
})

test('v0.24 改完待验收（in_review）必须进入等待、单列待验收段，陈旧也不淡出', () => {
  const board = {
    projects: PROJECTS,
    tasks: [
      task({
        id: 'rev',
        identifier: 'T-REV',
        title: '改完等验收',
        status: 'in_review',
        priority: 'none',
        updatedAt: new Date(NOW - 100 * HOUR).toISOString(),
        createdAt: new Date(NOW - 100 * HOUR).toISOString(),
      }),
    ],
  }
  const triage = buildTriage(board, { now: NOW })
  assert.equal(triage.counts.waitingUser, 1)
  assert.equal(triage.counts.review, 1)
  assert.equal(triage.focus[0].taskId, 'rev')
  assert.equal(triage.focus[0].reason, '改完待验收，等你确认')
  assert.match(triage.summary, /其中待验收 1 件/)
  const text = renderTriage(triage)
  assert.match(text, /### 待验收（1）/)
  assert.match(text, /改完等验收/)
  assert.match(text, /改完待验收，等你确认/)
  // 旧的「陈旧等待」段不包含待验收卡，避免被降权藏起来。
  assert.equal(text.includes('### 陈旧等待'), false)
  assert.equal(isWaitingUser(task({ status: 'in_review' })), true)
})

test('v0.24 blocked 绝不进焦点/注意力，但完整列在 blocked 与 risks 里', () => {
  const board = {
    projects: PROJECTS,
    tasks: [
      task({
        id: 'stuck',
        identifier: 'T-STUCK',
        title: '高优但卡住',
        status: 'blocked',
        priority: 'urgent',
        updatedAt: new Date(NOW - 100 * HOUR).toISOString(),
        createdAt: new Date(NOW - 100 * HOUR).toISOString(),
      }),
      task({ id: 'next', identifier: 'T-NEXT', title: '该做的普通卡', status: 'todo', priority: 'none' }),
    ],
  }
  const triage = buildTriage(board, { now: NOW })
  assert.equal(triage.attention.some((item) => item.taskId === 'stuck'), false)
  assert.equal(triage.focus.some((item) => item.taskId === 'stuck'), false)
  assert.equal(triage.focus[0].taskId, 'next')
  assert.equal(triage.counts.blocked, 1)
  assert.equal(triage.blocked.length, 1)
  assert.equal(triage.blocked[0].taskId, 'stuck')
  assert.equal(triage.blocked[0].stale, true)
  assert.ok(triage.risks.some((risk) => risk.kind === 'stale-blocked' && risk.taskId === 'stuck'))
  const text = renderTriage(triage)
  assert.match(text, /### 卡住（blocked）（1）/)
  assert.match(text, /高优但卡住/)
})

test('v0.24 高优 backlog 进入待排清单并排在前列，计数与摘要一致', () => {
  const board = {
    projects: PROJECTS,
    tasks: [
      task({ id: 'hi', identifier: 'T-HI', title: '高优待排', status: 'backlog', priority: 'high' }),
      task({ id: 'lo', identifier: 'T-LO', title: '低优待做', status: 'todo', priority: 'low' }),
    ],
  }
  const triage = buildTriage(board, { now: NOW })
  assert.equal(triage.counts.todos, 2)
  assert.equal(triage.counts.backlog, 1)
  assert.equal(triage.counts.todo, 1)
  assert.equal(triage.todos[0].taskId, 'hi')
  assert.equal(triage.todos[0].status, 'backlog')
  assert.ok(triage.todos[0].score > triage.todos[1].score)
  assert.equal(triage.counts.open, 2)
  assert.ok(triage.summary.includes('该做 2 件'))
  assert.ok(triage.summary.includes('待验收 0 件'))
  const text = renderTriage(triage)
  assert.match(text, /该做清单（2）/)
  assert.match(text, /高优待排（T-HI · high · 待排期/)
})
