/**
 * 企业微信智能机器人「长连接」桥。
 *
 * 为什么不用 Node 内置 WebSocket：Node 22 的 undici WebSocket 与
 * openws.work.weixin.qq.com 握手会失败（non-101 / 1006，业界已知问题），
 * 这里直接用 node:tls 做最小 WebSocket 客户端（RFC 6455 文本帧 + 掩码 + ping/pong）。
 *
 * 协议：
 *   wss://openws.work.weixin.qq.com
 *   帧 JSON：{ cmd, headers: { req_id }, body }
 *   aibot_subscribe（鉴权）→ ping（心跳）→ aibot_msg_callback（入站）
 *   → aibot_respond_msg（被动回复）/ aibot_send_msg（主动，需会话先交互）
 *
 * 每个机器人同一时间只能有一条连接；新连接订阅成功会踢掉旧连接。
 */

import { randomBytes } from 'node:crypto'
import { connect } from 'node:tls'

const DEFAULT_URL = 'wss://openws.work.weixin.qq.com'
const DEFAULT_PORT = 443

let seq = 0
function nextReqId() {
  seq += 1
  return `bao_${Date.now()}_${seq}`
}

export function encodeFrame(opcode, payload) {
  const mask = randomBytes(4)
  let header
  if (payload.length < 126) {
    header = Buffer.alloc(2)
    header[1] = 0x80 | payload.length
  } else if (payload.length < 65536) {
    header = Buffer.alloc(4)
    header[1] = 0x80 | 126
    header.writeUInt16BE(payload.length, 2)
  } else {
    header = Buffer.alloc(10)
    header[1] = 0x80 | 127
    header.writeBigUInt64BE(BigInt(payload.length), 2)
  }
  header[0] = 0x80 | (opcode & 0x0f)
  const masked = Buffer.alloc(payload.length)
  for (let index = 0; index < payload.length; index += 1) {
    masked[index] = payload[index] ^ mask[index % 4]
  }
  return Buffer.concat([header, mask, masked])
}

function textFrame(text) {
  return encodeFrame(0x1, Buffer.from(text, 'utf8'))
}

function closeFrame() {
  return encodeFrame(0x8, Buffer.alloc(0))
}

function maskedPayload(payload, mask) {
  const out = Buffer.alloc(payload.length)
  for (let index = 0; index < payload.length; index += 1) {
    out[index] = payload[index] ^ mask[index % 4]
  }
  return out
}

/**
 * 从缓冲区解出完整帧（RFC 6455）：返回已解帧与剩余字节。
 * 服务端帧不带掩码，这里也支持带掩码的客户端帧，便于测试回环。
 */
export function decodeFrames(buffer) {
  const frames = []
  let rest = buffer
  for (;;) {
    if (rest.length < 2) break
    const first = rest[0]
    const second = rest[1]
    const fin = (first & 0x80) !== 0
    const opcode = first & 0x0f
    const masked = (second & 0x80) !== 0
    let length = second & 0x7f
    let offset = 2
    if (length === 126) {
      if (rest.length < 4) break
      length = rest.readUInt16BE(2)
      offset = 4
    } else if (length === 127) {
      if (rest.length < 10) break
      const big = rest.readBigUInt64BE(2)
      if (big > BigInt(64 * 1024 * 1024)) throw new Error('frame too large')
      length = Number(big)
      offset = 10
    }
    const maskOffset = offset
    if (masked) offset += 4
    if (rest.length < offset + length) break
    let payload = rest.subarray(offset, offset + length)
    if (masked) payload = maskedPayload(payload, rest.subarray(maskOffset, maskOffset + 4))
    frames.push({ fin, opcode, payload })
    rest = rest.subarray(offset + length)
  }
  return { frames, rest }
}

/**
 * 把一条服务端帧分类成桥接层要做的动作，纯函数便于测试。
 * kind: online | auth-failed | ping | callback | ignore | error
 */
export function classifyFrame(frame, options = {}) {
  const subscribed = options.subscribed === true
  if (frame === null || typeof frame !== 'object') return { kind: 'ignore' }
  const cmd = frame.cmd
  const errcode = frame.errcode ?? frame.headers?.errcode
  const code = Number(errcode ?? 0)
  if (cmd === 'aibot_subscribe') {
    if (code !== 0) {
      return { kind: 'auth-failed', log: 'subscribe rejected: ' + String(frame.errmsg ?? code) }
    }
    return { kind: 'online', log: 'subscribed' }
  }
  // 实测：订阅成功只回 {"headers":{req_id},"errcode":0,"errmsg":"ok"}，没有 cmd 字段。
  if (!subscribed && code === 0 && cmd === undefined) {
    return { kind: 'online', log: 'subscribed' }
  }
  if (cmd === 'ping') return { kind: 'ping' }
  if (cmd === 'aibot_msg_callback') return { kind: 'callback' }
  if (cmd === 'aibot_event_callback') return { kind: 'ignore' }
  if (Number.isFinite(code) && code !== 0) {
    return {
      kind: 'error',
      log: 'server error frame: cmd=' + String(cmd) + ' code=' + String(code) + ' ' + String(frame.errmsg ?? ''),
      fatal: !subscribed,
    }
  }
  return { kind: 'ignore' }
}

/**
 * 最小 WebSocket 客户端：只做文本帧、ping/pong、close。
 * 返回 { send(text), close(), get open() }。
 */
function connectSocket(url, handlers) {
  const { onOpen, onText, onClose, onError, onLog = () => {} } = handlers
  const target = new URL(url)
  const host = target.hostname
  const port = Number(target.port) === 0 ? DEFAULT_PORT : Number(target.port)
  const path = target.pathname === '' ? '/' : target.pathname

  const state = {
    buffer: Buffer.alloc(0),
    fragment: null,
    handshaken: false,
    closed: false,
  }

  const socket = connect({ host, port, servername: host, rejectUnauthorized: true })

  const finishClose = () => {
    if (state.closed) return
    state.closed = true
    try { socket.destroy() } catch { /* ignore */ }
    onClose()
  }

  const sendRaw = (buffer) => {
    if (state.closed) return false
    try {
      socket.write(buffer)
      return true
    } catch {
      return false
    }
  }

  const sendText = (text) => sendRaw(textFrame(String(text)))

  const parseFrames = () => {
    let decoded
    try {
      decoded = decodeFrames(state.buffer)
    } catch (error) {
      onError(error instanceof Error ? error.message : String(error))
      finishClose()
      return
    }
    state.buffer = decoded.rest
    for (const item of decoded.frames) {
      if (item.opcode === 0x8) {
        finishClose()
        return
      }
      if (item.opcode === 0x9) {
        sendRaw(encodeFrame(0xa, item.payload))
        continue
      }
      if (item.opcode === 0xa) continue
      if (!item.fin) {
        state.fragment = state.fragment === null ? item.payload : Buffer.concat([state.fragment, item.payload])
        continue
      }
      const data = state.fragment === null ? item.payload : Buffer.concat([state.fragment, item.payload])
      state.fragment = null
      if (data.length > 0) onText(data.toString('utf8'))
    }
  }

  socket.on('data', (chunk) => {
    try {
      if (!state.handshaken) {
        state.buffer = Buffer.concat([state.buffer, chunk])
        const end = state.buffer.indexOf('\r\n\r\n')
        if (end < 0) return
        const head = state.buffer.subarray(0, end).toString('latin1')
        const rest = state.buffer.subarray(end + 4)
        if (!/^HTTP\/1\.1 101/.test(head)) {
          onError('handshake failed: ' + head.split('\r\n')[0])
          finishClose()
          return
        }
        state.handshaken = true
        state.buffer = rest
        onOpen()
        parseFrames()
        return
      }
      state.buffer = Buffer.concat([state.buffer, chunk])
      parseFrames()
    } catch (error) {
      // 宿主进程不能被一条坏帧、一个抛错的回调拖崩：记录后断开重连。
      try { onLog('data handler error: ' + (error instanceof Error ? error.message : String(error))) } catch { /* ignore */ }
      try { finishClose() } catch { /* ignore */ }
    }
  })

  socket.on('error', (error) => {
    if (state.closed) return
    onError(error instanceof Error ? error.message : String(error))
    finishClose()
  })

  socket.on('close', () => {
    if (state.closed) return
    state.closed = true
    onClose()
  })

  socket.on('connect', () => {
    const key = randomBytes(16).toString('base64')
    const request = [
      'GET ' + path + ' HTTP/1.1',
      'Host: ' + host,
      'Upgrade: websocket',
      'Connection: Upgrade',
      'Sec-WebSocket-Key: ' + key,
      'Sec-WebSocket-Version: 13',
      '',
      '',
    ].join('\r\n')
    socket.write(request)
  })

  return {
    send: sendText,
    close() {
      if (state.closed) return
      try { socket.write(closeFrame()) } catch { /* ignore */ }
      finishClose()
    },
    get open() {
      return state.handshaken && !state.closed
    },
  }
}

export function createWecomBridge(options) {
  const {
    botId = '',
    secret = '',
    url = DEFAULT_URL,
    onText = async () => '',
    onStatus = () => {},
    onLog = () => {},
    pingMs = 25000,
    maxBackoffMs = 30000,
  } = options ?? {}

  let socket = null
  let pingTimer = null
  let retryTimer = null
  let backoffMs = 2000
  let stopped = false
  let subscribed = false

  function setStatus(value) {
    onStatus(value)
  }

  function send(frame) {
    if (socket === null || !socket.open) return false
    try {
      return socket.send(JSON.stringify(frame))
    } catch (error) {
      onLog('send failed: ' + (error instanceof Error ? error.message : String(error)))
      return false
    }
  }

  function clearTimers() {
    if (pingTimer !== null) {
      clearInterval(pingTimer)
      pingTimer = null
    }
    if (retryTimer !== null) {
      clearTimeout(retryTimer)
      retryTimer = null
    }
  }

  function scheduleReconnect() {
    if (stopped) return
    clearTimers()
    const delay = backoffMs
    backoffMs = Math.min(backoffMs * 2, maxBackoffMs)
    setStatus('reconnecting')
    retryTimer = setTimeout(() => {
      retryTimer = null
      connect()
    }, delay)
  }

  function handleFrame(raw) {
    try {
      handleFrameInner(raw)
    } catch (error) {
      try { onLog('frame handler error: ' + (error instanceof Error ? error.message : String(error))) } catch { /* ignore */ }
    }
  }

  function handleFrameInner(raw) {
    let parsed = null
    try {
      parsed = JSON.parse(raw)
    } catch {
      return
    }
    const result = classifyFrame(parsed, { subscribed })
    if (result.log !== undefined) onLog(result.log)
    if (result.kind === 'online') {
      subscribed = true
      backoffMs = 2000
      setStatus('online')
      return
    }
    if (result.kind === 'auth-failed') {
      stopped = true
      setStatus('auth-failed')
      try { socket?.close() } catch { /* ignore */ }
      return
    }
    if (result.kind === 'callback') {
      void handleCallback(parsed).catch((error) => {
        onLog('callback failed: ' + (error instanceof Error ? error.message : String(error)))
      })
      return
    }
    if (result.kind === 'error' && result.fatal === true) {
      stopped = true
      setStatus('auth-failed')
      try { socket?.close() } catch { /* ignore */ }
    }
  }

  async function handleCallback(frame) {
    const body = frame.body ?? {}
    const userId = String(body.from?.userid ?? '')
    const chatId = String(body.chatid ?? '')
    const chatType = String(body.chattype ?? 'single')
    const messageId = String(body.msgid ?? body.msgId ?? frame.headers?.req_id ?? '')
    const content = String(body.text?.content ?? '').replace(/^@\S+\s*/, '').trim()
    if (content === '') return
    let reply = ''
    try {
      reply = String(await onText({ text: content, userId, chatId, chatType, messageId }) ?? '')
    } catch (error) {
      reply = '处理失败：' + (error instanceof Error ? error.message : String(error))
    }
    if (reply.trim() === '') reply = '（小宝没有生成回复）'
    const reqId = String(frame.headers?.req_id ?? '')
    // 企微智能机器人的回复消息仅接受 markdown / 模板卡片；
    // text 与 stream 都会返回 40008 invalid message type（官方技术支持确认）。
    const ok = send({
      cmd: 'aibot_respond_msg',
      headers: { req_id: reqId },
      body: { msgtype: 'markdown', markdown: { content: reply.slice(0, 3800) } },
    })
    if (!ok) sendText(chatId, reply, chatType)
  }

  function sendText(chatId, text, chatType = 'single') {
    if (chatId === '') return false
    return send({
      cmd: 'aibot_send_msg',
      headers: { req_id: nextReqId() },
      body: {
        chatid: chatId,
        chat_type: chatType === 'group' ? 2 : 1,
        msgtype: 'markdown',
        markdown: { content: String(text).slice(0, 3800) },
      },
    })
  }

  function connect() {
    if (stopped) return
    setStatus('connecting')
    try {
      socket = connectSocket(url, {
        onOpen: () => {
          subscribed = false
          send({
            cmd: 'aibot_subscribe',
            headers: { req_id: nextReqId() },
            body: { bot_id: botId, secret },
          })
          if (pingTimer !== null) clearInterval(pingTimer)
          pingTimer = setInterval(() => {
            send({ cmd: 'ping', headers: { req_id: nextReqId() }, body: {} })
          }, pingMs)
        },
        onText: (raw) => handleFrame(raw),
        onClose: () => {
          socket = null
          if (pingTimer !== null) {
            clearInterval(pingTimer)
            pingTimer = null
          }
          if (subscribed) setStatus('closed')
          subscribed = false
          scheduleReconnect()
        },
        onError: (message) => {
          onLog('socket error: ' + message)
        },
        onLog,
      })
    } catch (error) {
      onLog('connect failed: ' + (error instanceof Error ? error.message : String(error)))
      scheduleReconnect()
    }
  }

  return {
    start() {
      if (botId === '' || secret === '') {
        setStatus('missing-credentials')
        return
      }
      stopped = false
      connect()
    },
    stop() {
      stopped = true
      clearTimers()
      try { socket?.close() } catch { /* ignore */ }
      socket = null
      subscribed = false
      setStatus('stopped')
    },
    sendText,
    get status() {
      return subscribed ? 'online' : 'offline'
    },
  }
}
