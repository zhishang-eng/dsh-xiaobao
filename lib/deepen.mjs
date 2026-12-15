/**
 * 同步深化：把一句话交办变成 agent 可直接执行的六段任务稿。
 * 纯函数、确定性、不调用任何模型；工作区扫描结果由 scan.mjs 注入。
 */

const RISK_WORDS = ['迁移', '生产', '数据库', '权限', '支付', '删除', '备份', '部署', '上线', '密钥', '证书', '结算', '对账', '清理', '批量', '回滚', '灰度']
const NOISE = new Set(['我们', '你们', '这个', '那个', '一下', '帮我', '把', '给', '让', '需要', '支持', '功能', '任务', '问题', '处理', '完成', '可以', '应该'])
const SYNONYMS = [
  ['报价', 'quote'], ['图纸', 'drawing'], ['结算', 'settle'], ['对账', 'recon'],
  ['工单', 'workorder'], ['订单', 'order'], ['库存', 'inventory'], ['客户', 'customer'],
  ['门店', 'shop'], ['筛选', 'filter'], ['页面', 'html'], ['导入', 'import'],
  ['迁移', 'migrat'], ['权限', 'grant'], ['导出', 'export'], ['统计', 'stats'],
]

/** 从中文/英文请求里抽取可用于匹配文件名的词。 */
export function keywordsOf(request) {
  const text = String(request ?? '').toLowerCase()
  const latin = text.match(/[a-z][a-z0-9_-]{2,}/g) ?? []
  const chunks = text.match(/[\u4e00-\u9fa5]{2,8}/g) ?? []
  const words = new Set(latin)
  for (const chunk of chunks) {
    if (chunk.length <= 4) words.add(chunk)
    for (let i = 0; i + 2 <= chunk.length; i += 1) {
      const bigram = chunk.slice(i, i + 2)
      if (!NOISE.has(bigram)) words.add(bigram)
    }
  }
  for (const [cn, en] of SYNONYMS) {
    if (text.includes(cn)) words.add(en)
  }
  return [...words].filter((word) => !NOISE.has(word)).slice(0, 40)
}

/** 按关键词命中路径片段，返回最多 limit 个候选文件。 */
export function pickFiles(paths, request, limit = 3) {
  const words = keywordsOf(request)
  const scored = []
  for (const path of paths) {
    if (/^[._]/.test(path)) continue
    if (/\.(log|pyc|map|lock)$/i.test(path)) continue
    if (/\.min\.(js|css)$/i.test(path)) continue
    const lower = path.toLowerCase()
    let score = 0
    for (const word of words) {
      if (word.length < 2) continue
      if (lower.includes(word)) score += word.length >= 4 ? 2 : 1
    }
    if (score > 0 && /^(web|api|src|lib)\//.test(lower)) score += 1
    if (score > 0 && /(页|界面|弹窗|ui|page)/i.test(request) && /\.(html|jsx|tsx|vue|svelte)$/i.test(path)) score += 2
    if (score > 0) scored.push({ path, score })
  }
  return scored.sort((a, b) => b.score - a.score).slice(0, limit).map((item) => item.path)
}

export function riskWordsIn(request) {
  const text = String(request ?? '')
  return RISK_WORDS.filter((word) => text.includes(word))
}

/** 生成六段任务稿。scan 由 scan.mjs 提供，可为空。 */
export function deepenRequest({ request, acceptance = '', project = {}, scan = {} }) {
  const text = String(request ?? '').trim()
  const risks = riskWordsIn(text)
  const lane = risks.length > 0 ? 'C' : 'A'
  const goal = goalOf(text)
  const files = Array.isArray(scan.candidates) && scan.candidates.length > 0
    ? scan.candidates.slice(0, 3)
    : pickFiles(scan.paths ?? [], text, 3)
  const filesLine = files.length === 0
    ? '尚未定位到明确文件；先只读排查，再动代码。'
    : files.map((file) => `\`${file}\``).join('、')
  const contextBits = []
  contextBits.push(`项目「${project.name ?? '未命名'}」`)
  if (project.workspacePath) contextBits.push(`工作区 \`${project.workspacePath}\``)
  if (scan.stack) contextBits.push(`技术栈：${scan.stack}`)
  if (scan.fileCount) contextBits.push(`仓库约 ${scan.fileCount} 个文件`)
  if (Array.isArray(scan.docs) && scan.docs.length > 0) contextBits.push(`有 ${scan.docs.join('/')} 可作约束`)
  const context = contextBits.join('；') + '。'
  const acceptanceText = String(acceptance ?? '').trim()
  const verdict = acceptanceText === ''
    ? `行为可验证：${goal}。提交前补一条“看到什么就算完成”的判据。`
    : acceptanceText
  const verify = scan.testCommand
    ? `cd ${project.workspacePath ? '`' + project.workspacePath + '`' : '项目目录'} && ${scan.testCommand}；再按验收标准手测。`
    : `人工验证：${verdict}`
  const risk = risks.length > 0
    ? `命中高风险词「${risks.join('、')}」：按 C 类走人审，要求干净 git 工作区；先在只读环境确认影响面，再动生产。`
    : '范围未确认前只做最小改动；不改依赖、不删数据、不碰生产配置。'
  const questions = []
  if (acceptanceText === '') questions.push('完成的可观察结果是什么（一句话）？')
  if (files.length === 0) questions.push('是否已知要改的页面/模块/文件？')
  if (risks.length > 0) questions.push('是否安排在维护窗口内执行？')
  const scope = `只动：${filesLine}`
  const briefText = renderBrief({ goal, context, scope, files, acceptance: verdict, verify, risk, questions, source: 'rules' })
  return {
    goal,
    context,
    scope,
    files,
    acceptance: verdict,
    verify,
    risks: risks.length > 0 ? risk : '',
    risk,
    questions,
    lane,
    source: 'rules',
    model: '',
    briefText,
  }
}

/** 渲染六段任务稿。规则稿与模型稿共用同一份版式，marker 保持 v1 不变。 */
export function renderBrief({ goal, context, scope = '', files = [], acceptance, verify, risk, questions = [], source = 'rules', model = '' }) {
  const filesLine = files.length === 0
    ? '尚未定位到明确文件；先只读排查，再动代码。'
    : files.map((file) => `\`${file}\``).join('、')
  const scopeLine = String(scope ?? '').trim() !== '' ? String(scope).trim() : `只动：${filesLine}`
  const body = [
    '### 目标',
    goal,
    '',
    '### 现状 · 上下文',
    context,
    '',
    '### 改动范围',
    scopeLine,
    '',
    '### 涉及文件',
    files.length === 0 ? '- 待只读排查后补' : files.map((file) => `- \`${file}\``).join('\n'),
    '',
    '### 验收标准',
    acceptance,
    '',
    '### 验证命令',
    verify,
    '',
    '### 风险边界',
    risk,
    questions.length > 0 ? '\n### 待确认问题\n' + questions.map((question, index) => `${index + 1}. ${question}`).join('\n') : '',
  ]
  const lines = ['<!-- dsh-bao:brief:v1 -->']
  if (source === 'model') lines.push(`> 由模型深化${model ? '（' + model + '）' : ''}；风险分级仍由本地规则判定。`, '')
  lines.push(...body)
  return lines.filter((line, index, all) => !(line === '' && all[index - 1] === '')).join('\n')
}

function goalOf(text) {
  const cleaned = text
    .replace(/^(请|麻烦|帮我|帮忙|把|需要|我要|想要)\s*/u, '')
    .replace(/[。！!？?].*$/u, '')
    .trim()
  const first = cleaned.split(/[，,；;\n]/u)[0]?.trim() ?? cleaned
  const goal = first === '' ? cleaned : first
  return goal.length > 80 ? goal.slice(0, 80) + '…' : goal
}
