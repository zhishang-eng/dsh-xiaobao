/**
 * 小宝 v0.22 · 企微接入护栏（纯函数，可单测）
 *
 * - 白名单为空时拒绝启动企微长连接（missing-allowlist），不再默认对所有人开放；
 * - 入站审计行只记录用户 ID、命令类型、结果、时间与消息 ID 哈希，不写消息正文；
 * - 消息 ID 使用 sha256 截断，日志中不保留原始平台消息 ID。
 */
import { createHash } from 'node:crypto'
import { parseCommand } from './command.mjs'

export function parseWecomAllowUsers(raw) {
  return String(raw ?? '')
    .split(/[,，\s]+/)
    .map((item) => item.trim())
    .filter((item) => item !== '')
}

export function isWecomUserAllowed(userId, allowlist) {
  if (!Array.isArray(allowlist) || allowlist.length === 0) return false
  const id = String(userId ?? '').trim()
  return id !== '' && allowlist.includes(id)
}

/**
 * 判断企微连接是否允许启动：
 * - 缺 BotID/Secret → missing-credentials
 * - 已配置机器人但白名单为空 → missing-allowlist（拒绝启动）
 * - 否则 ready
 */
export function resolveWecomActivation({ botId = '', secret = '', allowUsers = '' } = {}) {
  if (String(botId ?? '').trim() === '' || String(secret ?? '').trim() === '') {
    return { status: 'missing-credentials', start: false, allowlist: [] }
  }
  const allowlist = parseWecomAllowUsers(allowUsers)
  if (allowlist.length === 0) {
    return { status: 'missing-allowlist', start: false, allowlist }
  }
  return { status: 'ready', start: true, allowlist }
}

function safeField(value, max = 64) {
  return String(value ?? '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, max)
}

export function wecomCommandKind(text) {
  try {
    return safeField(parseCommand(text).kind, 24) || 'unknown'
  } catch {
    return 'unknown'
  }
}

export function hashWecomMessageId(messageId) {
  const id = String(messageId ?? '').trim()
  if (id === '') return '-'
  return createHash('sha256').update(id, 'utf8').digest('hex').slice(0, 16)
}

/**
 * 入站审计行：只含用户 ID、命令类型、结果、消息 ID 哈希。
 * 调用方另外加 ISO 时间戳；结果由调用方用固定枚举值（ok / denied / error）传入。
 */
export function formatWecomAuditLine({ userId = '', text = '', messageId = '', result = 'ok' } = {}) {
  return [
    'in',
    'user=' + (safeField(userId, 96) || '-'),
    'command=' + wecomCommandKind(text),
    'result=' + (safeField(result, 24) || '-'),
    'msgIdSha256=' + hashWecomMessageId(messageId),
  ].join(' ')
}
