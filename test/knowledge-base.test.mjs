import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, existsSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'

// 小宝本地知识库（v0.12；v0.13 整合；v0.14 历史报告逐份回填、备份扫描与分块）：
// 显式记忆、替代/归档、凭据抹除、时间线自动沉淀、容量淘汰、HTTP/工具面与 onReport 旁路回调。
process.env.DSH_BAO_NO_SECRETS = '1'
const SANDBOX = mkdtempSync(join(tmpdir(), 'dsh-bao-knowledge-'))
process.env.DSH_HOME = SANDBOX
process.env.DSH_BAO_LOCAL_STORE = join(SANDBOX, 'local-store')

const { createKnowledgeBase } = await import('../lib/knowledge-base.mjs')
const { createTimelineReportManager, extractReportOutcome, isSubstantiveReport, buildRuleReport } = await import('../lib/timeline-reports.mjs')
const { apply } = await import('../lib/index.mjs')

const storageIn = (name) => join(SANDBOX, name)

test('remember / recall / 持久化：按项目与关键词召回，重复结论不膨胀', async () => {
  const file = storageIn('kb-basic.json')
  const kb = createKnowledgeBase({ storageFile: file })
  try {
    const first = kb.remember({
      kind: 'decision',
      project: '项目甲',
      title: '缓存介质选择',
      content: '决策：缓存用 SQLite，因为零运维、单文件可备份。',
      tags: ['架构', '缓存'],
    })
    assert.equal(first.ok, true)
    assert.equal(first.deduped, false)
    assert.equal(first.note.id.startsWith('kb-'), true)
    assert.equal(first.note.source.origin, 'manual')

    const duplicate = kb.remember({
      kind: 'decision',
      project: '项目甲',
      title: '缓存介质选择',
      content: '决策：缓存用 SQLite，因为零运维、单文件可备份。',
    })
    assert.equal(duplicate.deduped, true)
    assert.equal(duplicate.note.id, first.note.id)
    assert.equal(kb.stats().active, 1)

    kb.remember({ kind: 'risk', project: '项目乙', title: '部署风险', content: '生产库迁移前必须先备份。' })
    assert.equal(kb.stats().active, 2)
    assert.deepEqual(kb.stats().byProject, { 项目甲: 1, 项目乙: 1 })

    const byQuery = kb.recall({ query: 'SQLite 备份' })
    // OR 召回：两条都命中，但两个词都命中的缓存条目得分最高。
    assert.equal(byQuery.count, 2)
    assert.equal(byQuery.notes[0].title, '缓存介质选择')
    const byProject = kb.recall({ project: '项目乙' })
    assert.equal(byProject.count, 1)
    assert.equal(byProject.notes[0].kind, 'risk')
    const byKind = kb.recall({ kind: 'decision' })
    assert.equal(byKind.count, 1)
    const miss = kb.recall({ query: '不存在的关键词xyz' })
    assert.equal(miss.count, 0)

    // 无关键词时按更新时间倒序，limit 生效
    await kb.flush()
    assert.equal(existsSync(file), true)
    const persisted = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(persisted.version, 1)
    assert.equal(persisted.notes.length, 2)

    const reopened = createKnowledgeBase({ storageFile: file })
    const afterReload = reopened.recall({ query: 'SQLite' })
    assert.equal(afterReload.count, 1)
    assert.equal(afterReload.notes[0].content, first.note.content)
    assert.equal(reopened.stats().active, 2)
    await reopened.dispose()
  } finally {
    await kb.dispose()
  }
})

test('supersedes 归档旧结论、archive 失效条目：召回只返回有效知识', () => {
  const kb = createKnowledgeBase({ storageFile: storageIn('kb-supersede.json') })
  const old = kb.remember({
    kind: 'decision', project: '项目甲', title: '数据库选型', content: '决策：数据库暂用 MySQL。',
  })
  const updated = kb.remember({
    kind: 'decision', project: '项目甲', title: '数据库选型', content: '决策：数据库改用 SQLite，MySQL 运维成本过高。',
    supersedes: old.note.id,
  })
  assert.equal(updated.supersedes, old.note.id)
  assert.equal(kb.stats().active, 1)
  assert.equal(kb.stats().archived, 1)
  const recalled = kb.recall({ query: 'MySQL' })
  assert.equal(recalled.count, 1)
  assert.equal(recalled.notes[0].id, updated.note.id)
  assert.match(recalled.notes[0].content, /MySQL 运维成本过高/)

  const archived = kb.archive({ id: updated.note.id, reason: '被新方案取代' })
  assert.equal(archived.archived, true)
  assert.equal(archived.already, false)
  assert.equal(kb.recall({}).count, 0)
  assert.equal(kb.archive({ id: updated.note.id }).already, true)
  assert.throws(() => kb.remember({ content: 'x', supersedes: old.note.id }), /已归档/)
  assert.throws(() => kb.remember({ content: '   ' }), /不能为空/)
  assert.throws(() => kb.archive({ id: 'kb-不存在' }), /没找到/)
})

test('有界与脱敏：超长截断、凭据抹除、标签去重、空报告跳过', async () => {
  const kb = createKnowledgeBase({ storageFile: storageIn('kb-bounds.json') })
  const long = '结论：' + '很长的正文'.repeat(700) + ' 结束'
  const result = kb.remember({
    kind: 'fact', project: '项目甲', title: '  标题\n换行  ', tags: ['安全', '安全', '  token '],
    content: 'token=sk-1234567890abcdefghijk 与 password: hunter2hunter2 都要隐去。\n\n\n' + long,
  })
  assert.equal(result.note.content.length <= 2000, true)
  assert.equal(result.note.content.includes('sk-1234567890abcdefghijk'), false)
  assert.equal(result.note.content.includes('hunter2hunter2'), false)
  assert.match(result.note.content, /已隐去/)
  assert.equal(result.note.title.includes('\n'), false)
  assert.deepEqual(result.note.tags, ['安全', 'token'])
  assert.equal(kb.remember({ kind: 'unknown-kind', content: '还是算事实' }).note.kind, 'fact')

  const skipped = kb.ingestReport({ report: { sessionId: 'sess-empty', summary: '', progress: [], nextSteps: [] } })
  assert.equal(skipped.skipped, true)
  assert.equal(kb.stats().active, 2)
  await kb.dispose()
})

test('时间线报告自动沉淀：每会话一条最新 progress，原地更新不膨胀，不挤占显式记忆', async () => {
  const kb = createKnowledgeBase({ storageFile: storageIn('kb-progress.json') })
  const first = kb.ingestReport({
    report: {
      id: 'tlr-1', sessionId: 'sess-alpha', title: '修复登录流程', summary: '修复了登录跳转。',
      progress: ['定位到跳转条件写反', '补了回归用例'], nextSteps: ['发版后观察'], trigger: 'realtime',
    },
    session: { sessionId: 'sess-alpha', title: '会话 alpha', cwd: 'E:\\work\\alpha' },
  })
  assert.equal(first.ok, true)
  assert.equal(first.updated, false)
  assert.equal(first.note.kind, 'progress')
  assert.equal(first.note.project, 'alpha')
  assert.equal(first.note.sourceKey, 'session:sess-alpha')
  assert.equal(first.note.source.origin, 'report')
  assert.match(first.note.content, /修复了登录跳转/)
  assert.match(first.note.content, /定位到跳转条件写反/)
  assert.match(first.note.content, /下一步/)

  const second = kb.ingestReport({
    report: {
      id: 'tlr-2', sessionId: 'sess-alpha', title: '修复登录流程', summary: '登录修复已发布。',
      progress: ['测试全部通过'], nextSteps: ['无'], trigger: 'realtime',
    },
    session: { sessionId: 'sess-alpha', title: '会话 alpha', cwd: 'E:\\work\\alpha' },
  })
  assert.equal(second.updated, true)
  assert.equal(second.note.id, first.note.id)
  const all = kb.recall({ kind: 'progress' })
  assert.equal(all.count, 1)
  assert.match(all.notes[0].content, /登录修复已发布/)
  assert.doesNotMatch(all.notes[0].content, /定位到跳转条件写反/)

  kb.ingestReport({ report: { sessionId: 'sess-beta', summary: '新会话进展' }, session: { cwd: '' } })
  assert.equal(kb.recall({ kind: 'progress' }).count, 2)
  assert.equal(kb.recall({ kind: 'progress', project: '全局' }).count, 1)
  await kb.dispose()
})

test('容量上限 50：超限先淘汰最旧的自动进展，保留显式记忆', async () => {
  const kb = createKnowledgeBase({ storageFile: storageIn('kb-cap.json'), maxNotes: 50 })
  kb.remember({ kind: 'decision', project: '项目甲', title: '必须保留的决策', content: '这是一条显式决策，不随自动进展淘汰。' })
  for (let i = 0; i < 60; i += 1) {
    kb.ingestReport({ report: { sessionId: 'sess-' + i, summary: '自动进展 ' + i }, session: { cwd: '' } })
  }
  const stats = kb.stats()
  assert.equal(stats.active, 50)
  assert.equal(kb.recall({ kind: 'decision', query: '必须保留' }).count, 1)
  const kept = kb.recall({ kind: 'progress', limit: 50 })
  assert.equal(kept.count, 49)
  assert.equal(kept.notes.some((note) => note.source?.sessionId === 'sess-59'), true)
  assert.equal(kept.notes.some((note) => note.source?.sessionId === 'sess-0'), false)
  await kb.dispose()
})

test('extractReportOutcome：规则稿只认中文结论，剔除工具流水、报错与内部英文旁白', () => {
  assert.equal(extractReportOutcome({
    source: 'rules',
    progress: ['最新进展：完成知识库接线，测试待跑。', '工具活动：bash × 3', '遇到问题：某命令失败'],
  }), '完成知识库接线，测试待跑。')
  assert.equal(extractReportOutcome({ source: 'rules', progress: ['最新进展：Now scanning files'] }), '')
  assert.equal(extractReportOutcome({ source: 'rules', progress: ['最新进展：We need to check docs'] }), '')
  assert.equal(extractReportOutcome({ source: 'rules', progress: ['工具活动：bash × 2', '此前进展：旧内容'] }), '')
  assert.equal(isSubstantiveReport({ source: 'rules', progress: ['最新进展：Done. Tests passed.'] }), false)
  assert.equal(isSubstantiveReport({ source: 'rules', progress: ['最新进展：修复登录跳转并通过测试。'] }), true)
  const model = extractReportOutcome({
    source: 'model',
    summary: '完成报告整理。',
    progress: ['工具活动：bash × 3', '补充了回归用例'],
    nextSteps: ['先处理上述工具报错', '发布后观察'],
  })
  assert.match(model, /完成报告整理/)
  assert.match(model, /补充了回归用例/)
  assert.match(model, /发布后观察/)
  assert.doesNotMatch(model, /工具活动|先处理上述工具报错/)
})

test('历史报告回填：每份有效报告独立成条，不覆盖滚动进展、不触碰显式记忆，重复调用幂等', async () => {
  const kb = createKnowledgeBase({ storageFile: storageIn('kb-consolidate.json') })
  kb.remember({ kind: 'decision', project: 'alpha', title: '保留的显式决策', content: '决策：显式记忆不能被报告整合归档。' })
  const reports = [
    { id: 'r0', sessionId: 's-alpha', source: 'rules', title: '旧题', generatedAt: '2026-12-16T08:00:00Z', progress: ['最新进展：完成知识库接线，测试待跑。'] },
    { id: 'r1', sessionId: 's-alpha', source: 'rules', title: '会话 alpha', generatedAt: '2026-12-16T08:05:00Z', progress: ['最新进展：Now checking files'] },
    { id: 'r2', sessionId: 's-alpha', source: 'rules', title: '会话 alpha', generatedAt: '2026-12-16T08:10:00Z', progress: ['工具活动：bash × 4'] },
    { id: 'r3', sessionId: 's-alpha', source: 'rules', title: '会话 alpha', generatedAt: '2026-12-16T08:15:00Z', progress: ['最新进展：修复同步冲突并通过回归。'] },
    { id: 'r4', sessionId: 's-beta', source: 'rules', title: '同步修复', generatedAt: '2026-12-16T08:20:00Z', progress: ['最新进展：补了部署说明。'] },
  ]
  const rolling = kb.ingestReport({
    report: reports[3],
    session: { sessionId: 's-alpha', title: '会话 alpha', cwd: 'E:\\work\\alpha' },
  })
  assert.equal(rolling.ok, true)
  assert.equal(rolling.updated, false)
  const rollingId = rolling.note.id

  const results = kb.consolidateReportHistory({
    reports,
    sessions: {
      's-alpha': { title: '旧会话', cwd: 'E:\\work\\alpha' },
      's-beta': { title: '会话 beta', cwd: '' },
    },
  })
  assert.equal(results.ok, true)
  assert.equal(results.reportsScanned, 5)
  assert.equal(results.reportsWithOutcome, 3)
  assert.equal(results.sessionsScanned, 2)
  assert.equal(results.consolidatedSessions, 2)
  assert.equal(results.reportsDeduped, 1)
  assert.equal(results.consolidatedReports, 2)
  assert.equal(results.conclusionsStored, 2)
  assert.equal(results.notes.length, 2)
  const alpha = results.notes.find((item) => item.reportId === 'r0')
  const beta = results.notes.find((item) => item.sessionId === 's-beta')
  assert.equal(alpha.project, 'alpha')
  assert.match(alpha.title, /^历史进展：旧题 · \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/)
  assert.equal(alpha.scanned, 1)
  assert.equal(alpha.conclusions, 1)
  assert.equal(alpha.part, 1)
  assert.match(beta.title, /^历史进展：同步修复 · /)
  assert.equal(beta.project, '全局')
  assert.equal(rolling.note.title, '会话进展：修复同步冲突并通过回归', '报告标题只是「会话 xxx」时取结论主题')

  const stored = kb.recall({ kind: 'progress', limit: 10 })
  assert.equal(stored.count, 3)
  const alphaNote = kb.getNote(alpha.id)
  assert.equal(alphaNote.sourceKey, 'session:s-alpha:report:r0')
  assert.equal(alphaNote.source.trigger, 'consolidate')
  assert.equal(alphaNote.source.reportId, 'r0')
  assert.match(alphaNote.content, /^历史时间线结论（\d{4}-\d{2}-\d{2} \d{2}:\d{2}）：/)
  assert.match(alphaNote.content, /完成知识库接线/)
  assert.doesNotMatch(alphaNote.content, /Now scanning|工具活动|bash|旧内容/)
  const keptRolling = kb.getNote(rollingId)
  assert.match(keptRolling.content, /修复同步冲突并通过回归/)
  assert.equal(keptRolling.sourceKey, 'session:s-alpha')
  assert.doesNotMatch(alphaNote.content, /修复同步冲突/)
  assert.equal(kb.stats().active, 4)
  assert.equal(kb.recall({ kind: 'decision', query: '显式记忆' }).count, 1)

  const again = kb.consolidateReportHistory({ reports, sessions: { 's-alpha': { cwd: 'E:\\work\\alpha' }, 's-beta': {} } })
  assert.equal(again.reportsWithOutcome, 3)
  assert.equal(again.consolidatedSessions, 0)
  assert.equal(again.consolidatedReports, 0)
  assert.equal(again.reportsDeduped, 3)
  assert.deepEqual(again.notes, [])
  assert.equal(kb.stats().active, 4)
  await kb.dispose()
})

test('历史报告回填：旧版每会话整合稿归档不删除，结论不丢失；报告超大时按块续存且不截断', async () => {
  const kb = createKnowledgeBase({ storageFile: storageIn('kb-history-chunks.json') })
  const legacy = kb.remember({
    kind: 'progress', project: 'alpha', title: '会话进展：alpha',
    content: '旧整合稿内容：完成旧版整理。', sourceKey: 'session:s-alpha',
    source: { origin: 'report', sessionId: 's-alpha', reportId: 'consolidated', trigger: 'consolidate' },
  })
  const oldOnly = kb.consolidateReportHistory({ reports: [], sessions: { 's-alpha': {} } })
  assert.equal(oldOnly.archivedLegacy, 0)
  assert.equal(kb.getNote(legacy.note.id).archivedAt, null, '没有可回填结论时不应归档旧整合稿')

  const progress = Array.from({ length: 6 }, (_, index) => '第' + (index + 1) + '条结论：' + '甲'.repeat(520))
  const big = {
    id: 'r-big', sessionId: 's-alpha', source: 'model', title: 'alpha 长报告',
    generatedAt: '2026-12-16T09:00:00Z', summary: '总览：' + '乙'.repeat(520), progress,
    nextSteps: ['后续步骤：' + '丙'.repeat(320)],
  }
  const sessions = { 's-alpha': { cwd: 'E:\\work\\alpha', title: '会话 alpha' } }
  const first = kb.consolidateReportHistory({ reports: [big], sessions })
  assert.equal(first.reportsWithOutcome, 1)
  assert.equal(first.reportsDeduped, 0)
  assert.equal(first.consolidatedReports, 1)
  assert.equal(first.archivedLegacy, 1)
  assert.equal(first.consolidatedParts, first.notes.length)
  assert.ok(first.notes.length >= 2, '内容超过单条上限时应拆成多块')
  assert.deepEqual(first.notes.map((item) => item.part), first.notes.map((_, index) => index + 1))
  const combined = first.notes.map((item) => kb.getNote(item.id).content).join('\n')
  for (let index = 1; index <= 6; index += 1) assert.ok(combined.includes('第' + index + '条结论：'), '第 ' + index + ' 条结论不能丢')
  assert.ok(combined.includes('总览：'))
  assert.ok(combined.includes('后续步骤：'))
  for (const item of first.notes) {
    const note = kb.getNote(item.id)
    assert.ok(note.content.length <= 2000)
    assert.equal(note.source.reportId, 'r-big')
    assert.equal(note.source.trigger, 'consolidate')
    assert.match(note.title, /^历史进展：alpha 长报告 · /)
  }
  const old = kb.getNote(legacy.note.id)
  assert.ok(old.archivedAt)
  assert.equal(old.archivedReason, 'superseded by per-report historical notes')
  assert.match(old.content, /旧整合稿内容/)

  const activeAfterFirst = kb.stats().active
  const again = kb.consolidateReportHistory({ reports: [big], sessions })
  assert.equal(again.reportsDeduped, 1)
  assert.equal(again.consolidatedReports, 0)
  assert.equal(again.notes.length, 0)
  assert.equal(kb.stats().active, activeAfterFirst)
  await kb.dispose()
})

test('历史回填快照：合并报告库与 compact 备份，损坏备份跳过，重复报告按 id 去重', async () => {
  const file = storageIn('timeline-history.json')
  writeFileSync(file, JSON.stringify({
    version: 1,
    sessions: { 's-now': { cursor: 9, title: '当前会话', cwd: 'E:\\work\\now' } },
    reports: [{
      id: 'r-current', sessionId: 's-now', source: 'rules', title: '当前', generatedAt: '2026-12-16T10:00:00Z',
      progress: ['最新进展：当前报告结论。'],
    }],
  }), 'utf8')
  writeFileSync(storageIn('timeline-history.history-20261216T090000Z.json'), JSON.stringify({
    version: 1,
    sessions: { 's-old': { cursor: 3, title: '旧会话', cwd: 'E:\\work\\old' } },
    reports: [
      { id: 'r-old', sessionId: 's-old', source: 'rules', title: '旧', generatedAt: '2026-12-16T08:00:00Z', progress: ['最新进展：旧报告结论。'] },
      { id: 'r-current', sessionId: 's-now', source: 'rules', title: '当前', generatedAt: '2026-12-16T10:00:00Z', progress: ['最新进展：重复副本。'] },
    ],
  }), 'utf8')
  writeFileSync(storageIn('timeline-history.history-20261216T091000Z.json'), '{broken json', 'utf8')
  writeFileSync(storageIn('timeline-history.other-20261216T091000Z.json'), '{also broken but unrelated prefix', 'utf8')
  const manager = createTimelineReportManager({
    ctx: { on: () => () => {} },
    cfg: { timelineReportsEnabled: false, timelineReportMode: 'rules' },
    getSelection: () => null,
    storageFile: file,
  })
  try {
    const snapshot = await manager.historySnapshots()
    assert.deepEqual(snapshot.reports.map((item) => item.id), ['r-current', 'r-old'])
    assert.equal(snapshot.backups.scanned, 2)
    assert.equal(snapshot.backups.used, 1)
    assert.equal(snapshot.backups.skipped, 1)
    assert.equal(snapshot.reports.find((item) => item.id === 'r-old').progress[0], '最新进展：旧报告结论。')
    assert.equal(snapshot.sessions['s-old'].title, '旧会话')
    assert.equal(snapshot.sessions['s-now'].cursor, 9)
  } finally {
    await manager.dispose()
  }
})

test('规则稿自动沉淀：只收最新进展正文，纯工具/内部旁白报告跳过', async () => {
  const kb = createKnowledgeBase({ storageFile: storageIn('kb-rules-ingest.json') })
  const session = { sessionId: 's-rules', title: '会话 rules', cwd: 'E:\\work\\alpha' }
  const good = kb.ingestReport({
    report: {
      id: 'tlr-good', source: 'rules', title: '会话 rules', trigger: 'realtime',
      summary: '助手步骤 1 次、工具调用 3 次',
      progress: ['最新进展：完成知识库历史报告整合。', '此前进展：旧旁白', '工具活动：bash × 3', '遇到问题：exit 1'],
      nextSteps: ['处理报错'],
    },
    session,
  })
  assert.equal(good.ok, true)
  assert.equal(good.note.title, '会话进展：完成知识库历史报告整合')
  assert.doesNotMatch(good.note.content, /工具活动|遇到问题|x 3|此前进展|助手步骤/)
  assert.match(good.note.content, /完成知识库历史报告整合/)
  const noise = kb.ingestReport({
    report: { id: 'tlr-noise', source: 'rules', progress: ['最新进展：Now reading the logs', '工具活动：bash × 2'] },
    session,
  })
  assert.equal(noise.ok, false)
  assert.equal(noise.skipped, true)
  assert.equal(kb.recall({ kind: 'progress' }).count, 1)
  await kb.dispose()
})

test('规则稿自动沉淀：标题取每条结论的主题而非项目名，长文保留完整句子', async () => {
  const kb = createKnowledgeBase({ storageFile: storageIn('kb-topic-title.json') })
  const session = { sessionId: 's-topic', title: '解压缩', cwd: 'E:\\work\\解压缩' }
  const first = kb.ingestReport({
    report: {
      id: 'r-topic-1', source: 'rules', title: '解压缩',
      progress: ['最新进展：独立审核完成，产物与证据齐全，但两项验收尚未满足。'],
    },
    session: { ...session, sessionId: 's-topic-a' },
  })
  const second = kb.ingestReport({
    report: {
      id: 'r-topic-2', source: 'rules', title: '会话 s-topic',
      progress: ['最新进展：复算性能基线，确认第 4 轮优化提升 12%。'],
    },
    session: { ...session, sessionId: 's-topic-b' },
  })
  assert.equal(first.ok, true)
  assert.equal(second.ok, true)
  assert.equal(first.note.title, '会话进展：独立审核完成，产物与证据齐全，但两项验收尚未满足')
  assert.equal(second.note.title, '会话进展：复算性能基线，确认第 4 轮优化提升 12%')
  assert.notEqual(first.note.title, second.note.title)
  assert.doesNotMatch(first.note.title, /^会话进展：解压缩/)

  const sentences = Array.from({ length: 40 }, (_, index) => '第' + (index + 1) + '项检查已完成并通过回归。').join('')
  const longText = '## 执行回执\n\n' + sentences
  const report = buildRuleReport({
    sessionId: 's-topic',
    meta: { title: '解压缩', cwd: 'E:\\work\\解压缩' },
    digest: { textCount: 1, toolCalls: 0, tools: {}, toolErrors: [], texts: [longText], latestText: longText, lastTurnEnd: null },
    generatedAt: '2026-12-21T00:00:00Z',
  })
  report.source = 'rules'
  const third = kb.ingestReport({ report, session })
  assert.equal(third.ok, true)
  assert.ok(third.note.content.length < 400, '知识条目是提炼后的结论，不再是 906 字截断稿')
  assert.match(third.note.content, /^进展：\n- 第1项检查已完成并通过回归。 第2项检查已完成并通过回归。 第3项检查已完成并通过回归。$/u)
  assert.equal(third.note.title, '会话进展：第1项检查已完成并通过回归')
  assert.doesNotMatch(third.note.content, /第4项|…$/)
  await kb.dispose()
})

test('compactReports：先备份再清理无结论旧报告，保留有效报告、会话游标与实时开关，重复调用幂等', async () => {
  const file = storageIn('timeline-compact.json')
  const raw = {
    version: 1,
    savedAt: '2026-12-16T08:30:00.000Z',
    realtimeEnabled: true,
    sessions: { 'sess-1': { cursor: 5, title: 'alpha', cwd: 'E:\\work\\alpha', lastEventAt: 1000, lastReportAt: 2000, lastAutoAt: 2000, eventCount: 5 } },
    reports: [
      { id: 'tlr-keep', sessionId: 'sess-1', source: 'rules', title: 'alpha', generatedAt: 2000, progress: ['最新进展：完成知识库整合。'] },
      { id: 'tlr-noise', sessionId: 'sess-1', source: 'rules', title: 'alpha', generatedAt: 1500, progress: ['工具活动：bash × 2'] },
      { id: 'tlr-now', sessionId: 'sess-1', source: 'rules', title: 'alpha', generatedAt: 1800, progress: ['最新进展：Now checking logs'] },
    ],
  }
  writeFileSync(file, JSON.stringify(raw, null, 2), 'utf8')
  const manager = createTimelineReportManager({
    ctx: { on: () => () => {} },
    cfg: { timelineReportsEnabled: false, timelineReportMode: 'rules' },
    getSelection: () => null,
    storageFile: file,
  })
  try {
    const result = await manager.compactReports()
    assert.equal(result.before, 3)
    assert.equal(result.kept, 1)
    assert.equal(result.removed, 2)
    assert.ok(result.backupFile && existsSync(result.backupFile))
    const backup = JSON.parse(readFileSync(result.backupFile, 'utf8'))
    assert.equal(backup.reports.length, 3)
    assert.equal(backup.sessions['sess-1'].cursor, 5)
    assert.equal(backup.realtimeEnabled, true)
    assert.equal(backup.backupReason.includes('compactReports'), true)
    await manager.flush()
    const current = JSON.parse(readFileSync(file, 'utf8'))
    assert.deepEqual(current.reports.map((item) => item.id), ['tlr-keep'])
    assert.equal(current.sessions['sess-1'].cursor, 5)
    assert.equal(current.realtimeEnabled, true)
    assert.equal(manager.overview().reports.length, 1)
    assert.equal(manager.realtimeStatus().enabled, true)
    const backupsBefore = readdirSync(SANDBOX).filter((name) => name.startsWith('timeline-compact.history-')).length
    const again = await manager.compactReports()
    assert.equal(again.before, 1)
    assert.equal(again.kept, 1)
    assert.equal(again.removed, 0)
    assert.equal(again.backupFile, null)
    assert.equal(readdirSync(SANDBOX).filter((name) => name.startsWith('timeline-compact.history-')).length, backupsBefore)
  } finally {
    await manager.dispose()
  }
})

function mockCtx() {
  const tools = []
  const routes = []
  const disposers = []
  return {
    tools, routes, disposers,
    ctx: {
      tools: { register(tool) { tools.push(tool); return () => {} } },
      systemPrompt: { section() { return () => {} } },
      webServer: { register(route) { routes.push(route); return () => {} } },
      effect(factory) {
        const dispose = factory()
        disposers.push(typeof dispose === 'function' ? dispose : () => {})
        return () => {}
      },
      logger: { info() {}, warn() {}, error() {}, debug() {} },
    },
  }
}

function callRoute(route, { method = 'GET', body, remote = '127.0.0.1', url = '/api/dsh-bao/knowledge' } = {}) {
  return new Promise((resolve, reject) => {
    const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))])
    req.method = method
    req.url = url
    req.headers = { host: '127.0.0.1:47825' }
    req.socket = { remoteAddress: remote }
    const res = {
      statusCode: 200,
      headers: {},
      setHeader(key, value) { this.headers[String(key).toLowerCase()] = value },
      end(chunk) {
        resolve({ status: this.statusCode, json: JSON.parse(String(chunk)) })
      },
    }
    Promise.resolve(route.handler(req, res)).catch(reject)
  })
}

test('工具与 HTTP 接入：白名单字段、loopback 限制、写入后落盘', async () => {
  const mock = mockCtx()
  apply(mock.ctx, { apiBase: 'http://127.0.0.1:9', pollMinutes: 60 })
  try {
    const tool = mock.tools.find((item) => item.name === 'bao_knowledge')
    assert.ok(tool)
    const route = mock.routes.find((item) => item.path === '/api/dsh-bao/knowledge')
    assert.ok(route)

    const remembered = await tool.execute({
      action: 'remember', kind: 'preference', project: '项目丙', title: '汇报偏好',
      content: '汇报先给结论，再给证据；不要贴整张任务卡。',
    })
    assert.equal(remembered.action, 'remember')
    assert.equal(remembered.ok, true)
    assert.match(tool.output.render({}, remembered)[0].text, /已记住/)
    const recalled = await tool.execute({ action: 'recall', query: '汇报 结论', project: '项目丙' })
    assert.equal(recalled.count, 1)
    assert.match(tool.output.render({}, recalled)[0].text, /汇报先给结论/)

    const file = join(SANDBOX, 'storages', 'dsh-bao', 'knowledge.json')
    assert.equal(existsSync(file), true, '工具写入后必须已落盘')

    const viaGet = await callRoute(route, { url: '/api/dsh-bao/knowledge?query=' + encodeURIComponent('汇报') })
    assert.equal(viaGet.status, 200)
    assert.equal(viaGet.json.count, 1)

    // POST 只透传白名单：伪造来源、sourceKey、cwd 一律丢弃
    const viaPost = await callRoute(route, {
      method: 'POST',
      body: {
        action: 'remember', kind: 'fact', project: '项目丙', title: '面板写入',
        content: '面板只能写普通显式知识。', sourceKey: 'session:fake', source: { origin: 'report' }, cwd: 'C:\\伪造',
      },
    })
    assert.equal(viaPost.status, 200)
    assert.equal(viaPost.json.note.sourceKey, '')
    assert.equal(viaPost.json.note.source.origin, 'manual')
    assert.equal(viaPost.json.note.source.cwd, undefined)

    const badAction = await callRoute(route, { method: 'POST', body: { action: 'drop-all' } })
    assert.equal(badAction.status, 400)
    assert.match(badAction.json.error, /consolidate/)
    const forbidden = await callRoute(route, { method: 'GET', remote: '10.0.0.8' })
    assert.equal(forbidden.status, 403)
    const consolidated = await callRoute(route, { method: 'POST', body: { action: 'consolidate', compact: false, sourceKey: 'session:fake' } })
    assert.equal(consolidated.status, 200)
    assert.equal(consolidated.json.action, 'consolidate')
    assert.equal(consolidated.json.compacted, undefined)
    assert.equal(readFileSync(file, 'utf8').includes('session:fake'), false)
    const rendered = tool.output.render({}, { ...consolidated.json, compacted: { before: 12, kept: 4, removed: 8, backupFile: 'backup.json' } })[0].text
    assert.match(rendered, /历史报告回填/)
    assert.match(rendered, /历史备份：读取 0 \/ 0 份/)
    assert.match(rendered, /备份/)
    assert.doesNotMatch(rendered, /内部内部/)
  } finally {
    for (const dispose of mock.disposers) await dispose()
  }
})

const assistant = (content) => ({
  type: 'assistant/message',
  data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: content }], source: { kind: 'model', provider: 'p', model: 'm' } }, stream: [] },
})
const turnEnd = { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }

test('时间线 onReport 旁路：报告生成后沉淀知识；回调抛错不影响报告', async () => {
  const kb = createKnowledgeBase({ storageFile: storageIn('kb-onreport.json') })
  const timelineFile = storageIn('timeline-onreport.json')
  const captured = []
  const ctx = {
    on: () => () => {},
    get: () => undefined,
  }
  const manager = createTimelineReportManager({
    ctx,
    cfg: { timelineReportsEnabled: false, timelineReportMode: 'rules' },
    getSelection: () => null,
    storageFile: timelineFile,
    onReport: ({ report, session }) => {
      captured.push({ reportId: report.id, sessionId: session.sessionId })
      return kb.ingestReport({ report, session })
    },
  })
  const session = {
    id: 'sess-onreport1',
    header: { id: 'sess-onreport1', cwd: 'E:\\work\\onreport' },
    snapshotEvents() { return [] },
  }
  manager._recordEvent(session, assistant('完成知识库接线，测试待跑。'))
  manager._recordEvent(session, turnEnd)
  const first = await manager.generate({ sessionId: 'sess-onreport1' })
  assert.equal(first.created, true)
  assert.equal(captured.length, 1)
  assert.equal(captured[0].reportId, first.report.id)
  const stored = kb.recall({ kind: 'progress', project: 'onreport' })
  assert.equal(stored.count, 1)
  assert.match(stored.notes[0].content, /完成知识库接线/)
  assert.equal(stored.notes[0].source.origin, 'report')
  assert.equal(stored.notes[0].source.reportId, first.report.id)

  manager._recordEvent(session, assistant('测试通过，可以交付。'))
  manager._recordEvent(session, turnEnd)
  const second = await manager.generate({ sessionId: 'sess-onreport1' })
  assert.equal(second.created, true)
  assert.equal(captured.length, 2)
  const updated = kb.recall({ kind: 'progress', project: 'onreport' })
  assert.equal(updated.count, 1)
  assert.match(updated.notes[0].content, /测试通过/)
  await manager.flush()
  await kb.flush()
  await manager.dispose()
  await kb.dispose()

  const throwing = createTimelineReportManager({
    ctx,
    cfg: { timelineReportsEnabled: false, timelineReportMode: 'rules' },
    getSelection: () => null,
    storageFile: storageIn('timeline-throwing.json'),
    onReport: () => { throw new Error('模拟知识库故障') },
  })
  throwing._recordEvent(session, assistant('这条进展依然应该生成报告。'))
  throwing._recordEvent(session, turnEnd)
  const ok = await throwing.generate({ sessionId: 'sess-onreport1' })
  assert.equal(ok.created, true)
  await throwing.dispose()
})
