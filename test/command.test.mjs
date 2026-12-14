import assert from 'node:assert/strict'
import test from 'node:test'

import { HELP_TEXT, parseCommand } from '../lib/command.mjs'

test('帮助与未知输入都回帮助', () => {
  assert.equal(parseCommand('帮助').kind, 'help')
  assert.equal(parseCommand('').kind, 'help')
  assert.equal(parseCommand('随便说点什么').kind, 'unknown')
  assert.match(HELP_TEXT, /开始/)
})

test('看板/简报/分诊都归到 triage', () => {
  for (const text of ['看板', '简报', '分诊', '现在怎么样']) {
    assert.equal(parseCommand(text).kind, 'triage')
  }
})

test('开始与状态解析卡号', () => {
  assert.deepEqual(parseCommand('开始 6FCE515E1749-44'), { kind: 'start', id: '6FCE515E1749-44' })
  assert.deepEqual(parseCommand('开始：abc-123'), { kind: 'start', id: 'abc-123' })
  assert.deepEqual(parseCommand('状态 6FCE515E1749-44'), { kind: 'status', id: '6FCE515E1749-44' })
})

test('交办：项目 + 一句话 + 验收', () => {
  const parsed = parseCommand('交办 查询系统：给报价页加记住筛选条件，验收：刷新后仍保留')
  assert.equal(parsed.kind, 'intake')
  assert.equal(parsed.project, '查询系统')
  assert.equal(parsed.request, '给报价页加记住筛选条件')
  assert.equal(parsed.acceptance, '刷新后仍保留')
})

test('交办可以不带项目、不带验收', () => {
  const noProject = parseCommand('交办 把登录页的报错文案改清楚')
  assert.equal(noProject.kind, 'intake')
  assert.equal(noProject.project, '')
  assert.equal(noProject.request, '把登录页的报错文案改清楚')
  assert.equal(noProject.acceptance, '')

  const withAcceptance = parseCommand('交办 全局：清理临时文件 验收：磁盘回升 1G')
  assert.equal(withAcceptance.project, '全局')
  assert.equal(withAcceptance.request, '清理临时文件')
  assert.equal(withAcceptance.acceptance, '磁盘回升 1G')
})
test('括号包裹与紧凑序号', () => {
  assert.deepEqual(parseCommand('「开始 1」'), { kind: 'start', id: '1' })
  assert.deepEqual(parseCommand('开始1'), { kind: 'start', id: '1' })
  assert.deepEqual(parseCommand('「状态 2」'), { kind: 'status', id: '2' })
  assert.deepEqual(parseCommand('「看板」'), { kind: 'triage' })
})

test('人话写法', () => {
  assert.deepEqual(parseCommand('开工第1件'), { kind: 'start', id: '1' })
  assert.deepEqual(parseCommand('把第1件开了'), { kind: 'start', id: '1' })
  assert.deepEqual(parseCommand('第2件怎么样'), { kind: 'status', id: '2' })
  assert.deepEqual(parseCommand('现在怎么样'), { kind: 'triage' })
  assert.deepEqual(parseCommand('今天有什么'), { kind: 'triage' })
  assert.equal(parseCommand('开工 工单管道').kind, 'start')
  assert.equal(parseCommand('工单管道卡在哪').kind, 'status')
  assert.equal(parseCommand('记一下：把报价页筛选条件记住').kind, 'intake')
})
