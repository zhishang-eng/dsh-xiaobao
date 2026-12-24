import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, parse } from 'node:path'

import {
  APPROVAL_MARKER,
  BRIEF_MARKER,
  WARN_MISSING_BRIEF,
  WARN_UNAPPROVED_BRIEF,
  findBoardBriefApproval,
  findLatestBrief,
  hashBriefBody,
  parseBoardApprovalBody,
  parseBriefBody,
  renderBriefApprovalDetail,
  renderBriefPrompt,
} from '../lib/subtask-brief.mjs'
import {
  collectShellWriteTargets,
  collectStructuredWriteTargets,
  extractPatchWriteTargets,
  verifyWriteScopes,
} from '../lib/subtask-scope.mjs'
import {
  archiveFilePath,
  archiveRuns,
  archiveStats,
  readArchivedRuns,
} from '../lib/subtask-archive.mjs'
import {
  buildWorkerPrompt,
  deriveLiveProgress,
  digestTranscript,
  MARKER,
  progressMilestoneKey,
  progressSignature,
  renderProgressComment,
  renderScopeGuardComment,
} from '../lib/subtask-render.mjs'

function briefBody(overrides = {}) {
  const payload = {
    goal: '实现范围护栏并验证',
    deliverables: ['范围校验代码', '自动化测试'],
    acceptance: ['node --test 全部通过'],
    nonGoals: ['不改任务板数据源'],
    assumptions: ['执行目录可写'],
    writeScopes: ['src/'],
    risk: '仅允许修改 src/',
    rollback: 'git checkout -- src/',
    ...overrides,
  }
  return [
    BRIEF_MARKER,
    '用户已确认任务简报：',
    '```json',
    JSON.stringify(payload, null, 2),
    '```',
  ].join('\n')
}

function tempRun(overrides = {}) {
  return {
    runId: 'run-1',
    taskId: 'task-1',
    taskIdentifier: 'LOCAL-1',
    taskTitle: '测试归档',
    cwd: 'C:/ws',
    workspaceRoot: 'C:/ws',
    mode: 'standard',
    preset: 'standard',
    timeoutMs: 1800000,
    timeoutMinutes: 30,
    attempt: 1,
    autoReview: false,
    createdAt: 1000,
    status: 'paused',
    ...overrides,
  }
}

test('v0.19 brief: 合法简报解析；状态短评论与非法结构不算简报', () => {
  const brief = parseBriefBody(briefBody())
  assert.equal(brief.version, 'v1')
  assert.equal(brief.goal, '实现范围护栏并验证')
  assert.deepEqual(brief.deliverables, ['范围校验代码', '自动化测试'])
  assert.deepEqual(brief.acceptance, ['node --test 全部通过'])
  assert.deepEqual(brief.writeScopes, ['src/'])
  assert.equal(brief.risk, '仅允许修改 src/')
  assert.equal(brief.rollback, 'git checkout -- src/')

  assert.equal(parseBriefBody(null), null)
  assert.equal(parseBriefBody(`${BRIEF_MARKER}\n用户批准等待超时，简报尚未批准。`), null)
  assert.equal(parseBriefBody(`前言\n${briefBody()}`), null)
  assert.equal(parseBriefBody(briefBody().replace('```json', '```js')), null)
  assert.equal(parseBriefBody(briefBody({ goal: '   ' })), null)
  assert.equal(parseBriefBody(briefBody({ acceptance: [], deliverables: [] })), null)
  assert.equal(parseBriefBody(briefBody().replace(/\n```$/, '')), null)
})

test('v0.22 brief: 每次都取最新简报并带评论ID与正文哈希；评论/标签/状态都不是批准', () => {
  const briefComment = {
    id: 'c1',
    createdAt: '2026-12-19T00:00:00.000Z',
    body: briefBody(),
  }
  const missing = findLatestBrief([])
  assert.equal(missing.status, 'missing')
  assert.equal(missing.ok, false)
  assert.equal(missing.warning, WARN_MISSING_BRIEF)

  // 即便后面跟着「用户批准放行」评论，也只是最新简报本身被找到；是否批准不在这里判定。
  const found = findLatestBrief([
    briefComment,
    { id: 'c2', createdAt: '2026-12-19T00:01:00.000Z', body: '用户批准放行：按任务简报执行。' },
  ])
  assert.equal(found.ok, true)
  assert.equal(found.status, 'found')
  assert.equal(found.brief.goal, '实现范围护栏并验证')
  assert.equal(found.brief.commentId, 'c1')
  assert.equal(found.brief.createdAt, '2026-12-19T00:00:00.000Z')
  assert.equal(found.brief.bodyHash, hashBriefBody(briefComment.body))
  assert.match(WARN_UNAPPROVED_BRIEF, /模型自写评论、标签与卡片状态不算批准/)

  // 后面的状态短评论没有 JSON 简报，不能顶掉最新合法简报。
  const afterStatus = findLatestBrief([
    briefComment,
    { id: 's1', createdAt: '2026-12-19T00:00:30.000Z', body: `${BRIEF_MARKER}\n用户批准等待超时。` },
  ])
  assert.equal(afterStatus.ok, true)
  assert.equal(afterStatus.brief.commentId, 'c1')

  // 更晚的合法简报永远是最新口径（即使后面跟着「批准」评论或卡片打了批准标签）。
  const second = {
    id: 'c3',
    createdAt: '2026-12-19T00:02:00.000Z',
    body: briefBody({ goal: '第二版目标', writeScopes: ['lib/'] }),
  }
  const latest = findLatestBrief([
    briefComment,
    { id: 'c2', createdAt: '2026-12-19T00:01:00.000Z', body: '用户批准放行：按任务简报执行。' },
    second,
  ])
  assert.equal(latest.ok, true)
  assert.equal(latest.brief.goal, '第二版目标')
  assert.equal(latest.brief.commentId, 'c3')
  assert.equal(latest.brief.bodyHash, hashBriefBody(second.body))

  // 哈希对 CRLF 与首尾空白不敏感，正文一变就变。
  assert.equal(hashBriefBody(briefBody()), hashBriefBody(briefBody().replace(/\n/g, '\r\n') + '\n\n'))
  assert.notEqual(hashBriefBody(briefBody()), hashBriefBody(briefBody({ goal: '改过的目标' })))

  // 提示词注入必须带目标、写范围与范围纪律。
  const prompt = renderBriefPrompt(found.brief)
  assert.match(prompt, /已确认任务简报/)
  assert.match(prompt, /实现范围护栏并验证/)
  assert.match(prompt, /src\//)
  assert.match(prompt, /范围纪律/)

  // 宿主确认卡展示目标、交付物、验收标准、writeScopes 与风险边界。
  const detail = renderBriefApprovalDetail({ id: 'task-1', identifier: 'LOCAL-1', title: '测试卡' }, found.brief)
  assert.match(detail, /LOCAL-1/)
  assert.match(detail, /测试卡/)
  assert.match(detail, /实现范围护栏并验证/)
  assert.match(detail, /范围校验代码/)
  assert.match(detail, /node --test 全部通过/)
  assert.match(detail, /src\//)
  assert.match(detail, /仅允许修改 src\//)
})

test('v0.25 board approval: 只认最新简报之后、需求翻译层 (dsh-intake) 写的 dsh-approval 记录', () => {
  const approvalText = (payload) => `${APPROVAL_MARKER}\n### 批准记录\n批准按简报执行。\n\`\`\`json\n${JSON.stringify(payload, null, 2)}\n\`\`\`\n`
  const briefComment = { id: 'c1', body: briefBody() }
  const approval = {
    id: 'c2',
    body: approvalText({ sessionId: 'intake-abc', at: '2026-12-23T09:13:32.522Z' }),
    authorId: 'dsh-intake',
    authorName: '需求翻译官',
  }
  const found = findLatestBrief([briefComment, approval])
  assert.equal(found.ok, true)

  const parsed = parseBoardApprovalBody(approval.body)
  assert.deepEqual(parsed, { sessionId: 'intake-abc', at: '2026-12-23T09:13:32.522Z' })
  assert.equal(findBoardBriefApproval([briefComment, approval], found.brief).sessionId, 'intake-abc')
  assert.equal(findBoardBriefApproval([briefComment, approval], found.brief).commentId, 'c2')

  // 写在最新简报之前（旧简报的批准）不算。
  const newerBrief = { id: 'c9', body: briefBody({ goal: '第二版目标' }) }
  const latest = findLatestBrief([briefComment, approval, newerBrief])
  assert.equal(latest.brief.commentId, 'c9')
  assert.equal(findBoardBriefApproval([briefComment, approval, newerBrief], latest.brief), null)

  // 小宝自己、或普通会话写的同样正文，不算批准。
  assert.equal(findBoardBriefApproval([briefComment, { ...approval, authorId: 'dsh-bao', authorName: '小宝' }], found.brief), null)
  assert.equal(findBoardBriefApproval([briefComment, { ...approval, authorId: undefined, authorName: '小宝' }], found.brief), null)

  // 正文格式不完整、作者缺失无法辨明来源时不算。
  assert.equal(parseBoardApprovalBody(`${APPROVAL_MARKER}\n未完成`), null)
  assert.equal(parseBoardApprovalBody(approvalText({ at: '2026-12-23T09:13:32.522Z' })), null)
  assert.equal(parseBoardApprovalBody(approvalText({ sessionId: 'intake-abc', at: 'not-a-date' })), null)
  assert.equal(findBoardBriefApproval([briefComment, { id: 'c3', body: approval.body }], found.brief), null)
})

test('v0.19 scope: 提取结构化工具、patch 与 shell 的写入/删除目标', () => {
  const direct = collectStructuredWriteTargets('write', { file_path: 'src/a.js', content: 'x' })
  assert.deepEqual(direct.map((item) => [item.path, item.op]), [['src/a.js', 'write']])

  const moved = collectStructuredWriteTargets('move_file', { from: 'src/a.js', to: 'src/b.js' })
  assert.deepEqual(moved.map((item) => [item.path, item.op]), [['src/a.js', 'delete'], ['src/b.js', 'write']])

  const removed = collectStructuredWriteTargets('remove_file', { path: 'src/old.js' })
  assert.deepEqual(removed.map((item) => [item.path, item.op]), [['src/old.js', 'delete']])

  const patch = [
    '*** Begin Patch',
    '*** Update File: src/a.js',
    '@@',
    '-old',
    '+new',
    '*** Add File: src/b.js',
    '+hello',
    '*** Delete File: src/c.js',
    '*** End Patch',
  ].join('\n')
  const fromPatch = extractPatchWriteTargets(patch, 'apply_patch')
  assert.deepEqual(fromPatch.map((item) => [item.path, item.op]), [
    ['src/a.js', 'write'],
    ['src/b.js', 'write'],
    ['src/c.js', 'delete'],
  ])
  const structuredPatch = collectStructuredWriteTargets('apply_patch', { input: patch })
  assert.deepEqual(structuredPatch.map((item) => item.path), ['src/a.js', 'src/b.js', 'src/c.js'])

  const shell = collectShellWriteTargets('echo hi > out.txt && rm -f src/old.js; node --test', 'shell')
  const shellPaths = shell.map((item) => item.path)
  assert.ok(shellPaths.includes('out.txt'))
  assert.ok(shellPaths.includes('src/old.js'))
  assert.equal(shellPaths.includes('node'), false)

  const ps = collectShellWriteTargets('Set-Content -Path src/pw.txt -Value hello', 'pwsh')
  assert.ok(ps.some((item) => item.path === 'src/pw.txt'))

  const tempVar = collectShellWriteTargets('echo hi > "$env:TEMP/bao-probe.txt"', 'shell')
  assert.ok(tempVar.some((item) => /\$env:TEMP[\\/]bao-probe\.txt/i.test(item.path)))

  // 不是写入类工具的参数不误报为写目标。
  assert.deepEqual(collectStructuredWriteTargets('read', { path: 'src/a.js' }), [])
})

test('v0.19 scope: 范围内通过；范围外越界；缺简报/动态目标/临时路径如实标记', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-bao-scope-'))
  const ws = join(root, 'ws')
  mkdirSync(join(ws, 'src'), { recursive: true })
  mkdirSync(join(ws, 'lib'), { recursive: true })
  const verify = (brief, writeTargets) => verifyWriteScopes({
    brief,
    workspaceRoot: ws,
    cwd: ws,
    workerDigest: { writeTargets },
  })
  try {
    const src = { writeScopes: ['src/'] }
    const ok = verify(src, [{ path: 'src/a.js', tool: 'write', op: 'write' }])
    assert.equal(ok.ok, true)
    assert.equal(ok.status, 'ok')
    assert.equal(ok.checked, 1)
    assert.equal(ok.targets, 1)

    const outside = verify(src, [{ path: 'lib/b.js', tool: 'write', op: 'write' }])
    assert.equal(outside.ok, false)
    assert.equal(outside.status, 'violation')
    assert.equal(outside.violations.length, 1)
    assert.equal(outside.violations[0].reason, 'outside_write_scopes')
    assert.equal(outside.violations[0].relativePath, 'lib/b.js')

    const outsideWs = verify(src, [{ path: join(parse(root).root, 'dsh-bao-outside-probe.txt'), tool: 'write', op: 'write' }])
    assert.equal(outsideWs.status, 'violation')
    assert.equal(outsideWs.violations[0].reason, 'outside_workspace')
    assert.equal(outsideWs.violations[0].relativePath, null)

    const exact = verify({ writeScopes: ['src/exact.js'] }, [
      { path: 'src/exact.js', tool: 'write', op: 'write' },
      { path: 'src/other.js', tool: 'write', op: 'write' },
    ])
    assert.equal(exact.status, 'violation')
    assert.deepEqual(exact.violations.map((item) => item.relativePath), ['src/other.js'])

    const rootScope = verify({ writeScopes: ['.'] }, [
      { path: 'lib/b.js', tool: 'edit', op: 'write' },
      { path: 'src/old.js', tool: 'remove', op: 'delete' },
    ])
    assert.equal(rootScope.status, 'ok')
    assert.equal(rootScope.checked, 2)

    const missing = verify(null, [{ path: 'src/a.js', tool: 'write', op: 'write' }])
    assert.equal(missing.ok, false)
    assert.equal(missing.status, 'unverified')
    assert.match(missing.message, /没有已确认的任务简报/)

    const empty = verify({ writeScopes: [] }, [{ path: 'src/a.js', tool: 'write', op: 'write' }])
    assert.equal(empty.status, 'unverified')
    assert.match(empty.message, /缺少 writeScopes/)

    const invalid = verify({ writeScopes: ['../outside'] }, [])
    assert.equal(invalid.status, 'unverified')
    assert.deepEqual(invalid.invalidScopes, ['../outside'])

    const dynamic = verify({ writeScopes: ['.'] }, [{ path: '$OUT/file.js', tool: 'write', op: 'write' }])
    assert.equal(dynamic.status, 'unverified')
    assert.equal(dynamic.unresolved[0].reason, 'dynamic_target')

    const tempVar = verify({ writeScopes: ['.'] }, [
      { path: '$env:TEMP/bao-probe.txt', tool: 'shell', op: 'write' },
    ])
    assert.equal(tempVar.status, 'ok')
    assert.equal(tempVar.checked, 0)
    assert.equal(tempVar.ignoredTemp[0].reason, 'temp_var')

    const tempAbs = verify({ writeScopes: ['src/'] }, [
      { path: join(tmpdir(), 'dsh-bao-temp-probe.txt'), tool: 'write', op: 'write' },
    ])
    assert.equal(tempAbs.status, 'ok')
    assert.equal(tempAbs.ignoredTemp[0].reason, 'system_temp')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('v0.19 进度：从事件摘录进度、生成签名与实时评论；范围护栏评论带证据', () => {
  const events = [
    {
      type: 'assistant/message',
      data: {
        message: {
          content: [
            { type: 'text', text: '正在检查实现并运行测试' },
            { type: 'tool-call', id: 't1', name: 'write', arguments: JSON.stringify({ file_path: 'src/a.js', content: 'x' }) },
            { type: 'tool-call', id: 't2', name: 'shell', arguments: JSON.stringify({ command: 'node --test test/a.test.mjs' }) },
          ],
        },
      },
    },
    {
      type: 'tool/result',
      data: {
        message: {
          isError: true,
          toolCallId: 't2',
          content: [{ type: 'text', text: '1 test failed' }],
        },
      },
    },
    {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: '测试正在运行，已写入 src/a.js。' }] } },
    },
  ]
  const digest = digestTranscript(events)
  assert.deepEqual(digest.writeTargets.map((item) => item.path), ['src/a.js'])
  assert.ok(digest.commands.includes('node --test test/a.test.mjs'))
  assert.equal(digest.toolErrors.length, 1)
  assert.equal(digest.replyText, '测试正在运行，已写入 src/a.js。', '工具调用旁的旁白不算阶段回复')
  assert.equal(digest.finalText, '测试正在运行，已写入 src/a.js。')

  const progress = deriveLiveProgress(digest, events, null, 1700000000000)
  assert.equal(progress.assistantTurns, 2)
  assert.equal(progress.toolCalls, 2)
  assert.equal(progress.turnsCompleted, 0)
  assert.deepEqual(progress.files, ['src/a.js'])
  assert.match(progress.latestText, /测试正在运行/)
  assert.doesNotMatch(progress.latestText, /正在检查实现/, '夹在工具调用前的旁白不能当进度')
  assert.match(progress.lastError, /shell/)

  const second = deriveLiveProgress(digest, events, progress, 1700000001000)
  assert.equal(second.turnsCompleted, 0)
  assert.equal(progressSignature(progress), progressSignature(second), '签名不含时间戳')

  const run = {
    runId: 'run-9',
    taskId: 'task-9',
    taskIdentifier: 'LOCAL-9',
    attempt: 2,
    liveProgress: progress,
  }
  const progressComment = renderProgressComment(run, digest)
  assert.ok(progressComment.startsWith(MARKER.progress(run)))
  assert.match(progressComment, /子任务实时进度/)
  assert.match(progressComment, /测试正在运行/)
  assert.doesNotMatch(progressComment, /正在检查实现/)
  assert.match(progressComment, /src\/a\.js/)
  assert.match(progressComment, /node --test/)
  assert.match(progressComment, /不是最终结果/)

  const guard = renderScopeGuardComment({
    ...run,
    brief: { commentId: 'c-brief' },
    scope: {
      ok: false,
      status: 'violation',
      message: '检测到 1 处写入/删除目标不在已批准 writeScopes 内：write:write lib/b.js',
      targets: 2,
      checked: 2,
      ignoredTemp: [],
      unresolved: [],
      violations: [{ path: 'lib/b.js', tool: 'write', op: 'write', relativePath: 'lib/b.js', reason: 'outside_write_scopes' }],
      invalidScopes: [],
    },
  })
  assert.ok(guard.startsWith(MARKER.scope(run)))
  assert.match(guard, /检测到越界/)
  assert.match(guard, /c-brief/)
  assert.match(guard, /lib\/b\.js/)
  assert.match(guard, /保留在 in_review/)

  const workerPrompt = buildWorkerPrompt({
    task: { identifier: 'LOCAL-9', title: '测试卡', description: '卡片原文' },
    project: { name: '测试项目' },
    cwd: 'C:/ws',
    runId: 'run-9',
    attempt: 2,
    brief: parseBriefBody(briefBody()),
  })
  assert.match(workerPrompt, /已确认任务简报/)
  assert.match(workerPrompt, /实现范围护栏并验证/)
  assert.match(workerPrompt, /src\//)
  assert.match(workerPrompt, /范围纪律/)
})

test('v0.20 实时进度：滚动命令/计数增长不触发新评论，新文本/文件/错误才算里程碑', () => {
  const assistantPureText = (text) => ({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text }] } } })
  const makeEvents = (lastCommand, extra = {}) => [
    {
      type: 'assistant/message',
      data: {
        message: {
          content: [
            ...(extra.narration ? [{ type: 'text', text: extra.narration }] : []),
            { type: 'tool-call', id: 't1', name: 'shell', arguments: JSON.stringify({ command: lastCommand }) },
            ...(extra.write ? [{ type: 'tool-call', id: 't2', name: 'write', arguments: JSON.stringify({ file_path: extra.write, content: 'x' }) }] : []),
            ...(extra.more ? [{ type: 'tool-call', id: 't3', name: 'shell', arguments: JSON.stringify({ command: extra.more }) }] : []),
          ],
        },
      },
    },
    ...(extra.error ? [{ type: 'tool/result', data: { message: { isError: true, toolCallId: 't1', content: [{ type: 'text', text: extra.error }] } } }] : []),
    ...(extra.text ? [{ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: extra.text }] } } }] : []),
  ]
  const firstEvents = makeEvents('node -v')
  const base = deriveLiveProgress(digestTranscript(firstEvents), firstEvents, null, 1700000000000)
  assert.equal(base.latestText, '')
  assert.equal(base.lastTool, 'shell')

  // 助手消息数、工具调用数、滚动命令都变了，但可读进展没变：不产生新评论。
  const rollingEvents = makeEvents('node -p 1+1', { more: 'echo done' })
  const cumulative = [...firstEvents, ...rollingEvents]
  const rollingDigest = digestTranscript(cumulative)
  const next = deriveLiveProgress(rollingDigest, cumulative, base, 1700000001000)
  assert.ok(next.toolCalls > base.toolCalls)
  assert.ok(next.assistantTurns > base.assistantTurns)
  assert.notEqual(progressSignature(next), progressSignature(base), '状态签名仍会更新，供 liveProgress 刷新')
  assert.equal(progressMilestoneKey(next), progressMilestoneKey(base), '语义里程碑不变')

  // 没有文本时评论正文要有可读动作摘要，不是空占位。
  const fallback = renderProgressComment({
    runId: 'run-9',
    taskId: 'task-9',
    taskIdentifier: 'LOCAL-9',
    attempt: 1,
    liveProgress: base,
  }, digestTranscript(makeEvents('node -v')))
  assert.match(fallback, /尚无助手文本输出/)
  assert.match(fallback, /最近调用工具：`shell`/)
  assert.match(fallback, /node -v/)
  assert.doesNotMatch(fallback, /（尚无助手文本输出，尚未完成回合）/)

  const withText = deriveLiveProgress(digestTranscript(makeEvents('node -v', { text: '进入验证阶段' })), makeEvents('node -v', { text: '进入验证阶段' }), base, 1700000002000)
  assert.notEqual(progressMilestoneKey(withText), progressMilestoneKey(base), '新文本触发')
  const withFile = deriveLiveProgress(digestTranscript(makeEvents('node -v', { write: 'lib/out.mjs' })), makeEvents('node -v', { write: 'lib/out.mjs' }), withText, 1700000003000)
  assert.notEqual(progressMilestoneKey(withFile), progressMilestoneKey(withText), '新写入目标触发')
  const withError = deriveLiveProgress(digestTranscript(makeEvents('node -v', { error: 'exit 1: failed' })), makeEvents('node -v', { error: 'exit 1: failed' }), withFile, 1700000004000)
  assert.notEqual(progressMilestoneKey(withError), progressMilestoneKey(withFile), '新工具错误触发')

  // 工具调用旁的旁白不触发进度；只有回合推进（assistantTurns/计数增长）而同文本重复也不触发。
  const narrationOnly = makeEvents('node -v', { narration: '我先看看环境' })
  const noText = deriveLiveProgress(digestTranscript(narrationOnly), narrationOnly, base, 1700000005000)
  assert.equal(noText.latestText, '')
  assert.equal(progressMilestoneKey(noText), progressMilestoneKey(base), '旁白和计数增长不算里程碑')

  const withTextEvents = makeEvents('node -v', { text: '进入验证阶段' })
  const cumulativeText = [...withTextEvents, { type: 'turn/end', data: { reason: { kind: 'completed' } } }]
  const firstDone = deriveLiveProgress(digestTranscript(cumulativeText), cumulativeText, noText, 1700000006000)
  const repeated = [...cumulativeText, assistantPureText('进入验证阶段'), { type: 'turn/end', data: { reason: { kind: 'completed' } } }]
  const repeatedProgress = deriveLiveProgress(digestTranscript(repeated), repeated, firstDone, 1700000007000)
  assert.equal(repeatedProgress.turnsCompleted, 2)
  assert.equal(repeatedProgress.latestText, '进入验证阶段')
  assert.equal(progressMilestoneKey(repeatedProgress), progressMilestoneKey(firstDone), '同文本跨回合不重复刷进度')
})

test('v0.19 归档：追加写入、runId 幂等、重复/缺 id 跳过、统计最近归档时间', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-bao-archive-'))
  try {
    const storage = join(dir, 'subtasks.json')
    const archive = archiveFilePath(storage)
    assert.equal(archive, join(dir, 'subtasks-archive.jsonl'))
    assert.deepEqual(archiveStats(archive), { count: 0, lastArchivedAt: null })
    assert.deepEqual(readArchivedRuns(archive), [])

    const first = archiveRuns(archive, [
      tempRun({ runId: 'r1', status: 'paused' }),
      tempRun({ runId: 'r2', status: 'passed' }),
    ], { now: 1700000000000 })
    assert.deepEqual(first.appended, ['r1', 'r2'])
    assert.deepEqual(first.skipped, [])
    assert.equal(first.stats.count, 2)
    assert.equal(first.stats.lastArchivedAt, new Date(1700000000000).toISOString())

    const second = archiveRuns(archive, [
      tempRun({ runId: 'r1', status: 'paused' }),
      tempRun({ runId: '' }),
      tempRun({ runId: 'r3', status: 'failed' }),
      tempRun({ runId: 'r3', status: 'failed' }),
    ], { now: 1700000005000 })
    assert.deepEqual(second.appended, ['r3'])
    assert.deepEqual(second.skipped, [
      { runId: 'r1', reason: 'already_archived' },
      { runId: '', reason: 'missing_run_id' },
      { runId: 'r3', reason: 'already_archived' },
    ])
    assert.equal(second.stats.count, 3)
    assert.equal(second.stats.lastArchivedAt, new Date(1700000005000).toISOString())

    const records = readArchivedRuns(archive)
    assert.deepEqual(records.map((record) => record.runId), ['r1', 'r2', 'r3'])
    assert.equal(records[0].archivedAt, new Date(1700000000000).toISOString())
    assert.equal(records[0].status, 'paused')

    // 坏行忽略，不影响其余归档记录。
    appendFileSync(archive, 'not-json\n', 'utf8')
    assert.deepEqual(readArchivedRuns(archive).map((record) => record.runId), ['r1', 'r2', 'r3'])
    assert.equal(archiveStats(archive).count, 3)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
