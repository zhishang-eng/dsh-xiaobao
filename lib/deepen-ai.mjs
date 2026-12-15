/**
 * 模型深化（v0.10）：在规则稿基础上，让模型读少量候选文件，产出更贴项目的六段稿。
 *
 * 护栏：
 *  - 只读候选文件（最多 MAX_FILES 个、单文件与总量有字符上限、拒绝越界路径与二进制，
 *    路径校验用 realpath 防符号链接/联接点绕过）；
 *  - 模型输出必须能解析成 JSON 深化稿才采纳，否则回落规则稿；
 *  - 超时、无可用模型、调用失败一律回落规则稿——深化永远不能拖垮交办；
 *  - 风险分级（lane）始终由本地规则判定，模型不能把高风险降级。
 */
import { readFile, realpath, stat } from 'node:fs/promises'
import { resolve as resolvePath, sep } from 'node:path'

import { pickFiles, renderBrief } from './deepen.mjs'

export const DEFAULT_DEEPEN_TIMEOUT_MS = 45_000
export const MIN_DEEPEN_TIMEOUT_MS = 5_000
export const MAX_DEEPEN_TIMEOUT_MS = 300_000
export const MAX_FILES = 3
export const MAX_FILE_CHARS = 6000
export const MAX_TOTAL_CHARS = 15000
export const MAX_OUTPUT_CHARS = 12000
const MAX_FILE_BYTES = 200 * 1024
const READABLE_EXT = /\.(mjs|cjs|js|jsx|ts|tsx|vue|svelte|py|go|rs|java|kt|rb|php|cs|css|scss|html|htm|json|ya?ml|md|txt|sql|sh|ps1|toml|ini|cfg)$/i

/** 配置里的 deepenTimeoutSeconds → 毫秒（5s～300s），非法值回落默认 45s。 */
export function resolveDeepenTimeoutMs(value) {
  const seconds = Number(value)
  if (!Number.isFinite(seconds) || seconds <= 0) return DEFAULT_DEEPEN_TIMEOUT_MS
  return Math.min(Math.max(Math.round(seconds * 1000), MIN_DEEPEN_TIMEOUT_MS), MAX_DEEPEN_TIMEOUT_MS)
}

/** 'auto' = 先试模型、失败回落规则；'rules' / 'off' / false / 0 = 只用规则稿。 */
export function deepenModeOf(cfg) {
  const mode = String(cfg?.deepenMode ?? 'auto').trim().toLowerCase()
  if (mode === 'rules' || mode === 'off' || mode === 'false' || mode === '0') return 'rules'
  return 'auto'
}

/** 显式 deepenProvider + deepenModel 优先；否则用宿主默认模型（如会话里选的模型）。 */
export function resolveDeepenSelection(cfg, defaultSelection) {
  const provider = String(cfg?.deepenProvider ?? '').trim()
  const model = String(cfg?.deepenModel ?? '').trim()
  if (provider !== '' && model !== '') return { provider, model }
  if (defaultSelection !== null && typeof defaultSelection === 'object') {
    const fallbackProvider = String(defaultSelection.provider ?? '').trim()
    const fallbackModel = String(defaultSelection.model ?? '').trim()
    if (fallbackProvider !== '' && fallbackModel !== '') {
      const selection = { provider: fallbackProvider, model: fallbackModel }
      if (typeof defaultSelection.reasoningEffort === 'string' && defaultSelection.reasoningEffort !== '') {
        selection.reasoningEffort = defaultSelection.reasoningEffort
      }
      return selection
    }
  }
  return null
}

function candidatePaths(scan, request) {
  if (Array.isArray(scan?.candidates) && scan.candidates.length > 0) return scan.candidates.slice(0, MAX_FILES)
  return pickFiles(Array.isArray(scan?.paths) ? scan.paths : [], request, MAX_FILES)
}

/**
 * 只读候选文件：路径必须落在工作区内（对工作区根与目标都做 realpath，防符号链接/Windows 联接点逃逸），
 * 且是文本、有大小上限。
 */
export async function readCandidateFiles(workspacePath, paths) {
  const root = String(workspacePath ?? '').trim()
  const files = []
  if (root === '') return files
  const rootAbs = resolvePath(root)
  let rootReal
  try {
    rootReal = await realpath(rootAbs)
  } catch {
    // 工作区目录本身不存在或无法解析：没有可读候选文件。
    return files
  }
  const seen = new Set()
  let remaining = MAX_TOTAL_CHARS
  for (const rel of Array.isArray(paths) ? paths : []) {
    if (files.length >= MAX_FILES || remaining <= 0) break
    const clean = String(rel ?? '').trim()
    if (clean === '' || seen.has(clean)) continue
    seen.add(clean)
    if (!READABLE_EXT.test(clean)) continue
    const abs = resolvePath(rootAbs, clean)
    // 越界路径（../ 或绝对路径逃出工作区）一律拒绝。
    if (abs !== rootAbs && !abs.startsWith(rootAbs + sep)) continue
    let real
    try {
      real = await realpath(abs)
    } catch {
      continue
    }
    // 再按真实路径判一次：符号链接 / 联接点指向工作区外的一律拒绝。
    if (real !== rootReal && !real.startsWith(rootReal + sep)) continue
    try {
      const info = await stat(real)
      if (!info.isFile() || info.size > MAX_FILE_BYTES) continue
    } catch {
      continue
    }
    let text
    try {
      text = await readFile(real, 'utf8')
    } catch {
      continue
    }
    if (text.includes('\u0000')) continue
    const limit = Math.min(MAX_FILE_CHARS, remaining)
    const used = Math.min(text.length, limit)
    if (text.length > limit) text = text.slice(0, limit) + '\n…（已截断）'
    remaining -= used
    files.push({ path: clean, text })
  }
  return files
}

const SYSTEM_PROMPT = [
  '你是「小宝」任务深化助手，负责把人类的随口交办整理成 coding agent 能直接执行的六段任务稿。',
  '只输出一个 JSON 对象，不要 markdown、不要解释、不要代码围栏。字段：',
  '{',
  '  "goal": "目标，一句话，可验收",',
  '  "context": "现状与上下文：项目、技术栈、相关约束（可提及读到的文件事实）",',
  '  "scope": "改动范围：只动什么、不动什么",',
  '  "files": ["相对项目根目录的路径，只能从候选文件里选"],',
  '  "acceptance": "验收标准：可观察、可验证",',
  '  "verify": "验证命令或人工验证步骤",',
  '  "risk": "风险边界与不要碰的东西",',
  '  "questions": ["仍需向人类确认的问题；没有就给空数组"]',
  '}',
  '要求：',
  '- 用简体中文；不得编造没看到的文件、接口、命令；不确定就写进 questions。',
  '- files 只能从「候选文件」里选，不得输出候选以外的路径。',
  '- 验收标准与验证命令要能落地；用户已给出验收标准时必须保留其核心要求。',
  '- 生产、迁移、删除、权限、支付、数据库等高风险操作仍要提醒先确认，不要合理化。',
].join('\n')

/** 组装喂给模型的 system + user 提示；候选文件节选直接内嵌。 */
export function buildDeepenPrompt({ request, acceptance = '', project = {}, scan = {}, base = {}, files = [] }) {
  const lines = ['## 用户原话', String(request ?? '').trim(), '']
  const acceptanceText = String(acceptance ?? '').trim()
  if (acceptanceText !== '') lines.push('## 用户给的验收标准', acceptanceText, '')
  lines.push('## 项目')
  lines.push('名称：' + (project.name ?? '未命名'))
  if (project.workspacePath) lines.push('工作区：' + project.workspacePath)
  if (scan.stack) lines.push('技术栈：' + scan.stack)
  if (scan.testCommand) lines.push('已知测试命令：' + scan.testCommand)
  if (Array.isArray(scan.docs) && scan.docs.length > 0) lines.push('仓库约束文件：' + scan.docs.join('、'))
  if (scan.fileCount) lines.push('仓库文件数（约）：' + scan.fileCount)
  lines.push('')
  lines.push(`## 候选文件（最多 ${MAX_FILES} 个，只读节选，可能已截断）`)
  if (files.length === 0) {
    lines.push('（没有可读的候选文件：不要假装读过代码，files 留空或只填规则稿里的候选。）')
  } else {
    for (const file of files) {
      lines.push(`--- FILE: ${file.path} ---`, file.text, `--- END FILE: ${file.path} ---`)
    }
  }
  lines.push('')
  lines.push('## 规则稿（供参考，可改进；风险分级 lane 保持本地规则判定）')
  lines.push(JSON.stringify({
    lane: base.lane ?? 'A',
    goal: base.goal ?? '',
    context: base.context ?? '',
    files: base.files ?? [],
    acceptance: base.acceptance ?? '',
    verify: base.verify ?? '',
  }, null, 2))
  return { system: SYSTEM_PROMPT, user: lines.join('\n') }
}

function clampText(value, max) {
  if (typeof value !== 'string') return ''
  const text = value.trim()
  return text.length > max ? text.slice(0, max) + '…' : text
}

/** 容错解析模型输出：去围栏、找首尾大括号、JSON.parse。要求 goal 非空。 */
export function parseModelBrief(text) {
  if (typeof text !== 'string') return null
  const raw = text.trim()
  if (raw === '') return null
  const candidates = []
  const fence = raw.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fence) candidates.push(fence[1].trim())
  candidates.push(raw)
  const first = raw.indexOf('{')
  const last = raw.lastIndexOf('}')
  if (first >= 0 && last > first) candidates.push(raw.slice(first, last + 1))
  let parsed = null
  for (const candidate of candidates) {
    try {
      parsed = JSON.parse(candidate)
      break
    } catch {
      // 换下一个切法
    }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const goal = clampText(parsed.goal, 240)
  if (goal === '') return null
  const files = Array.isArray(parsed.files)
    ? [...new Set(parsed.files.filter((item) => typeof item === 'string').map((item) => item.trim()).filter(Boolean))].slice(0, MAX_FILES)
    : []
  const questions = Array.isArray(parsed.questions)
    ? parsed.questions.filter((item) => typeof item === 'string').map((item) => clampText(item, 200)).filter(Boolean).slice(0, 6)
    : null
  return {
    goal,
    context: clampText(parsed.context, 1200),
    scope: clampText(parsed.scope, 800),
    files,
    acceptance: clampText(parsed.acceptance, 1000),
    verify: clampText(parsed.verify, 600),
    risk: clampText(parsed.risk, 600),
    questions,
  }
}

/**
 * 模型稿与规则稿合并：
 *  - lane / risks（高风险）始终沿用规则稿，模型不能降级；
 *  - files 只能落在候选集合里（规则候选 + 实际读过的文件），否则回退规则 files；
 *  - 缺失字段回退规则稿。
 */
export function composeModelBrief({ base, model, files = [], meta = {} }) {
  if (base === null || base === undefined || model === null || model === undefined) return null
  const candidates = new Set([...(Array.isArray(base.files) ? base.files : []), ...files.map((file) => file.path)])
  const picked = (Array.isArray(model.files) ? model.files : []).filter((file) => candidates.has(file)).slice(0, MAX_FILES)
  const finalFiles = picked.length > 0 ? picked : (Array.isArray(base.files) ? base.files : [])
  const highRisk = base.lane === 'C'
  const risk = highRisk ? base.risk : (model.risk || base.risk)
  let questions = Array.isArray(model.questions) ? model.questions.slice(0, 6) : (Array.isArray(base.questions) ? base.questions : [])
  if (highRisk) {
    // 高风险词触发的规则问题（例如「是否安排在维护窗口内执行？」）必须保留。
    questions = [...new Set([...(base.questions ?? []), ...questions])].slice(0, 8)
  }
  const goal = model.goal || base.goal
  const context = model.context || base.context
  const scope = model.scope || base.scope || ''
  const acceptance = model.acceptance || base.acceptance
  const verify = model.verify || base.verify
  const label = String(meta.label ?? '')
  const briefText = renderBrief({ goal, context, scope, files: finalFiles, acceptance, verify, risk, questions, source: 'model', model: label })
  return {
    ...base,
    goal,
    context,
    scope,
    files: finalFiles,
    acceptance,
    verify,
    risk,
    questions,
    source: 'model',
    model: label,
    readFiles: files.map((file) => file.path),
    fallbackReason: null,
    briefText,
  }
}

function fallback(base, reason) {
  return {
    brief: { ...base, source: 'rules', model: '', fallbackReason: reason },
    usedModel: false,
    reason,
  }
}

/**
 * 尝试模型深化。永不抛错：任何失败都返回 { brief: 规则稿, usedModel: false, reason }。
 * llm 是宿主 ctx.get('llm')（需有 stream(GenerateOptions)）；selection 为 { provider, model }。
 */
export async function deepenWithModel({ request, acceptance = '', project = {}, scan = {}, base, llm, selection, timeoutMs = DEFAULT_DEEPEN_TIMEOUT_MS }) {
  if (base === null || base === undefined) throw new Error('deepenWithModel 需要规则稿 base')
  if (selection === null || selection === undefined || selection.provider === '' || selection.model === '') {
    return fallback(base, '未配置可用模型（deepenProvider/deepenModel 或默认模型不可用）')
  }
  if (llm === null || llm === undefined || typeof llm.stream !== 'function') {
    return fallback(base, '宿主 llm 服务不可用')
  }
  const controller = new AbortController()
  let timedOut = false
  const timeout = Math.max(1, Number(timeoutMs) || DEFAULT_DEEPEN_TIMEOUT_MS)
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeout)
  try {
    const paths = candidatePaths(scan, request)
    const files = await readCandidateFiles(project?.workspacePath, paths)
    const prompt = buildDeepenPrompt({ request, acceptance, project, scan, base, files })
    const options = {
      provider: selection.provider,
      model: selection.model,
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt.user }] }],
      system: prompt.system,
      maxTokens: 1600,
      temperature: 0.2,
      signal: controller.signal,
    }
    if (typeof selection.reasoningEffort === 'string' && selection.reasoningEffort !== '') options.reasoningEffort = selection.reasoningEffort
    // 超时不能只靠适配器自觉响应 signal：用竞速保证 45 秒后一定回落规则稿。
    const aborted = new Promise((_, reject) => {
      if (controller.signal.aborted) reject(new Error('模型深化超时'))
      else controller.signal.addEventListener('abort', () => reject(new Error('模型深化超时')), { once: true })
    })
    aborted.catch(() => {})
    const iterator = llm.stream(options)[Symbol.asyncIterator]()
    const parts = []
    let totalLength = 0
    while (true) {
      const pending = iterator.next()
      pending.catch(() => {})
      const step = await Promise.race([pending, aborted])
      if (step.done) break
      const chunk = step.value
      if (timedOut) throw new Error('模型深化超时')
      if (chunk === null || chunk === undefined) continue
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
        parts.push(chunk.text)
        totalLength += chunk.text.length
        if (totalLength > MAX_OUTPUT_CHARS) throw new Error('模型输出过长，已放弃')
      } else if (chunk.type === 'block-end' && chunk.block?.type === 'text' && typeof chunk.block.text === 'string') {
        // 有的适配器只在 block-end 给完整文本；已有 delta 时忽略，避免重复拼接。
        if (parts.length === 0) parts.push(chunk.block.text)
      } else if (chunk.type === 'finish') {
        const kind = chunk.reason?.kind
        if (kind === 'error') throw new Error('模型调用失败：' + (chunk.reason?.failure?.message ?? '未知错误'))
        if (kind === 'aborted') throw new Error('模型调用被中止')
        if (kind === 'tool-calls') throw new Error('模型返回了意外的工具调用')
        if (kind === 'max-tokens' && parts.join('').trim() === '') throw new Error('模型输出超出上限且为空')
      }
    }
    if (timedOut) throw new Error('模型深化超时')
    const parsed = parseModelBrief(parts.join(''))
    if (parsed === null) return fallback(base, '模型输出不是可解析的 JSON 深化稿')
    const composed = composeModelBrief({ base, model: parsed, files, meta: { label: selection.provider + '/' + selection.model } })
    if (composed === null) return fallback(base, '模型稿合并失败')
    return { brief: composed, usedModel: true, reason: '' }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (timedOut) {
      const seconds = Math.round(timeout / 100) / 10
      return fallback(base, `模型深化超时（超过 ${seconds} 秒），已降级为规则稿`)
    }
    if (message === '模型深化超时') {
      const seconds = Math.round(timeout / 100) / 10
      return fallback(base, `模型深化超时（超过 ${seconds} 秒），已降级为规则稿`)
    }
    return fallback(base, '模型深化失败：' + message)
  } finally {
    clearTimeout(timer)
  }
}
