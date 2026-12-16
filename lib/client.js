/* 小宝 · 项目注意力助理（client 半）
 * 侧边栏入口 + 中间列分诊面板 + 待办角标 + 一句话交办。
 * 纯 DOM，无框架依赖，风格与 dsh-global-memory / dsh-taskboard 的中间列协议保持一致。
 */
window.__ModuleLoader__.load({
  id: 'dsh-xiaobao',
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports

    const PANEL_NAME = 'bao'
    const ACTIVATE_EVENT = 'dsh-panel-activate'
    const ACTIVE_ATTR = 'data-dsh-bao-active'
    const OTHER_ACTIVE_ATTRS = ['data-dsh-taskboard-active', 'data-dsh-memory-active', 'data-dsh-ssh-active']
    const ENTRY_SELECTOR = '[data-dsh-bao-entry]'
    const VIEW_SELECTOR = '[data-dsh-bao-view]'
    const SIDEBAR_ROOT_SELECTOR = '[data-pane="sidebar"], [class*="sidebarCol"]'
    const CONVERSATION_COLUMN_SELECTOR = '[data-pane="conversation"], [class*="centerCol"]'
    const SIDEBAR_ROW_SELECTOR = '[data-session-id], [data-dsh-session-row], [class*="sessionRow"]'
    const FAMILY_SELECTOR = '[data-dsh-taskboard-entry], [data-dsh-ssh-entry], [data-dsh-memory-entry], [data-dsh-bao-entry]'

    const ICON = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">'
      + '<path d="M12 3.2l2.1 5.1 5.5.5-4.2 3.6 1.3 5.4L12 14.9l-4.7 2.9 1.3-5.4-4.2-3.6 5.5-.5L12 3.2z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/>'
      + '</svg>'

    const state = {
      open: false,
      loading: false,
      triage: null,
      backend: 'taskboard',
      stale: false,
      fetchedAt: 0,
      dataAt: 0,
      error: '',
      draft: '',
      acceptance: '',
      projectId: '',
      busy: false,
      message: '',
      created: null,
      toast: '',
      digestLoading: false,
      reportLoading: false,
      actionId: '',
      briefTaskId: '',
      brief: null,
      briefTries: 0,
      selfcheck: null,
      selfcheckLoading: false,
      subtasks: [],
      subtaskBusy: '',
      timelineReports: [],
      timelineSessions: [],
      timelineLoading: false,
      timelineLoadedAt: 0,
      timelineGenerating: '',
      timelineError: '',
    }
    const listeners = new Set()
    let entryElement = null
    let toastTimer = null
    // 宿主注入的 sessions 服务（见 package.json dsh.client.inject）：用来跳到新开的小宝模式会话。
    let sessionsApi = null

    function notify() {
      for (const listener of listeners) listener()
    }

    function el(tag, className, text) {
      const node = document.createElement(tag)
      if (className !== undefined) node.className = className
      if (text !== undefined) node.textContent = text
      return node
    }

    function ensureStyles() {
      if (document.getElementById('dshb-style') !== null) return
      const style = document.createElement('style')
      style.id = 'dshb-style'
      style.textContent = [
        '.dshb-entry { display: flex; align-items: center; gap: 8px; width: 100%; padding: 7px 10px; margin: 1px 0; border: 0; border-radius: 8px; background: transparent; color: var(--dsw-alias-label-secondary); font: inherit; font-size: 13px; cursor: pointer; text-align: left; }',
        '.dshb-entry:hover { background: var(--dsw-specific-sidebar-nav-item-hover); color: var(--dsw-alias-label-primary); }',
        '.dshb-entry[data-active="true"] { background: var(--dsw-specific-sidebar-nav-item-active); color: var(--dsw-alias-label-primary); font-weight: 600; }',
        '.dshb-entryIcon { display: inline-flex; width: 16px; height: 16px; flex: none; align-items: center; justify-content: center; }',
        '.dshb-entryLabel { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
        '.dshb-badge { flex: none; min-width: 17px; height: 17px; padding: 0 5px; border-radius: 9px; background: var(--dsw-alias-button-info-fill); color: var(--dsw-alias-label-primary-foreground); font-size: 10.5px; line-height: 17px; text-align: center; }',
        '.dshb-view { position: absolute; inset: 0; display: flex; flex-direction: column; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); z-index: 40; }',
        '.dshb-head { display: flex; align-items: baseline; gap: 10px; padding: 14px 16px 10px; border-bottom: 1px solid var(--dsw-alias-border-l2); flex: none; }',
        '.dshb-title { font-size: 15px; font-weight: 650; }',
        '.dshb-sub { font-size: 11.5px; color: var(--dsw-alias-label-tertiary); }',
        '.dshb-headActions { margin-left: auto; display: flex; gap: 6px; }',
        '.dshb-btn { padding: 4px 12px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 7px; background: transparent; color: var(--dsw-alias-label-primary); font: inherit; font-size: 12px; cursor: pointer; }',
        '.dshb-btn:hover { background: var(--dsw-alias-interactive-bg-hover); }',
        '.dshb-btn:disabled { opacity: .5; cursor: default; }',
        '.dshb-btnPrimary { background: var(--dsw-alias-button-info-fill); border-color: transparent; color: var(--dsw-alias-label-primary-foreground); }',
        '.dshb-btnPrimary:hover { background: var(--dsw-alias-button-info-hover); opacity: 1; }',
'.dshb-body { flex: 1; min-height: 0; overflow-y: auto; padding: 12px 16px 20px; display: flex; flex-direction: column; gap: 14px; }',
        '.dshb-section { display: flex; flex-direction: column; gap: 8px; }',
        '.dshb-sectionTitle { font-size: 11.5px; font-weight: 600; letter-spacing: .04em; color: var(--dsw-alias-label-tertiary); text-transform: uppercase; }',
        '.dshb-muted { font-size: 12.5px; color: var(--dsw-alias-label-tertiary); }',
        '.dshb-card { display: flex; flex-direction: column; gap: 4px; padding: 10px 12px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 10px; background: transparent; text-align: left; color: inherit; font: inherit; cursor: pointer; }',
        '.dshb-card:hover { background: var(--dsw-alias-interactive-bg-hover); }',
        '.dshb-focus { border-color: var(--dsw-alias-state-business-primary); }',
        '.dshb-rowTop { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }',
        '.dshb-chip { padding: 0 7px; border-radius: 999px; background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-secondary); font-size: 11px; line-height: 18px; }',
        '.dshb-reason { font-size: 11.5px; color: var(--dsw-alias-state-warn-primary); }',
        '.dshb-cardTitle { font-size: 13px; line-height: 1.45; }',
        '.dshb-meta { font-size: 11.5px; color: var(--dsw-alias-label-tertiary); }',
        '.dshb-risk { display: flex; gap: 8px; align-items: baseline; font-size: 12.5px; line-height: 1.5; }',
        '.dshb-dot { flex: none; width: 6px; height: 6px; margin-top: 6px; border-radius: 50%; background: var(--dsw-alias-state-warn-primary); }',
        '.dshb-form { display: flex; flex-direction: column; gap: 8px; padding: 12px; border: 1px dashed var(--dsw-alias-border-l2); border-radius: 10px; }',
        '.dshb-input, .dshb-textarea, .dshb-select { width: 100%; box-sizing: border-box; color: var(--dsw-alias-label-primary); background: var(--dsw-specific-input-major); border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px; outline: none; padding: 7px 9px; font: inherit; font-size: 12.5px; }',
        '.dshb-textarea { resize: vertical; min-height: 62px; line-height: 1.5; }',
        '.dshb-input:focus, .dshb-textarea:focus, .dshb-select:focus { border-color: var(--dsw-alias-state-business-primary); }',
        '.dshb-formFoot { display: flex; align-items: center; gap: 8px; }',
        '.dshb-hint { font-size: 11px; color: var(--dsw-alias-label-tertiary); flex: 1; }',
        '.dshb-created { padding: 10px 12px; border-radius: 10px; border: 1px solid var(--dsw-alias-state-success-primary, var(--dsw-alias-border-l2)); font-size: 12.5px; line-height: 1.5; }',
        '.dshb-actions { display: flex; gap: 6px; margin-top: 3px; flex-wrap: wrap; }',
        '.dshb-mini { padding: 1px 9px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 6px; background: transparent; color: var(--dsw-alias-label-secondary); font: inherit; font-size: 11.5px; line-height: 18px; cursor: pointer; }',
        '.dshb-mini:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }',
        '.dshb-mini:disabled { opacity: .5; cursor: default; }',
        '.dshb-brief { white-space: pre-wrap; font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-secondary); max-height: 180px; overflow: auto; padding: 8px 10px; border-left: 2px solid var(--dsw-alias-state-business-primary); }',
        '.dshb-check { display: flex; gap: 8px; font-size: 12px; line-height: 1.5; }',
      '.dshb-ok { color: var(--dsw-alias-state-success-primary, #2e7d32); }',
      '.dshb-warn { color: var(--dsw-alias-state-warn-primary); }',
      '.dshb-timelineSummary { font-size: 12.5px; line-height: 1.5; color: var(--dsw-alias-label-primary); }',
      '.dshb-timelinePoint { font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-secondary); }',
      '.dshb-timelineDetails { font-size: 11.5px; color: var(--dsw-alias-label-tertiary); }',
      '.dshb-timelineDetails > summary { cursor: pointer; }',
      '.dshb-timelineText { margin: 6px 0 0; padding: 8px 10px; border-left: 2px solid var(--dsw-alias-border-l2); white-space: pre-wrap; font: inherit; font-size: 11.5px; line-height: 1.55; color: var(--dsw-alias-label-secondary); max-height: 240px; overflow: auto; }',
      '.dshb-error { color: var(--dsw-alias-state-error-primary, #c62828); font-size: 12px; white-space: pre-wrap; }',
      '.dshb-stale { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 8px 10px; border-radius: 8px; background: var(--dsw-alias-bg-warning-1, rgba(255,193,7,.14)); color: var(--dsw-alias-state-warning-primary, #8a6d00); font-size: 12px; }',
      '.dshb-empty { display: flex; flex-direction: column; gap: 6px; padding: 14px; border: 1px dashed var(--dsw-alias-border-l2); border-radius: 10px; }',
      '.dshb-emptyTitle { font-size: 13px; font-weight: 600; color: var(--dsw-alias-label-primary); }',
        '.dshb-foot { flex: none; display: flex; align-items: center; gap: 8px; padding: 8px 16px; border-top: 1px solid var(--dsw-alias-border-l2); font-size: 11px; color: var(--dsw-alias-label-tertiary); }',
        '.dshb-toast { position: absolute; left: 50%; bottom: 56px; transform: translateX(-50%); max-width: 80%; padding: 6px 12px; border-radius: 8px; background: var(--dsw-alias-bg-mask-1, rgba(0,0,0,.72)); color: var(--dsw-alias-label-primary-foreground); font-size: 12px; z-index: 9; pointer-events: none; }',
      ].join('\n')
      document.head.append(style)
    }

    async function api(path, options) {
      const init = options ?? {}
      const res = await fetch(path, {
        method: init.method ?? 'GET',
        headers: { accept: 'application/json', ...(init.body === undefined ? {} : { 'content-type': 'application/json' }) },
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        signal: AbortSignal.timeout(Number(init.timeoutMs) > 0 ? Number(init.timeoutMs) : 20000),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok || data?.ok === false) throw new Error(data?.error ?? ('HTTP ' + res.status))
      return data
    }

    function toast(text) {
      state.toast = text
      notify()
      if (toastTimer !== null) clearTimeout(toastTimer)
      toastTimer = setTimeout(() => {
        state.toast = ''
        notify()
      }, 2200)
    }

    function render() {
      const container = document.querySelector(VIEW_SELECTOR)
      if (container !== null && container.isConnected) renderPanel(container)
    }

    async function loadTriage(force) {
      if (state.loading) return
      const hasActiveSubtask = state.subtasks.some((run) => ['starting', 'running', 'reviewing'].includes(run.status))
      if (!force && state.triage !== null && Date.now() - state.fetchedAt < (hasActiveSubtask ? 3000 : 12000)) return
      state.loading = true
      state.error = ''
      notify()
      try {
        const data = await api('/api/dsh-bao/triage' + (force ? '?force=1' : ''))
        state.triage = data.triage ?? null
        state.subtasks = Array.isArray(data.subtasks) ? data.subtasks : []
        state.backend = data.backend ?? state.backend
        state.stale = data.stale === true
        // fetchedAt 只用于本地 12s 去抖；dataAt 是服务端给的「数据时刻」，
        // 过期横幅必须用它，否则会显示成「刚刚的快照」，等于骗人。
        state.fetchedAt = Date.now()
        const raw = data.fetchedAt
        const dataAt = typeof raw === 'number' ? raw : Date.parse(raw)
        state.dataAt = Number.isFinite(dataAt) ? dataAt : 0
        updateBadge()
      } catch (error) {
        state.error = error instanceof Error ? error.message : String(error)
      } finally {
        state.loading = false
        notify()
      }
    }

    async function loadSelfcheck() {
      if (state.selfcheckLoading) return
      state.selfcheckLoading = true
      notify()
      try {
        state.selfcheck = await api('/api/dsh-bao/selfcheck')
      } catch (error) {
        toast('自检失败：' + (error instanceof Error ? error.message : String(error)))
      } finally {
        state.selfcheckLoading = false
        notify()
      }
    }

    async function loadTimeline(force) {
      if (state.timelineLoading) return
      if (!force && state.timelineLoadedAt > 0 && Date.now() - state.timelineLoadedAt < (state.open ? 12000 : 30000)) return
      state.timelineLoading = true
      state.timelineError = ''
      try {
        const data = await api('/api/dsh-bao/timeline-reports?limit=5')
        state.timelineReports = Array.isArray(data.reports) ? data.reports : []
        state.timelineSessions = Array.isArray(data.sessions) ? data.sessions : []
        state.timelineLoadedAt = Date.now()
      } catch (error) {
        state.timelineError = error instanceof Error ? error.message : String(error)
      } finally {
        state.timelineLoading = false
        notify()
      }
    }

    async function generateTimeline(sessionId) {
      if (state.timelineGenerating !== '') return
      state.timelineGenerating = sessionId === '' ? '__current__' : sessionId
      notify()
      try {
        const result = await api('/api/dsh-bao/timeline-reports', {
          method: 'POST',
          timeoutMs: 90000,
          body: sessionId === '' ? { action: 'generate' } : { action: 'generate', sessionId },
        })
        if (result.created === true) {
          toast('已生成时间线报告（' + (result.report?.source === 'model' ? '模型摘要' : '规则摘要') + '）')
        } else {
          toast(result.reason ?? '没有新进展，保留上一份报告')
        }
        await loadTimeline(true)
      } catch (error) {
        toast('生成时间线报告失败：' + (error instanceof Error ? error.message : String(error)))
      } finally {
        state.timelineGenerating = ''
        notify()
      }
    }

    async function testIm() {
      try {
        const result = await api('/api/dsh-bao/notify-test', { method: 'POST', body: {} })
        toast(result.sent === true ? '已发送测试通知，去手机看看' : '没有配置 IM webhook（config.imWebhook）')
      } catch (error) {
        toast('发送失败：' + (error instanceof Error ? error.message : String(error)))
      }
    }

    async function sendDigest() {
      if (state.digestLoading) return
      state.digestLoading = true
      notify()
      try {
        const result = await api('/api/dsh-bao/digest?send=1', { method: 'POST', body: {} })
        toast(result.sent === true ? '简报已推送到 IM' : '简报已生成，但没推出去（未配置 webhook？）')
      } catch (error) {
        toast('简报失败：' + (error instanceof Error ? error.message : String(error)))
      } finally {
        state.digestLoading = false
        notify()
      }
    }

    // 「小宝模式汇报」：让宿主真开一个 preset=bao 的 GUI 会话并发出汇报请求，然后跳过去。
    async function openBaoReport() {
      if (state.reportLoading) return
      state.reportLoading = true
      notify()
      try {
        const result = await api('/api/dsh-bao/report-session', { method: 'POST', body: {} })
        const id = typeof result?.sessionId === 'string' ? result.sessionId : ''
        if (id === '') throw new Error('宿主没有返回会话 id')
        setOpen(false)
        if (sessionsApi !== null && typeof sessionsApi.open === 'function') {
          sessionsApi.open(id)
        } else {
          window.open('/?session=' + encodeURIComponent(id), '_blank', 'noopener,noreferrer')
        }
      } catch (error) {
        toast('小宝模式汇报失败：' + (error instanceof Error ? error.message : String(error)))
      } finally {
        state.reportLoading = false
        notify()
      }
    }

    async function submitIntake() {
      if (state.busy) return
      const request = state.draft.trim()
      if (request === '') {
        state.message = '先写一句要交办的事'
        notify()
        return
      }
      state.busy = true
      state.message = ''
      state.created = null
      notify()
      try {
        const data = await api('/api/dsh-bao/intake', {
          method: 'POST',
          // 模型深化会读候选文件并等模型回答（默认上限 45s），面板超时要覆盖这段等待。
          timeoutMs: 120000,
          body: {
            request,
            acceptance: state.acceptance.trim() === '' ? undefined : state.acceptance.trim(),
            project: state.projectId === '' ? undefined : state.projectId,
          },
        })
        state.created = data
        state.brief = data.created === true ? (data.brief ?? null) : null
        state.draft = ''
        state.acceptance = ''
        state.triage = null
        await loadTriage(true)
      } catch (error) {
        state.message = error instanceof Error ? error.message : String(error)
      } finally {
        state.busy = false
        notify()
      }
    }

    function openTaskboard() {
      const entry = document.querySelector('[data-dsh-taskboard-entry]')
      if (entry instanceof HTMLElement) {
        entry.click()
        setOpen(false)
        return
      }
      toast('没找到任务看板入口，请从侧边栏打开「任务看板」')
    }

    function copyIdentifier(item) {
      const text = item.identifier ?? item.taskId ?? ''
      const write = navigator.clipboard?.writeText?.(text)
      if (write !== undefined && typeof write.then === 'function') {
        write.then(() => toast('已复制卡号 ' + text)).catch(() => toast('卡号：' + text))
      } else {
        toast('卡号：' + text)
      }
    }

    async function runAction(item, body, successText) {
      if (state.actionId !== '') return
      state.actionId = item.taskId
      notify()
      try {
        await api('/api/dsh-bao/action', { method: 'POST', body: { id: item.taskId, ...body } })
        toast(successText)
        state.triage = null
        await loadTriage(true)
      } catch (error) {
        toast('操作失败：' + (error instanceof Error ? error.message : String(error)))
      } finally {
        state.actionId = ''
        notify()
      }
    }

    const SUBTASK_STATUS_LABEL = {
      starting: '启动中',
      running: '执行中',
      reviewing: '审核中',
      awaiting_review: '待审核',
      passed: '已通过',
      accepted: '已验收',
      changes_requested: '要求修改',
      review_error: '审核异常',
      failed: '失败',
      timed_out: '超时',
      paused: '已暂停',
      interrupted: '已中断',
    }
    const SUBTASK_ACTIVE = ['starting', 'running', 'reviewing']
    const SUBTASK_ATTENTION = ['awaiting_review', 'passed', 'accepted', 'changes_requested', 'review_error', 'failed', 'timed_out', 'paused', 'interrupted']

    async function runSubtask(body, successText) {
      if (state.subtaskBusy !== '') return
      state.subtaskBusy = body.runId ?? body.task ?? 'subtask'
      notify()
      try {
        const result = await api('/api/dsh-bao/subtask', { method: 'POST', body })
        toast(result.summary ?? successText)
        state.triage = null
        await loadTriage(true)
      } catch (error) {
        toast('操作失败：' + (error instanceof Error ? error.message : String(error)))
      } finally {
        state.subtaskBusy = ''
        notify()
      }
    }

    function subtaskActions(run) {
      const row = el('div', 'dshb-actions')
      row.addEventListener('click', (event) => event.stopPropagation())
      if (SUBTASK_ACTIVE.includes(run.status)) {
        row.append(actionButton('暂停', () => {
          if (!window.confirm('暂停这个子任务？会取消当前执行/审核会话。')) return
          runSubtask({ action: 'pause', runId: run.runId, reason: '面板暂停' }, '已暂停子任务').catch(() => {})
        }))
      }
      if (SUBTASK_ACTIVE.includes(run.status) || run.canRerun === true) {
        row.append(actionButton('纠正', () => {
          const text = window.prompt('给这次子任务追加纠正（执行中会实时送达；否则带入重跑）')
          if (text === null || text.trim() === '') return
          runSubtask({ action: 'correct', runId: run.runId, text: text.trim() }, '已追加纠正').catch(() => {})
        }))
      }
      if (run.canRerun === true) {
        row.append(actionButton('重跑', () => {
          if (!window.confirm('重跑会让小宝再次在项目工作目录里启动标准模式子任务执行这张卡，继续？')) return
          runSubtask({ action: 'rerun', runId: run.runId }, '已重跑子任务').catch(() => {})
        }))
      }
      if (run.canReview === true) {
        row.append(actionButton('审核', () => {
          runSubtask({ action: 'review', runId: run.runId }, '已发起独立审核').catch(() => {})
        }))
      }
      return row
    }

    function renderSubtaskSection() {
      const all = Array.isArray(state.subtasks) ? state.subtasks : []
      if (all.length === 0) return null
      const sorted = all
        .filter((run) => SUBTASK_ACTIVE.includes(run.status) || SUBTASK_ATTENTION.includes(run.status))
        .sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')))
      const section = el('div', 'dshb-section')
      // 计数始终显示：下面列出的就是待你注意/进行中的那些记录，暂停、超时、出错的也要算进去。
      section.append(sectionHead('子任务', sorted.length))
      if (sorted.length === 0) {
        section.append(el('div', 'dshb-muted', '没有运行中的子任务记录。'))
        return section
      }
      for (const run of sorted.slice(0, 6)) {
        const row = el('div', 'dshb-card dshb-subtask')
        const top = el('div', 'dshb-rowTop')
        const label = SUBTASK_STATUS_LABEL[run.status] ?? run.status
        top.append(el('span', 'dshb-chip', label))
        top.append(el('div', 'dshb-cardTitle', (run.taskIdentifier ?? run.taskId) + ' · ' + String(run.taskTitle ?? '')))
        row.append(top)
        const metaParts = []
        if (run.projectName) metaParts.push(run.projectName)
        metaParts.push('attempt ' + run.attempt)
        if (run.elapsedMs > 0) metaParts.push('耗时 ' + formatElapsed(run.elapsedMs))
        if (run.cardStatus) metaParts.push('卡片 ' + run.cardStatus)
        row.append(el('div', 'dshb-meta', metaParts.join(' · ')))
        const detail = run.error ?? (run.review?.textExcerpt && run.review.textExcerpt.trim() !== '' ? run.review.textExcerpt : '') ?? ''
        if (String(detail).trim() !== '') row.append(el('div', 'dshb-meta', truncateText(String(detail).replace(/\s+/g, ' ').trim(), 240)))
        row.append(subtaskActions(run))
        section.append(row)
      }
      if (sorted.length > 6) section.append(el('div', 'dshb-muted', '还有 ' + (sorted.length - 6) + ' 条较早的子任务记录。'))
      return section
    }

    function formatTimelineTime(value) {
      if (typeof value !== 'string' || value === '') return ''
      const parsed = Date.parse(value)
      if (!Number.isFinite(parsed)) return value
      return new Date(parsed).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
    }

    function timelinePoints(items, max) {
      const values = Array.isArray(items) ? items : []
      const box = el('div', 'dshb-timelinePoints')
      for (const item of values.slice(0, max)) box.append(el('div', 'dshb-timelinePoint', '· ' + truncateText(String(item), 260)))
      if (values.length > max) box.append(el('div', 'dshb-meta', '还有 ' + (values.length - max) + ' 条，展开完整报告查看。'))
      return box
    }

    function renderTimelineSection() {
      const reports = Array.isArray(state.timelineReports) ? state.timelineReports : []
      const sessions = Array.isArray(state.timelineSessions) ? state.timelineSessions : []
      const section = el('div', 'dshb-section')
      section.append(sectionHead('会话时间线', reports.length))
      section.append(el('div', 'dshb-muted', '把会话进展压成可追溯的小结：最新进展、工具活动/报错与下一步。'))

      const toolbar = el('div', 'dshb-actions')
      const currentBtn = el('button', 'dshb-mini', state.timelineGenerating === '__current__' ? '正在总结…' : '总结最近活跃会话')
      currentBtn.disabled = state.timelineGenerating !== ''
      currentBtn.addEventListener('click', () => {
        generateTimeline('').catch(() => {})
      })
      const refreshBtn = el('button', 'dshb-mini', state.timelineLoading ? '刷新中…' : '刷新时间线')
      refreshBtn.disabled = state.timelineLoading
      refreshBtn.addEventListener('click', () => {
        loadTimeline(true).catch(() => {})
      })
      toolbar.append(currentBtn, refreshBtn)
      section.append(toolbar)

      if (state.timelineError !== '') section.append(el('div', 'dshb-error', '时间线读取失败：' + state.timelineError))

      const activeSessions = sessions.filter((session) => Number(session.newEvents) > 0).slice(0, 4)
      if (activeSessions.length > 0) {
        const activeBox = el('div', 'dshb-section')
        activeBox.append(el('div', 'dshb-sectionTitle', '有新进展的会话'))
        for (const session of activeSessions) {
          const card = el('div', 'dshb-card dshb-timelineSession')
          const top = el('div', 'dshb-rowTop')
          top.append(el('span', 'dshb-chip', session.newEvents + ' 条新事件'))
          top.append(el('div', 'dshb-cardTitle', truncateText(String(session.title ?? session.sessionId), 80)))
          card.append(top)
          const metaParts = []
          if (session.eventCount > 0) metaParts.push('共 ' + session.eventCount + ' 条事件')
          if (session.lastReportAt) metaParts.push('上次报告 ' + formatTimelineTime(session.lastReportAt))
          if (session.lastActivityAt) metaParts.push('最近活动 ' + formatTimelineTime(session.lastActivityAt))
          if (metaParts.length > 0) card.append(el('div', 'dshb-meta', metaParts.join(' · ')))
          const row = el('div', 'dshb-actions')
          const btn = el('button', 'dshb-mini', state.timelineGenerating === session.sessionId ? '正在总结…' : '总结这个会话')
          btn.disabled = state.timelineGenerating !== ''
          btn.addEventListener('click', (event) => {
            event.stopPropagation()
            generateTimeline(session.sessionId).catch(() => {})
          })
          row.append(btn)
          card.append(row)
          activeBox.append(card)
        }
        section.append(activeBox)
      }

      if (reports.length === 0) {
        section.append(el('div', 'dshb-muted', state.timelineLoading ? '正在读取时间线…' : '还没有时间线报告。对话开始后点「总结最近活跃会话」。'))
        return section
      }
      for (const report of reports.slice(0, 3)) {
        const card = el('div', 'dshb-card dshb-timelineReport')
        const top = el('div', 'dshb-rowTop')
        top.append(el('span', 'dshb-chip', report.source === 'model' ? '模型摘要' : '规则摘要'))
        const trigger = report.trigger === 'auto' ? '自动' : (report.trigger === 'tool' ? '会话请求' : '手动')
        top.append(el('span', 'dshb-meta', trigger + ' · ' + formatTimelineTime(report.generatedAt)))
        card.append(top)
        card.append(el('div', 'dshb-cardTitle', truncateText(String(report.title ?? '会话'), 100)))
        card.append(el('div', 'dshb-timelineSummary', String(report.summary ?? '')))
        if (Array.isArray(report.progress) && report.progress.length > 0) card.append(timelinePoints(report.progress, 3))
        if (Array.isArray(report.nextSteps) && report.nextSteps.length > 0) {
          card.append(el('div', 'dshb-meta', '下一步：' + report.nextSteps.slice(0, 2).join('；')))
        }
        if (typeof report.fallbackReason === 'string' && report.fallbackReason !== '') {
          card.append(el('div', 'dshb-meta', report.fallbackReason + '，已使用规则摘要。'))
        }
        if (typeof report.text === 'string' && report.text !== '') {
          const details = el('details', 'dshb-timelineDetails')
          const summary = el('summary', undefined, '展开完整报告')
          details.append(summary)
          details.append(el('pre', 'dshb-timelineText', report.text))
          card.append(details)
        }
        section.append(card)
      }
      if (reports.length > 3) section.append(el('div', 'dshb-muted', '还有 ' + (reports.length - 3) + ' 份较早报告。'))
      return section
    }

    function formatElapsed(ms) {
      const total = Math.max(0, Math.round(Number(ms) / 1000))
      if (total < 60) return total + ' 秒'
      const minutes = Math.floor(total / 60)
      if (minutes < 60) return minutes + ' 分'
      const hours = Math.floor(minutes / 60)
      return hours + ' 小时 ' + (minutes % 60) + ' 分'
    }

    function truncateText(text, max) {
      return text.length <= max ? text : text.slice(0, max - 1) + '…'
    }

    function actionButton(label, onclick) {
      const button = el('button', 'dshb-mini', label)
      button.addEventListener('click', (event) => {
        event.stopPropagation()
        onclick()
      })
      return button
    }

    function taskActions(item) {
      const row = el('div', 'dshb-actions')
      row.addEventListener('click', (event) => event.stopPropagation())
      if (item.status === 'todo') {
        row.append(actionButton('开始', () => {
          runAction(item, { action: 'status', status: 'in_progress' }, '已开始 ' + item.identifier).catch(() => {})
        }))
        row.append(actionButton('派小宝干', () => {
          if (!window.confirm('让小宝起一个标准模式子任务执行 ' + item.identifier + '？\n它会在项目工作目录里直接改文件。')) return
          runSubtask({ action: 'start', task: item.taskId }, '已启动子任务').catch(() => {})
        }))
      }
      if (item.status === 'in_progress' || item.status === 'in_review') {
        row.append(actionButton('完成', () => {
          if (!window.confirm('把 ' + item.identifier + ' 标记为完成？')) return
          runAction(item, { action: 'status', status: 'done' }, '已完成 ' + item.identifier).catch(() => {})
        }))
      }
      if (item.status === 'blocked') {
        row.append(actionButton('解开', () => {
          runAction(item, { action: 'status', status: 'todo' }, '已解开 ' + item.identifier).catch(() => {})
        }))
      }
      if (item.status !== 'done' && item.status !== 'canceled') {
        row.append(actionButton('搁置', () => {
          runAction(item, { action: 'status', status: 'backlog' }, '已搁置 ' + item.identifier).catch(() => {})
        }))
        row.append(actionButton('备注', () => {
          const text = window.prompt('给 ' + item.identifier + ' 写一条备注')
          if (text === null || text.trim() === '') return
          runAction(item, { action: 'comment', text: text.trim() }, '已写备注').catch(() => {})
        }))
      }
      return row
    }

    function taskCard(item, extraClass) {
      const card = el('div', 'dshb-card' + (extraClass === undefined ? '' : ' ' + extraClass))
      card.setAttribute('role', 'button')
      card.tabIndex = 0
      const top = el('div', 'dshb-rowTop')
      top.append(el('span', 'dshb-chip', item.projectName ?? ''))
      top.append(el('span', 'dshb-reason', item.reason ?? ''))
      card.append(top)
      card.append(el('div', 'dshb-cardTitle', item.title ?? '（无标题）'))
      const metaText = [item.identifier, item.priority !== undefined && item.priority !== 'none' ? item.priority : '', item.ageText ?? '']
        .filter((part) => part !== '' && part !== undefined)
        .join(' · ')
      card.append(el('div', 'dshb-meta', metaText))
      if (item.taskId !== undefined && item.status !== 'done' && item.status !== 'canceled') {
        card.append(taskActions(item))
      }
      const onActivate = () => copyIdentifier(item)
      card.addEventListener('click', onActivate)
      card.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          onActivate()
        }
      })
      return card
    }

    function sectionHead(text, count) {
      const row = el('div', 'dshb-sectionTitle', count === undefined ? text : text + '（' + count + '）')
      return row
    }

    function cleanBrief(body) {
      const text = String(body ?? '')
        .replace(/<!--[\s\S]*?-->/g, '')
        .trim()
      return text.length > 1200 ? text.slice(0, 1200) + '…' : text
    }

    function renderIntakeForm() {
      const form = el('div', 'dshb-form')
      const select = el('select', 'dshb-select')
      const auto = el('option', undefined, '自动（按当前会话目录）')
      auto.value = ''
      select.append(auto)
      const projects = state.triage?.projects ?? []
      for (const project of projects) {
        const option = el('option', undefined, project.name)
        option.value = project.id
        select.append(option)
      }
      select.value = state.projectId
      select.addEventListener('change', () => {
        state.projectId = select.value
      })

      const textarea = el('textarea', 'dshb-textarea')
      textarea.placeholder = '一句话交办，例：把报价页的筛选条件记住，验收：刷新后仍保留'
      textarea.value = state.draft
      textarea.addEventListener('input', () => {
        state.draft = textarea.value
      })

      const acceptance = el('input', 'dshb-input')
      acceptance.placeholder = '验收标准（可留空，留空会要求先澄清）'
      acceptance.value = state.acceptance
      acceptance.addEventListener('input', () => {
        state.acceptance = acceptance.value
      })

      const foot = el('div', 'dshb-formFoot')
      foot.append(el('span', 'dshb-hint', '交办后会保留你的原话，并进入需求翻译流程'))
      const button = el('button', 'dshb-btn dshb-btnPrimary', state.busy ? '交办中…' : '交办')
      button.disabled = state.busy
      button.addEventListener('click', () => {
        submitIntake().catch(() => {})
      })
      foot.append(button)

      form.append(select, textarea, acceptance, foot)
      if (state.message !== '') form.append(el('div', 'dshb-error', state.message))
      return form
    }

    function renderPanel(container) {
      try {
        renderPanelInner(container)
      } catch (error) {
        container.replaceChildren()
        container.style.display = 'flex'
        const box = el('div', 'dshb-error', '面板渲染失败：' + (error instanceof Error ? error.message + '\n' + error.stack : String(error)))
        box.style.padding = '16px'
        container.append(box)
      }
    }

    function renderPanelInner(container) {
      container.replaceChildren()
      container.style.display = state.open ? 'flex' : 'none'
      if (!state.open) return

      const head = el('div', 'dshb-head')
      const title = el('div', 'dshb-title', '小宝')
      const sub = el('div', 'dshb-sub', state.triage?.summary ?? '项目注意力助理')
      head.append(title, sub)
      const actions = el('div', 'dshb-headActions')
      const refresh = el('button', 'dshb-btn', state.loading ? '刷新中' : '刷新')
      refresh.disabled = state.loading
      refresh.addEventListener('click', () => {
        loadTriage(true).catch(() => {})
      })
      const boardBtn = el('button', 'dshb-btn', '看板')
      boardBtn.addEventListener('click', openTaskboard)
      const checkBtn = el('button', 'dshb-btn', state.selfcheckLoading ? '自检中' : '自检')
      checkBtn.disabled = state.selfcheckLoading
      checkBtn.addEventListener('click', () => {
        loadSelfcheck().catch(() => {})
      })
      const close = el('button', 'dshb-btn', '关闭')
      close.addEventListener('click', () => setOpen(false))
      const digestBtn = el('button', 'dshb-btn', state.digestLoading ? '推送中…' : '推简报')
      digestBtn.disabled = state.digestLoading
      digestBtn.addEventListener('click', () => {
        sendDigest().catch(() => {})
      })
      const reportBtn = el('button', 'dshb-btn', state.reportLoading ? '开小宝模式…' : '小宝模式汇报')
      reportBtn.disabled = state.reportLoading
      reportBtn.title = '开一个「小宝」模式会话并让它汇报当前注意力（省得手动选 Agent）'
      reportBtn.addEventListener('click', () => {
        openBaoReport().catch(() => {})
      })
      actions.append(reportBtn, refresh, checkBtn, digestBtn, boardBtn, close)
      head.append(actions)
      container.append(head)

      const body = el('div', 'dshb-body')

      if (state.error !== '' && !state.stale) body.append(el('div', 'dshb-error', '看板读取失败：' + state.error))
      if (state.stale) {
        const when = state.dataAt === 0 ? '上一次成功' : new Date(state.dataAt).toLocaleTimeString('zh-CN', { hour12: false })
        const bar = el('div', 'dshb-stale', '看板暂时不可达，以下是 ' + when + ' 的快照。')
        const retry = el('button', 'dshb-chip', '重试')
        retry.addEventListener('click', () => { loadTriage(true).catch(() => {}) })
        bar.append(retry)
        body.append(bar)
      }
      if (state.loading && state.triage === null) body.append(el('div', 'dshb-muted', '正在读数据源…'))

      const intakeSection = el('div', 'dshb-section')
      intakeSection.append(sectionHead('交办一件事'))
      if (state.created !== null && state.created !== undefined && state.created.task !== undefined) {
        const box = el('div', 'dshb-created')
        box.append(el('div', undefined, state.created.deduped ? '已存在同类卡，未重复创建' : '已建卡 ' + state.created.task.identifier))
        box.append(el('div', 'dshb-meta', state.created.task.projectName + ' · ' + state.created.task.title))
        const createdId = state.created.task.id
        if (state.created.created === true && createdId !== undefined) {
          if (state.brief !== null && state.brief !== undefined) {
            const lane = state.brief.lane === 'C' ? 'C 类 · 高风险，需求翻译官会复核' : 'A 类 · 已本地即时深化'
            const deepener = state.brief.source === 'model' ? '模型深化' + (state.brief.model ? '：' + state.brief.model : '') : '规则稿'
            box.append(el('div', 'dshb-meta', lane + ' · ' + deepener + ' · 目标：' + (state.brief.goal ?? '')))
            if (typeof state.brief.fallbackReason === 'string' && state.brief.fallbackReason !== '') {
              box.append(el('div', 'dshb-meta', '模型深化未采纳：' + state.brief.fallbackReason))
            }
            if (Array.isArray(state.brief.questions) && state.brief.questions.length > 0) {
              box.append(el('div', 'dshb-meta', '待确认：' + state.brief.questions.join('；')))
            }
            if (typeof state.brief.briefText === 'string' && state.brief.briefText !== '') {
              box.append(el('div', 'dshb-brief', cleanBrief(state.brief.briefText)))
            }
          }
        }
        intakeSection.append(box)
      }
      intakeSection.append(renderIntakeForm())
      body.append(intakeSection)

      const triage = state.triage
      const subtaskSection = renderSubtaskSection()
      if (subtaskSection !== null) body.append(subtaskSection)
      body.append(renderTimelineSection())
      if (triage !== null && triage !== undefined) {
        const urgent = (triage.focus ?? []).filter((item) => item.kind !== 'todo')
        const section = el('div', 'dshb-section')
        section.append(sectionHead('此刻该管的事', urgent.length))
        if (urgent.length === 0) {
          section.append(el('div', 'dshb-muted', '没有非做不可的急事。'))
        } else {
          urgent.forEach((item, index) => {
            section.append(taskCard(item, index === 0 ? 'dshb-focus' : undefined))
          })
        }
        body.append(section)

        const todos = triage.todos ?? []
        const todoPanel = el('div', 'dshb-section')
        todoPanel.append(sectionHead('该做', triage.counts?.todos ?? todos.length))
        if (todos.length === 0) {
          todoPanel.append(el('div', 'dshb-muted', '没有待开工的卡。'))
        } else {
          for (const item of todos.slice(0, 6)) todoPanel.append(taskCard(item))
        }
        body.append(todoPanel)

        const waiting = (triage.attention ?? []).filter((item) => item.kind === 'waiting')
        const shownWaiting = urgent.filter((item) => item.kind === 'waiting')
        if (waiting.length > shownWaiting.length) {
          const more = el('div', 'dshb-section')
          more.append(sectionHead('其余等你拍板', waiting.length))
          for (const item of waiting.slice(shownWaiting.length)) more.append(taskCard(item))
          body.append(more)
        }

        const byProject = triage.byProject ?? []
        const runningRows = byProject.filter((project) => project.running > 0)
        const runningPanel = el('div', 'dshb-section')
        runningPanel.append(sectionHead('在推进', triage.counts?.running ?? 0))
        if (runningRows.length === 0) {
          runningPanel.append(el('div', 'dshb-muted', '没有正在推进的卡。'))
        } else {
          for (const project of runningRows) {
            const row = el('div', 'dshb-risk')
            row.append(el('span', 'dshb-dot'))
            row.append(el('div', undefined, project.name + ' · ' + project.running + ' 张' + (project.wipOver ? '（超 WIP 上限）' : '')))
            runningPanel.append(row)
          }
        }
        body.append(runningPanel)

        if (state.backend === 'local' && Number(triage.counts?.open ?? 0) === 0) {
          const hint = el('div', 'dshb-empty')
          hint.append(el('div', 'dshb-emptyTitle', '未检测到任务看板'))
          hint.append(el('div', 'dshb-muted', '当前是空的本地清单（数据在 ~/.dsh/storages/dsh-bao/tasks.json）。你可以直接在这里交办；要接看板：安装 dsh-taskboard 后点「刷新」，backend=auto 会自动切回。'))
          body.append(hint)
        }

        const risks = triage.risks ?? []
        const riskPanel = el('div', 'dshb-section')
        riskPanel.append(sectionHead('风险', risks.length))
        if (risks.length === 0) {
          riskPanel.append(el('div', 'dshb-muted', '没有发现卡住或空转。'))
        } else {
          for (const risk of risks.slice(0, 6)) {
            const row = el('div', 'dshb-risk')
            row.append(el('span', 'dshb-dot'))
            const who = risk.projectName ?? ''
            const what = risk.identifier !== undefined ? risk.identifier + ' ' + risk.title + ' · ' : ''
            row.append(el('div', undefined, (who === '' ? '' : who + ' · ') + what + risk.detail))
            riskPanel.append(row)
          }
        }
        body.append(riskPanel)
      }

      if (state.selfcheck !== null) {
        const panel = el('div', 'dshb-section')
        panel.append(sectionHead('自检 · ' + (state.selfcheck.ok ? '通过' : '有问题'), state.selfcheck.version))
        for (const check of state.selfcheck.checks ?? []) {
          const row = el('div', 'dshb-check')
          const mark = check.warn === true ? '⚠' : (check.ok ? '✓' : '✗')
          row.append(el('span', check.ok && check.warn !== true ? 'dshb-ok' : 'dshb-warn', mark))
          row.append(el('span', undefined, check.id + '：' + check.detail))
          panel.append(row)
        }
        if ((state.selfcheck.checks ?? []).some((check) => check.id === 'im' && check.warn !== true)) {
          const test = el('button', 'dshb-mini', '测试通知')
          test.addEventListener('click', () => {
            testIm().catch(() => {})
          })
          panel.append(test)
        }
        body.append(panel)
      }

      body.append(el('div', 'dshb-muted', '只看结论、不动手：点「小宝模式汇报」直接开一个「小宝」会话；手动新建时把 Agent 选成「小宝」也一样'))

      container.append(body)

      const foot = el('div', 'dshb-foot')
      const stamp = state.fetchedAt === 0 ? '尚未同步' : new Date(state.fetchedAt).toLocaleTimeString('zh-CN', { hour12: false })
      foot.append(el('span', undefined, '数据：' + (state.backend === 'local' ? '本地清单' : (state.stale ? '任务看板（旧快照）' : '任务看板'))))
      foot.append(el('span', undefined, '·'))
      foot.append(el('span', undefined, '更新于 ' + stamp))
      container.append(foot)

      if (state.toast !== '') container.append(el('div', 'dshb-toast', state.toast))
    }

    // ------------------------------------------------------------ open/close
    function setOpen(open) {
      if (state.open === open) return
      state.open = open
      if (open) {
        for (const attr of OTHER_ACTIVE_ATTRS) document.documentElement.removeAttribute(attr)
        document.documentElement.setAttribute(ACTIVE_ATTR, '')
        document.dispatchEvent(new CustomEvent(ACTIVATE_EVENT, { detail: PANEL_NAME }))
        loadTriage(true).catch(() => {})
        loadTimeline(true).catch(() => {})
      } else {
        document.documentElement.removeAttribute(ACTIVE_ATTR)
      }
      syncEntryActive()
      notify()
    }

    function updateBadge() {
      if (entryElement === null) return
      const badge = entryElement.querySelector('.dshb-badge')
      if (!(badge instanceof HTMLElement)) return
      const waiting = state.triage?.counts?.waitingUser ?? 0
      const todos = state.triage?.counts?.todos ?? 0
      const count = waiting + todos
      badge.textContent = String(count)
      badge.hidden = count === 0
      const parts = []
      if (waiting > 0) parts.push(waiting + ' 件等你拍板')
      if (todos > 0) parts.push(todos + ' 件该做')
      entryElement.title = '小宝 · 项目注意力助理' + (parts.length > 0 ? '：' + parts.join('，') : '')
    }

    // --------------------------------------------------------- sidebar entry
    function sidebarRoot() {
      const column = document.querySelector(SIDEBAR_ROOT_SELECTOR)
      if (column === null) return undefined
      const logoOwner = column.querySelector('[class*="logoRow"]')?.parentElement
      return logoOwner ?? (column.firstElementChild ?? undefined)
    }

    function newSessionButton(root) {
      const nested = root.querySelector('button[class*="newSession"]')
      if (nested !== null) return nested
      for (const child of root.children) {
        if (child.tagName === 'BUTTON') return child
      }
      return undefined
    }

    function placeEntry(root, entry) {
      const button = newSessionButton(root)
      if (button === undefined) return false
      if (entry.parentElement !== root) {
        const row = button.closest('[class*="logoRow"]')
        const base = (row !== null && row.parentElement === root) ? row : button
        const family = Array.from(root.children).filter(
          (node) => node instanceof HTMLElement && node.matches(FAMILY_SELECTOR),
        )
        const anchor = family.length > 0 ? family[family.length - 1].nextElementSibling : base.nextElementSibling
        root.insertBefore(entry, anchor)
      }
      return true
    }

    function syncEntryActive() {
      if (entryElement === null) return
      if (state.open) entryElement.dataset.active = 'true'
      else delete entryElement.dataset.active
    }

    function mountSidebarEntry() {
      if (document.querySelector(ENTRY_SELECTOR) !== null) return () => {}
      ensureStyles()
      const entry = document.createElement('button')
      entry.type = 'button'
      entry.setAttribute('data-dsh-bao-entry', '')
      entry.setAttribute('data-dsh-plugin', 'bao')
      entry.setAttribute('data-dsh-part', 'sidebar-entry')
      entry.className = 'dshb-entry'
      entry.setAttribute('aria-label', '小宝 · 项目注意力助理')
      entry.setAttribute('title', '小宝 · 项目注意力助理')
      entry.innerHTML = '<span class="dshb-entryIcon">' + ICON + '</span>'
        + '<span class="dshb-entryLabel">小宝</span>'
        + '<span class="dshb-badge" hidden>0</span>'
      entry.addEventListener('click', () => setOpen(!state.open))
      entryElement = entry
      updateBadge()

      let placed = false
      const tryPlace = () => {
        if (placed && document.body.contains(entry)) return
        const root = sidebarRoot()
        if (root === undefined) return
        placed = placeEntry(root, entry)
      }
      const observer = new MutationObserver(() => {
        tryPlace()
      })
      observer.observe(document.body, { childList: true, subtree: true })
      tryPlace()
      syncEntryActive()

      return () => {
        observer.disconnect()
        entry.remove()
        entryElement = null
      }
    }

    // --------------------------------------------------------- center panel
    function mountPanel() {
      let container = undefined

      const ensure = () => {
        if (container !== undefined && container.isConnected) return
        const column = document.querySelector(CONVERSATION_COLUMN_SELECTOR)
        if (column === null) return
        column.style.position = column.style.position === '' ? 'relative' : column.style.position
        container = el('div', 'dshb-view')
        container.setAttribute('data-dsh-bao-view', '')
        container.setAttribute('data-dsh-plugin', 'bao')
        container.style.display = state.open ? 'flex' : 'none'
        column.append(container)
        renderPanel(container)
      }
      const observer = new MutationObserver(() => {
        ensure()
      })
      observer.observe(document.body, { childList: true, subtree: true })

      const applyVisible = () => {
        if (container !== undefined) renderPanel(container)
      }
      listeners.add(applyVisible)

      const onOtherActivate = (event) => {
        const detail = event instanceof CustomEvent ? event.detail : undefined
        if (detail !== undefined && detail !== PANEL_NAME) setOpen(false)
      }
      document.addEventListener(ACTIVATE_EVENT, onOtherActivate)

      const onClickSidebarRow = (event) => {
        if (!state.open) return
        const target = event.target
        if (target instanceof HTMLElement && target.closest(SIDEBAR_ROW_SELECTOR) !== null) setOpen(false)
      }
      document.addEventListener('click', onClickSidebarRow, true)

      const onKeydown = (event) => {
        if (event.key === 'Escape' && state.open) setOpen(false)
      }
      document.addEventListener('keydown', onKeydown)

      ensure()

      return () => {
        observer.disconnect()
        listeners.delete(applyVisible)
        document.removeEventListener(ACTIVATE_EVENT, onOtherActivate)
        document.removeEventListener('click', onClickSidebarRow, true)
        document.removeEventListener('keydown', onKeydown)
        document.documentElement.removeAttribute(ACTIVE_ATTR)
        container?.remove()
        container = undefined
      }
    }

    // --------------------------------------------------------------- apply
    function apply(ctx) {
      sessionsApi = ctx?.sessions ?? null
      const disposers = []
      try {
        disposers.push(mountSidebarEntry())
        disposers.push(mountPanel())
      } catch (error) {
        console.warn('[dsh-bao] mount failed:', error)
      }
      let lastAutoRefresh = 0
      const timer = setInterval(() => {
        if (document.visibilityState === 'hidden') return
        const activeSubtask = state.subtasks.some((run) => ['starting', 'running', 'reviewing'].includes(run.status))
        if (!activeSubtask && Date.now() - lastAutoRefresh < 30000) return
        lastAutoRefresh = Date.now()
        loadTriage(false).catch(() => {})
        if (state.open) loadTimeline(false).catch(() => {})
      }, 5000)
      const onVisible = () => {
        if (document.visibilityState === 'visible') {
          loadTriage(false).catch(() => {})
          if (state.open) loadTimeline(false).catch(() => {})
        }
      }
      document.addEventListener('visibilitychange', onVisible)
      loadTriage(false).catch(() => {})
      ctx.effect(() => () => {
        clearInterval(timer)
        document.removeEventListener('visibilitychange', onVisible)
        for (const dispose of disposers.splice(0)) dispose()
      }, 'dsh-bao: ui mounts')
    }

    exports.apply = apply
    exports.inject = ['sessions']
    return module.exports
  },
})
