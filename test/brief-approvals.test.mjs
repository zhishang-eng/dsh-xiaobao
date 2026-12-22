import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createBriefApprovalLedger } from '../lib/brief-approvals.mjs'

const HASH_A = 'a'.repeat(64)
const HASH_B = 'b'.repeat(64)

test('v0.22 审批账本：只认任务+简报评论+正文哈希三项全等的宿主确认；重复确认幂等', () => {
  const ledger = createBriefApprovalLedger()
  const task = { taskId: 'task-1', identifier: 'LOCAL-1' }
  const brief = { commentId: 'c1', bodyHash: HASH_A }

  assert.equal(ledger.isApproved(task, brief), false, '未确认前不认可')
  assert.equal(ledger.isApproved(null, brief), false)
  assert.equal(ledger.isApproved(task, null), false)

  const record = ledger.approve(task, brief, { sessionId: 'root-session-1' })
  assert.equal(record.taskId, 'task-1')
  assert.equal(record.briefCommentId, 'c1')
  assert.equal(record.briefHash, HASH_A)
  assert.equal(record.approvedBy, 'host-userQuestions')
  assert.equal(record.sessionId, 'root-session-1')
  assert.ok(!Number.isNaN(Date.parse(record.approvedAt)))

  // run 上是 taskId，getTask 的卡上是 id，两种形态都应命中同一条记录。
  assert.equal(ledger.isApproved(task, brief), true)
  assert.equal(ledger.isApproved({ id: 'task-1' }, { commentId: 'c1', bodyHash: HASH_A }), true)
  // 评论 ID 为数字时按字符串比对。
  assert.equal(ledger.isApproved(task, { commentId: 1, bodyHash: HASH_A }), false)

  // 任一项不同都不命中：换卡、换评论、改正文（哈希变化）。
  assert.equal(ledger.isApproved({ id: 'task-2' }, brief), false)
  assert.equal(ledger.isApproved(task, { commentId: 'c2', bodyHash: HASH_A }), false)
  assert.equal(ledger.isApproved(task, { commentId: 'c1', bodyHash: HASH_B }), false)

  // 同一份简报再次确认不产生重复记录，返回既有记录。
  const again = ledger.approve({ id: 'task-1' }, brief, { sessionId: 'root-session-2' })
  assert.deepEqual(again, record)
  assert.equal(ledger.list().length, 1)

  // 缺字段不能写入。
  assert.throws(() => ledger.approve(task, { commentId: 'c1' }), /缺少任务 ID、评论 ID 或正文哈希/)
  assert.throws(() => ledger.approve(task, { commentId: 'c1', bodyHash: 'not-a-hash' }), /缺少任务 ID、评论 ID 或正文哈希/)
  assert.equal(ledger.list().length, 1)
})

test('v0.22 审批账本：落盘后可跨重载复用；损坏或伪造的记录 fail-closed，原文件隔离保留且禁止写入', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-bao-approvals-'))
  try {
    const file = join(dir, 'nested', 'brief-approvals.json')
    const task = { id: 'task-9' }
    const brief = { commentId: 'comment-9', bodyHash: HASH_A }

    const first = createBriefApprovalLedger({ file })
    assert.equal(first.error(), null)
    assert.equal(first.storageFile(), file)
    first.approve(task, brief, { sessionId: 'root-1' })
    assert.equal(first.isApproved(task, brief), true)

    // 新实例（模拟插件重载）读取同一文件仍命中。
    const second = createBriefApprovalLedger({ file })
    assert.equal(second.error(), null)
    assert.equal(second.isApproved(task, brief), true)
    assert.equal(second.isApproved(task, { commentId: 'comment-10', bodyHash: HASH_A }), false)
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(parsed.version, 1)
    assert.equal(parsed.approvals.length, 1)

    // 模型不能伪造审批来源：approvedBy 不是宿主确认的记录整份不被信任。
    const forgedFile = join(dir, 'forged.json')
    const forged = JSON.stringify({
      version: 1,
      approvals: [{
        taskId: 'task-9',
        briefCommentId: 'comment-9',
        briefHash: HASH_A,
        approvedAt: new Date().toISOString(),
        approvedBy: 'assistant',
      }],
    })
    writeFileSync(forgedFile, forged, 'utf8')
    const forgedLedger = createBriefApprovalLedger({ file: forgedFile })
    assert.match(forgedLedger.error(), /审批账本损坏/)
    assert.equal(forgedLedger.isApproved(task, brief), false)
    assert.throws(() => forgedLedger.approve(task, brief), /审批账本损坏/)
    const forgedCorrupt = forgedLedger.storageStatus().corruptFile
    assert.ok(forgedCorrupt && existsSync(forgedCorrupt), '损坏文件必须隔离保留')
    assert.equal(readFileSync(forgedCorrupt, 'utf8'), forged, '隔离副本必须与原损坏内容逐字节一致')
    assert.equal(existsSync(forgedFile), false, '损坏的主文件不应留在原路径被当作有效账本')

    // 非法 JSON 同样 fail-closed，原文件不被覆盖。
    const brokenFile = join(dir, 'broken.json')
    writeFileSync(brokenFile, '{not json', 'utf8')
    const broken = createBriefApprovalLedger({ file: brokenFile })
    assert.match(broken.error(), /审批账本损坏/)
    assert.equal(broken.isApproved(task, brief), false)
    assert.throws(() => broken.approve(task, brief), /审批账本损坏/)
    assert.equal(readFileSync(broken.storageStatus().corruptFile, 'utf8'), '{not json')
    assert.ok(existsSync(brokenFile + '.degraded'), '无可用备份时留下降级标记')

    // 缺 approvals 数组也是损坏。
    const missingArrayFile = join(dir, 'missing-array.json')
    writeFileSync(missingArrayFile, JSON.stringify({ version: 1 }), 'utf8')
    const missingArray = createBriefApprovalLedger({ file: missingArrayFile })
    assert.match(missingArray.error(), /审批账本损坏/)
    assert.equal(missingArray.isApproved(task, brief), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
