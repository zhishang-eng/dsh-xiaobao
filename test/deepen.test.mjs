import test from 'node:test'
import assert from 'node:assert/strict'

import { deepenRequest, keywordsOf, pickFiles, riskWordsIn } from '../lib/deepen.mjs'

test('keywordsOf picks latin and chinese bigrams without noise', () => {
  const words = keywordsOf('把报价页的筛选条件记住')
  assert.ok(words.includes('报价'))
  assert.ok(words.includes('筛选'))
  assert.ok(!words.includes('我们'))
})

test('pickFiles ranks paths that hit request keywords', () => {
  const files = pickFiles(['web/quote.html', 'web/settlement.html', 'README.md'], '改一下 quote 页的筛选', 2)
  assert.equal(files[0], 'web/quote.html')
  assert.equal(files.length, 1)
  assert.equal(pickFiles(['web/报价页.html'], '报价页筛选条件', 1)[0], 'web/报价页.html')
})

test('riskWordsIn flags migration words only when present', () => {
  assert.deepEqual(riskWordsIn('整理一下文档'), [])
  assert.ok(riskWordsIn('跑一次生产迁移').includes('迁移'))
})

test('deepenRequest produces six sections and defaults acceptance question', () => {
  const brief = deepenRequest({
    request: '把报价页的筛选条件记住，刷新后仍保留',
    project: { name: '查询系统', workspacePath: 'E:\\zaowu\\查询系统' },
    scan: {
      stack: 'Python',
      testCommand: 'pytest',
      docs: ['AGENTS.md'],
      fileCount: 120,
      candidates: ['web/quote.html'],
    },
  })
  assert.equal(brief.lane, 'A')
  assert.equal(brief.files[0], 'web/quote.html')
  assert.match(brief.briefText, /### 目标/)
  assert.match(brief.briefText, /### 验收标准/)
  assert.match(brief.briefText, /行为可验证/)
  assert.match(brief.briefText, /pytest/)
  assert.ok(brief.questions.length >= 1)
})

test('deepenRequest marks C lane and asks for window when risk words present', () => {
  const brief = deepenRequest({
    request: '执行生产数据库迁移并回滚旧表',
    acceptance: '迁移后对账 0 差异',
    project: { name: '查询系统' },
    scan: { stack: 'Python', testCommand: '', docs: [], fileCount: 0, paths: [] },
  })
  assert.equal(brief.lane, 'C')
  assert.match(brief.briefText, /高风险/)
  assert.ok(brief.questions.some((question) => question.includes('维护窗口')))
  assert.match(brief.verify, /人工验证/)
})
