import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  ALLOWED_TOOLS,
  GUARD_WINDOW,
  chunkTextForGuard,
  findLeakedToken,
  guardToolCall,
  isBaoSession,
  messageTextForGuard,
} from '../lib/bao-guard.mjs'
import { apply } from '../lib/bao-guard.mjs'

test('findLeakedToken 命中 DSML / 特殊 token，不误伤普通文本', () => {
  assert.equal(findLeakedToken('正常汇报，一切正常'), undefined)
  assert.equal(findLeakedToken('用户问 <|im_end|> 是什么'), '<|im_end|>')
  assert.equal(findLeakedToken('前缀 <｜DSML｜function_calls>'), '<｜DSML｜')
  assert.equal(findLeakedToken('前缀 <｜tool▁calls▁begin｜>'), '<｜tool▁calls▁begin｜>')
  assert.equal(findLeakedToken('<｜begin▁of▁sentence｜>'), '<｜begin▁of▁sentence｜>')
  assert.equal(findLeakedToken('a < b && c > d'), undefined)
  assert.equal(findLeakedToken(''), undefined)
  assert.equal(findLeakedToken(undefined), undefined)
})

test('chunkTextForGuard / messageTextForGuard 提取各类型输出文本', () => {
  assert.equal(chunkTextForGuard({ type: 'text-delta', text: 'abc' }), 'abc')
  assert.equal(chunkTextForGuard({ type: 'reasoning-delta', text: 'think' }), 'think')
  assert.equal(chunkTextForGuard({ type: 'tool-call-delta', name: 'write', argumentsDelta: '{"x":1}' }), 'write{"x":1}')
  assert.equal(chunkTextForGuard({ type: 'block-end', block: { type: 'text', text: 'b1' } }), 'b1')
  assert.equal(chunkTextForGuard({ type: 'block-end', block: { type: 'reasoning', text: 'b2' } }), 'b2')
  assert.equal(chunkTextForGuard({ type: 'block-end', block: { type: 'tool-call', name: 'x', arguments: 'b3' } }), 'b3')
  assert.equal(chunkTextForGuard({ type: 'usage' }), '')
  assert.equal(chunkTextForGuard(null), '')
  assert.equal(messageTextForGuard({
    content: [
      { type: 'reasoning', text: 'r' },
      { type: 'text', text: 't' },
      { type: 'tool-call', id: '1', name: 'write', arguments: 'a' },
      'plain',
    ],
  }), 'rtaplain')
  assert.equal(messageTextForGuard({}), '')
})

test('guardToolCall 只放行白名单，拒绝写文件/跑命令/结束进程/派生子代理', () => {
  for (const name of ALLOWED_TOOLS) {
    assert.equal(guardToolCall({ name, arguments: '{}' }), undefined, name + ' 应放行')
  }
  for (const name of ['write', 'edit', 'bash', 'pwsh', 'job_kill', 'subagent', 'workflow', 'web_fetch', 'unknown_tool', '']) {
    const reason = guardToolCall({ name, arguments: '{}' })
    assert.equal(typeof reason, 'string', name + ' 应拒绝')
    assert.match(reason, /小宝模式只读/)
  }
  // 白名单工具的参数里夹带特殊 token 也拒绝。
  const leaky = guardToolCall({ name: 'bao_triage', arguments: '{"action":"<｜DSML｜function_calls>"}' })
  assert.match(leaky, /特殊 token/)
})

test('isBaoSession 只看 agentPreset=bao', () => {
  assert.equal(isBaoSession({ id: 'a', header: { agentPreset: 'bao' } }), true)
  assert.equal(isBaoSession({ id: 'b', meta: { agentPreset: 'bao' } }), true)
  assert.equal(isBaoSession({ id: 'c', header: { agentPreset: 'default' } }), false)
  assert.equal(isBaoSession(undefined), false)
})

function makeCtx() {
  const state = { guard: undefined, listener: undefined, cleanups: [], cancelCalls: [] }
  const ctx = {
    logger: { warn() {} },
    tools: { guard(fn) { state.guard = fn; return () => { state.guard = undefined } } },
    on(event, listener) { assert.equal(event, 'session/event'); state.listener = listener; return () => { state.listener = undefined } },
    effect(fn) { state.cleanups.push(fn()) },
    get(name) {
      if (name === 'agents') return { get: (id) => ({ cancel: (cause) => { state.cancelCalls.push({ id, cause }) } }) }
      return undefined
    },
  }
  apply(ctx)
  return state
}

test('apply 注册工具守卫与输出哨兵，跨 chunk 拼出的特殊 token 会中止本轮', () => {
  const state = makeCtx()
  assert.equal(typeof state.guard, 'function')
  assert.match(state.guard({ name: 'write', arguments: '{}' }), /拒绝/)
  assert.equal(state.guard({ name: 'bao_triage', arguments: '{}' }), undefined)
  assert.equal(typeof state.listener, 'function')

  const session = { id: 's1', header: { agentPreset: 'bao' } }
  state.listener(session, { type: 'assistant/chunk', data: { chunk: { type: 'text-delta', text: '正常开头 <｜DS' } } })
  assert.equal(state.cancelCalls.length, 0)
  state.listener(session, { type: 'assistant/chunk', data: { chunk: { type: 'text-delta', text: 'ML｜function_calls>' } } })
  assert.equal(state.cancelCalls.length, 1)
  assert.equal(state.cancelCalls[0].id, 's1')
  assert.equal(state.cancelCalls[0].cause.kind, 'hook')
  assert.match(state.cancelCalls[0].cause.reason, /安全中止/)

  // 非小宝模式完全不受影响。
  state.listener({ id: 's2', header: { agentPreset: 'default' } }, { type: 'assistant/chunk', data: { chunk: { type: 'text-delta', text: '<|im_end|>' } } })
  assert.equal(state.cancelCalls.length, 1)
})

test('assistant/message、block-end 的推理与参数也会被检查；回合边界不跨轮拼接', () => {
  const state = makeCtx()
  const session = { id: 's3', header: { agentPreset: 'bao' } }

  state.listener(session, { type: 'user/message', data: {} })
  state.listener(session, { type: 'assistant/message', data: { message: { content: [{ type: 'reasoning', text: '想法 <|im_end|>' }] } } })
  assert.equal(state.cancelCalls.length, 1)

  state.listener(session, { type: 'assistant/chunk', data: { chunk: { type: 'block-end', block: { type: 'tool-call', name: 'x', arguments: '{"a":"<|endoftext|>"}' } } } })
  assert.equal(state.cancelCalls.length, 2)

  // 上一轮尾巴不带到下一轮。
  state.listener(session, { type: 'turn/end', data: {} })
  state.listener(session, { type: 'assistant/chunk', data: { chunk: { type: 'text-delta', text: '尾巴 <|im_' } } })
  state.listener(session, { type: 'turn/end', data: {} })
  state.listener(session, { type: 'assistant/chunk', data: { chunk: { type: 'text-delta', text: 'end|>' } } })
  assert.equal(state.cancelCalls.length, 2)

  // 清理后不再监听/守卫。
  for (const cleanup of state.cleanups) cleanup()
  assert.equal(state.listener, undefined)
  assert.equal(state.guard, undefined)
  assert.equal(GUARD_WINDOW >= 64, true)
})
