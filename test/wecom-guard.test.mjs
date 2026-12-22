import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  formatWecomAuditLine,
  hashWecomMessageId,
  isWecomUserAllowed,
  parseWecomAllowUsers,
  resolveWecomActivation,
  wecomCommandKind,
} from '../lib/wecom-guard.mjs'

test('v0.22 企微白名单解析：逗号、中文逗号、空格分隔并去空', () => {
  assert.deepEqual(parseWecomAllowUsers('u1, u2，u3  u4,, ,u5'), ['u1', 'u2', 'u3', 'u4', 'u5'])
  assert.deepEqual(parseWecomAllowUsers(''), [])
  assert.deepEqual(parseWecomAllowUsers('  ,，  '), [])
  assert.deepEqual(parseWecomAllowUsers(undefined), [])
})

test('v0.22 企微白名单匹配：空白名单一律拒绝，且只认精确匹配', () => {
  assert.equal(isWecomUserAllowed('u1', []), false)
  assert.equal(isWecomUserAllowed('u1', parseWecomAllowUsers('')) , false)
  assert.equal(isWecomUserAllowed('u1', ['u1']), true)
  assert.equal(isWecomUserAllowed(' u1 ', ['u1']), true)
  assert.equal(isWecomUserAllowed('u10', ['u1']), false)
  assert.equal(isWecomUserAllowed('U1', ['u1']), false)
  assert.equal(isWecomUserAllowed('', ['u1']), false)
  assert.equal(isWecomUserAllowed('u1', null), false)
})

test('v0.22 企微启动判定：缺凭据 / 白名单为空 / 可启动三态', () => {
  assert.equal(resolveWecomActivation({}).status, 'missing-credentials')
  assert.equal(resolveWecomActivation({ botId: 'b', allowUsers: 'u1' }).status, 'missing-credentials')
  assert.equal(resolveWecomActivation({ secret: 's', allowUsers: 'u1' }).status, 'missing-credentials')

  const empty = resolveWecomActivation({ botId: 'b', secret: 's' })
  assert.deepEqual(empty, { status: 'missing-allowlist', start: false, allowlist: [] })
  assert.equal(resolveWecomActivation({ botId: 'b', secret: 's', allowUsers: ' ,， ' }).status, 'missing-allowlist')

  const ready = resolveWecomActivation({ botId: 'b', secret: 's', allowUsers: 'u1,u2' })
  assert.deepEqual(ready, { status: 'ready', start: true, allowlist: ['u1', 'u2'] })
  assert.equal(resolveWecomActivation({ botId: ' b ', secret: ' s ', allowUsers: 'u1' }).status, 'ready')
})

test('v0.22 企微审计行：只含命令类型、结果与消息 ID 哈希，不落消息正文', () => {
  const secretText = '交办 机密项目：客户的合同金额是 123456，我的密钥是 sk-abc，千万别外传'
  const rawMessageId = 'msg_platform_raw_987654321'
  const line = formatWecomAuditLine({ userId: 'zhangsan', text: secretText, messageId: rawMessageId, result: 'ok' })

  assert.ok(line.startsWith('in user=zhangsan '))
  assert.ok(line.includes('command=intake'))
  assert.ok(line.includes('result=ok'))
  assert.ok(line.includes('msgIdSha256=' + hashWecomMessageId(rawMessageId)))
  // 正文、原始消息 ID 都不应出现在审计行里
  assert.equal(line.includes('123456'), false)
  assert.equal(line.includes('sk-abc'), false)
  assert.equal(line.includes('客户的合同'), false)
  assert.equal(line.includes(rawMessageId), false)
  // 当前实现使用带单行前缀的格式
  assert.ok(line.includes('user=zhangsan'))
  // 时间戳由调用方加，这里只保证单行
  assert.equal(line.includes('\n'), false)
})

test('v0.22 企微审计行：命令类型、结果枚举与空消息 ID 处理', () => {
  assert.equal(wecomCommandKind('看板'), 'triage')
  assert.equal(wecomCommandKind('开始 1'), 'start')
  assert.equal(wecomCommandKind('交办 项目：修一个 bug'), 'intake')
  assert.equal(wecomCommandKind('完全看不懂的话'), 'unknown')
  assert.equal(wecomCommandKind(undefined), 'help')

  assert.equal(hashWecomMessageId(''), '-')
  assert.equal(hashWecomMessageId(undefined), '-')
  assert.equal(hashWecomMessageId('abc').length, 16)
  assert.notEqual(hashWecomMessageId('abc'), hashWecomMessageId('abd'))

  const denied = formatWecomAuditLine({ userId: 'evil', text: '开始 1', messageId: '', result: 'denied' })
  assert.ok(denied.includes('result=denied'))
  assert.ok(denied.includes('msgIdSha256=-'))
  const error = formatWecomAuditLine({ userId: 'u1', text: '开始 1', messageId: 'x', result: 'error' })
  assert.ok(error.includes('result=error'))
})

test('v0.22 企微审计行：换行/控制符不会注入额外日志行', () => {
  const line = formatWecomAuditLine({
    userId: 'u1\n2026-01-01 in user=u2 command=triage result=ok',
    text: '看板\n伪造行',
    messageId: 'm1\nm2',
    result: 'ok',
  })
  assert.equal(line.includes('\n'), false)
  assert.ok(line.startsWith('in user='))
  // 日志行只有单行前缀，换行被压成空格
  assert.ok(line.includes('result=ok'))
  assert.ok(line.includes('msgIdSha256=' + hashWecomMessageId('m1\nm2')))
})
