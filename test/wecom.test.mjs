import { test } from 'node:test'
import assert from 'node:assert/strict'
import { classifyFrame, decodeFrames, encodeFrame } from '../lib/wecom.mjs'

function serverFrame(text, options = {}) {
  const payload = Buffer.from(text, 'utf8')
  const fin = options.fin !== false
  const opcode = options.opcode ?? 0x1
  let header
  if (payload.length < 126) {
    header = Buffer.from([(fin ? 0x80 : 0) | opcode, payload.length])
  } else if (payload.length < 65536) {
    header = Buffer.alloc(4)
    header[0] = (fin ? 0x80 : 0) | opcode
    header[1] = 126
    header.writeUInt16BE(payload.length, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = (fin ? 0x80 : 0) | opcode
    header[1] = 127
    header.writeBigUInt64BE(BigInt(payload.length), 2)
  }
  return Buffer.concat([header, payload])
}

test('encodeFrame 生成带掩码的文本帧，并可回环解出原文', () => {
  for (const text of ['a', '看板', 'x'.repeat(200), 'y'.repeat(70000)]) {
    const raw = encodeFrame(0x1, Buffer.from(text, 'utf8'))
    assert.equal(raw[0] & 0x0f, 0x1, 'opcode=text')
    assert.ok((raw[0] & 0x80) !== 0, 'fin=1')
    assert.ok((raw[1] & 0x80) !== 0, 'masked=1')
    const { frames, rest } = decodeFrames(raw)
    assert.equal(frames.length, 1)
    assert.equal(rest.length, 0)
    assert.equal(frames[0].payload.toString('utf8'), text)
  }
})

test('decodeFrames 解析服务端帧，长度 126 与 127 分支都覆盖', () => {
  const small = serverFrame('ok')
  const medium = serverFrame('m'.repeat(300))
  const big = serverFrame('b'.repeat(66000))
  const { frames, rest } = decodeFrames(Buffer.concat([small, medium, big]))
  assert.equal(rest.length, 0)
  assert.equal(frames.length, 3)
  assert.equal(frames[0].payload.toString('utf8'), 'ok')
  assert.equal(frames[1].payload.length, 300)
  assert.equal(frames[2].payload.length, 66000)
})

test('decodeFrames 遇到半包时返回已解帧与剩余字节', () => {
  const frame = serverFrame('half')
  const { frames, rest } = decodeFrames(frame.subarray(0, frame.length - 2))
  assert.equal(frames.length, 0)
  assert.ok(rest.length > 0)
  const again = decodeFrames(rest)
  assert.equal(again.frames.length, 0)
})

test('classifyFrame 覆盖订阅 ack、无 cmd ack、鉴权失败、心跳与回调', () => {
  assert.deepEqual(classifyFrame({ cmd: 'aibot_subscribe', errcode: 0 }), { kind: 'online', log: 'subscribed' })
  assert.deepEqual(classifyFrame({ headers: { req_id: 'x' }, errcode: 0, errmsg: 'ok' }), { kind: 'online', log: 'subscribed' })
  const auth = classifyFrame({ headers: { req_id: 'x' }, errcode: 853000, errmsg: 'invalid bot_id' })
  assert.equal(auth.kind, 'error')
  assert.equal(auth.fatal, true)
  assert.equal(classifyFrame({ cmd: 'ping' }).kind, 'ping')
  assert.equal(classifyFrame({ cmd: 'aibot_msg_callback' }).kind, 'callback')
  assert.equal(classifyFrame({ cmd: 'aibot_event_callback' }).kind, 'ignore')
  assert.equal(classifyFrame(null).kind, 'ignore')
})

test('classifyFrame 订阅成功后普通错误帧不致命', () => {
  const result = classifyFrame({ cmd: 'aibot_respond_msg', errcode: 40008 }, { subscribed: true })
  assert.equal(result.kind, 'error')
  assert.equal(result.fatal, false)
})
