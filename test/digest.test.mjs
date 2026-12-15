import { test } from 'node:test'
import assert from 'node:assert/strict'

import { buildDigest, dateKey, digestDue, parseClock } from '../lib/digest.mjs'

// 固定在本地时间构造日期，避免测试跟着 CI 时区飘。
const at = (hour, minute) => new Date(2026, 11, 15, hour, minute, 0, 0)
const HOUR = 60 * 60 * 1000

test('parseClock 只接受 HH:MM', () => {
  assert.deepEqual(parseClock('08:30'), { hour: 8, minute: 30, minutes: 510 })
  assert.deepEqual(parseClock('7:05'), { hour: 7, minute: 5, minutes: 425 })
  assert.equal(parseClock('24:00'), null)
  assert.equal(parseClock('08:60'), null)
  assert.equal(parseClock('8点30'), null)
  assert.equal(parseClock(''), null)
  assert.equal(parseClock(null), null)
})

test('digestDue：过点才推，同一天只推一次', () => {
  assert.equal(digestDue(at(8, 0), '08:30', null), false)
  assert.equal(digestDue(at(8, 29), '08:30', null), false)
  assert.equal(digestDue(at(8, 30), '08:30', null), true)
  assert.equal(digestDue(at(9, 10), '08:30', null), true)
  assert.equal(digestDue(at(9, 10), '08:30', dateKey(at(9, 10))), false)
  assert.equal(digestDue(at(9, 10), '08:30', '2026-12-14'), true)
  assert.equal(digestDue(at(9, 10), '25:00', null), false)
})

test('buildDigest：五段齐全，完成数只算窗口内', () => {
  const now = at(9, 0).getTime()
  const board = {
    tasks: [
      { id: 't1', identifier: 'T-1', projectName: '查询系统', title: '修好报价页筛选', status: 'done', updatedAt: new Date(now - 2 * HOUR).toISOString() },
      { id: 't2', identifier: 'T-2', projectName: '查询系统', title: 'P-5 收口', status: 'todo' },
      { id: 't9', identifier: 'T-9', projectName: '查询系统', title: '很久以前完成的', status: 'done', updatedAt: new Date(now - 40 * HOUR).toISOString() },
    ],
  }
  const triage = {
    counts: { open: 1, running: 1, waitingUser: 1, risks: 1 },
    summary: '等你拍板 1 件 · 该做 0 件 · 在推进 1 件 · 风险 1 条',
    focus: [{ kind: 'waiting', taskId: 't2', identifier: 'T-2', title: 'P-5 收口', projectName: '查询系统', reason: '等你确认验收' }],
    attention: [{ kind: 'waiting', taskId: 't2', identifier: 'T-2', title: 'P-5 收口', projectName: '查询系统', reason: '等你确认验收' }],
    byProject: [{ id: 'p1', name: '查询系统', running: 1, open: 1 }],
    risks: [{ kind: 'stale-blocked', identifier: 'T-3', title: '卡住的卡', projectName: '查询系统', detail: 'blocked 3 天，超过阈值 24h' }],
  }
  const digest = buildDigest(board, triage, { now })
  assert.equal(digest.counts.done, 1)
  assert.equal(digest.counts.running, 1)
  assert.match(digest.text, /每日简报（12月15日 周二 09:00）/)
  assert.match(digest.text, /近 24 小时完成 1 张/)
  assert.match(digest.text, /一、先做这个/)
  assert.match(digest.text, /T-2 收口|P-5 收口/)
  assert.match(digest.text, /二、在等你（1）/)
  assert.match(digest.text, /三、卡住 \/ 风险（1）/)
  assert.match(digest.text, /四、项目在推/)
  assert.match(digest.text, /\[查询系统\] 1 张在推进/)
  assert.match(digest.text, /五、刚完成（1）/)
  assert.match(digest.text, /T-1 修好报价页筛选/)
  assert.doesNotMatch(digest.text, /T-9/)
  assert.ok(digest.text.split('\n').length <= 30, '简报应当能在手机一屏内看完')
})

test('buildDigest：空看板明确说不用排队', () => {
  const digest = buildDigest({ tasks: [] }, {
    counts: { open: 0, running: 0, waitingUser: 0, risks: 0 },
    focus: [],
    attention: [],
    byProject: [],
    risks: [],
  }, { now: at(9, 0).getTime() })
  assert.equal(digest.counts.done, 0)
  assert.match(digest.text, /今天不用排队/)
  assert.doesNotMatch(digest.text, /在等你（0）/)
})

test('buildDigest：窗口小时数可调', () => {
  const now = at(9, 0).getTime()
  const board = {
    tasks: [{ id: 't1', identifier: 'T-1', title: '两小时前完成', status: 'done', updatedAt: new Date(now - 2 * HOUR).toISOString() }],
  }
  const triage = { counts: { open: 0, running: 0, waitingUser: 0, risks: 0 }, focus: [], attention: [], byProject: [], risks: [] }
  assert.equal(buildDigest(board, triage, { now, windowHours: 1 }).counts.done, 0)
  assert.equal(buildDigest(board, triage, { now, windowHours: 3 }).counts.done, 1)
})
