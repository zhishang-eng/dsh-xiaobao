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
    const TIMELINE_FETCH_LIMIT = 30
    const TIMELINE_GAP_MS = 2 * 60 * 60 * 1000
    const POLL_TICK_MS = 5000
    const TRIAGE_POLL_ACTIVE_MS = 15000
    const TRIAGE_POLL_IDLE_MS = 60000
    const TIMELINE_POLL_MS = 10000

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
      // 「选任务」：候选直接列成按钮；输入框可点选卡号/标题，也承接新任务交办。
      pickerText: '',
      pickerMessage: '',
      pickerPending: '',
      pickedTaskId: '',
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
      storage: null,
      storageLoading: false,
      storageBusy: false,
      subtasks: [],
      subtaskArchive: null,
      subtaskBusy: '',
      subtaskPage: 'main',
      timelineReports: [],
      timelineSessions: [],
      timelineLoading: false,
      timelineLoadedAt: 0,
      timelineGenerating: '',
      timelineRealtime: null,
      timelineRealtimeToggling: false,
      timelineError: '',
      failureRecovery: null,
    }
    const listeners = new Set()
    let entryElement = null
    let toastTimer = null
    // 重渲染前记下已展开的 details / 输入焦点 / 滚动位置，渲染后原样恢复。
    // 这样后台轮询即使带来新内容，也不会把正在翻看的下面「弹」回顶部。
    const openDetailKeys = new Set()
    let resetPanelScroll = true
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
      '.dshb-sectionHeadRow { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }',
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
        '.dshb-picker > summary { font-size: 11.5px; font-weight: 600; letter-spacing: .04em; color: var(--dsw-alias-label-tertiary); cursor: pointer; }',
        '.dshb-pickerBody { display: flex; flex-direction: column; gap: 8px; margin-top: 8px; }',
        '.dshb-pickerList { display: flex; flex-direction: column; gap: 6px; }',
        '.dshb-option { display: flex; flex-direction: column; gap: 3px; width: 100%; box-sizing: border-box; padding: 8px 10px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px; background: transparent; color: inherit; font: inherit; text-align: left; cursor: pointer; }',
        '.dshb-option:hover { background: var(--dsw-alias-interactive-bg-hover); }',
        '.dshb-option:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: 1px; }',
        '.dshb-optionSelected { border-color: var(--dsw-alias-state-business-primary); background: var(--dsw-alias-interactive-bg-hover); }',
        '.dshb-optionTop { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }',
        '.dshb-optionTitle { font-size: 12.5px; line-height: 1.45; color: var(--dsw-alias-label-primary); }',
        '.dshb-optionMeta { font-size: 11px; color: var(--dsw-alias-label-tertiary); }',
        '.dshb-optionReason { font-size: 11px; line-height: 1.45; color: var(--dsw-alias-state-warn-primary); }',
        '.dshb-pickerMore { font-size: 11.5px; color: var(--dsw-alias-label-tertiary); }',
        '.dshb-pickerMore > summary { cursor: pointer; padding: 2px 0; }',
        '.dshb-pickerMoreList { margin-top: 6px; }',
        '.dshb-pickerPicked { display: flex; flex-direction: column; gap: 4px; padding: 10px 12px; border: 1px solid var(--dsw-alias-state-business-primary); border-radius: 10px; }',
        '.dshb-pickerRow { display: flex; align-items: center; gap: 6px; }',
        '.dshb-pickerRow .dshb-input { flex: 1; min-width: 0; }',
        '.dshb-pickerPending { display: flex; flex-direction: column; gap: 6px; padding: 8px 10px; border: 1px dashed var(--dsw-alias-border-l2); border-radius: 8px; }',
        '.dshb-pickerMessage { line-height: 1.5; }',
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
      '.dshb-timelineGap { padding: 3px 10px; border: 1px dashed var(--dsw-alias-border-l2); border-radius: 8px; background: var(--dsw-alias-interactive-bg-hover); font-size: 11.5px; color: var(--dsw-alias-label-tertiary); }',
      '.dshb-timelineGap > summary { cursor: pointer; line-height: 1.5; }',
      '.dshb-timelineGapBody { margin-top: 4px; font-size: 11.5px; line-height: 1.5; color: var(--dsw-alias-label-tertiary); }',
      '.dshb-timelineOlder { font-size: 12px; color: var(--dsw-alias-label-secondary); }',
      '.dshb-timelineOlder > summary { cursor: pointer; padding: 2px 0; }',
      '.dshb-timelineOlderList { display: flex; flex-direction: column; gap: 8px; margin-top: 8px; }',
      '.dshb-timelineText { margin: 6px 0 0; padding: 8px 10px; border-left: 2px solid var(--dsw-alias-border-l2); white-space: pre-wrap; font: inherit; font-size: 11.5px; line-height: 1.55; color: var(--dsw-alias-label-secondary); max-height: 240px; overflow: auto; }',
      '.dshb-realtimeRow { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }',
      '.dshb-toggle { padding: 3px 10px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 999px; background: transparent; color: var(--dsw-alias-label-secondary); font: inherit; font-size: 12px; font-weight: 600; cursor: pointer; }',
      '.dshb-toggle:hover { background: var(--dsw-alias-interactive-bg-hover); }',
      '.dshb-toggleOn { background: var(--dsw-alias-button-info-fill); border-color: transparent; color: var(--dsw-alias-label-primary-foreground); }',
      '.dshb-toggleOn:hover { background: var(--dsw-alias-button-info-hover); }',
      '.dshb-toggle:disabled { opacity: .5; cursor: default; }',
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

    function footerTimeText() {
      const stamp = state.fetchedAt === 0 ? '尚未同步' : new Date(state.fetchedAt).toLocaleTimeString('zh-CN', { hour12: false })
      return '更新于 ' + stamp
    }

    // 后台轮询命中相同数据时不该重建整个面板，否则滚动位置会一直被拉回顶部。
    // 这里比较「看得见的内容」：忽略每次重新计算都会变的时钟/年龄/耗时字段。
    function stableSignature(value) {
      return JSON.stringify(value, (key, item) => (
        key === 'generatedAt' || key === 'ageText' || key === 'elapsedMs' ? undefined : item
      ))
    }

    function triageSignature() {
      return stableSignature({
        triage: state.triage,
        subtasks: state.subtasks,
        subtaskArchive: state.subtaskArchive,
        backend: state.backend,
        stale: state.stale,
        error: state.error,
        selfcheck: state.selfcheck,
        failureRecovery: state.failureRecovery,
      })
    }

    function timelineSignature() {
      return stableSignature({
        reports: state.timelineReports,
        sessions: state.timelineSessions,
        realtime: state.timelineRealtime,
        error: state.timelineError,
      })
    }

    function updateFooterClock() {
      if (typeof document.querySelector !== 'function') return
      const stamp = document.querySelector(VIEW_SELECTOR + ' [data-dshb-foot-time]')
      if (stamp !== null && stamp !== undefined) stamp.textContent = footerTimeText()
    }

    async function loadTriage(force, quiet = false) {
      if (state.loading) return
      const hasActiveSubtask = state.subtasks.some((run) => ['starting', 'running', 'reviewing'].includes(run.status))
      if (!force && state.triage !== null && Date.now() - state.fetchedAt < (hasActiveSubtask ? TRIAGE_POLL_ACTIVE_MS : TRIAGE_POLL_IDLE_MS)) return
      const before = quiet ? triageSignature() : ''
      state.loading = true
      state.error = ''
      if (!quiet) notify()
      try {
        const data = await api('/api/dsh-bao/triage' + (force ? '?force=1' : ''))
        state.triage = data.triage ?? null
        state.subtasks = Array.isArray(data.subtasks) ? data.subtasks : []
        state.subtaskArchive = data.subtaskArchive && typeof data.subtaskArchive === 'object' ? data.subtaskArchive : null
        state.failureRecovery = data.recovery ?? null
        state.backend = data.backend ?? state.backend
        state.stale = data.stale === true
        // fetchedAt 只用于本地轮询去抖；dataAt 是服务端给的「数据时刻」，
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
        if (!quiet) notify()
        else if (triageSignature() !== before) notify()
        else updateFooterClock()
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

    async function loadStorage() {
      if (state.storageLoading) return
      state.storageLoading = true
      notify()
      try {
        state.storage = await api('/api/dsh-bao/storage')
      } catch (error) {
        toast('读取备份列表失败：' + (error instanceof Error ? error.message : String(error)))
      } finally {
        state.storageLoading = false
        notify()
      }
    }

    async function exportStorage() {
      if (state.storageBusy) return
      state.storageBusy = true
      notify()
      try {
        const result = await api('/api/dsh-bao/storage', { method: 'POST', body: { action: 'export' }, timeoutMs: 60000 })
        toast('已导出到：' + result.outFile)
        const wasLoading = state.storageLoading
        if (!wasLoading) await loadStorage()
      } catch (error) {
        toast('导出失败：' + (error instanceof Error ? error.message : String(error)))
      } finally {
        state.storageBusy = false
        notify()
      }
    }

    async function loadTimeline(force, quiet = false) {
      if (state.timelineLoading) return
      if (!force && state.timelineLoadedAt > 0 && Date.now() - state.timelineLoadedAt < TIMELINE_POLL_MS) return
      const before = quiet ? timelineSignature() : ''
      state.timelineLoading = true
      if (!quiet) {
        state.timelineError = ''
        notify()
      }
      try {
        const data = await api('/api/dsh-bao/timeline-reports?limit=' + TIMELINE_FETCH_LIMIT)
        state.timelineError = ''
        state.timelineReports = Array.isArray(data.reports) ? data.reports : []
        state.timelineSessions = Array.isArray(data.sessions) ? data.sessions : []
        if (data.realtime && typeof data.realtime === 'object') state.timelineRealtime = data.realtime
        state.timelineLoadedAt = Date.now()
      } catch (error) {
        state.timelineError = error instanceof Error ? error.message : String(error)
      } finally {
        state.timelineLoading = false
        if (!quiet || timelineSignature() !== before) notify()
      }
    }

    async function setTimelineRealtime(enabled) {
      if (state.timelineRealtimeToggling) return
      state.timelineRealtimeToggling = true
      notify()
      try {
        const result = await api('/api/dsh-bao/timeline-reports', {
          method: 'POST',
          body: { action: 'realtime', enabled: enabled === true },
        })
        if (result?.realtime && typeof result.realtime === 'object') state.timelineRealtime = result.realtime
        toast(enabled === true ? '实时跟进已开启：回合最终答复或异常结束时生成时间线报告' : '实时跟进已关闭：仍可手动生成报告')
        await loadTimeline(true)
      } catch (error) {
        toast('切换实时跟进失败：' + (error instanceof Error ? error.message : String(error)))
      } finally {
        state.timelineRealtimeToggling = false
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

    async function cancelRecovery(sessionId) {
      try {
        await api('/api/dsh-bao/recovery', {
          method: 'POST',
          body: { action: 'cancel', sessionId },
        })
        toast('已取消等待中的自动续跑')
        await loadTriage(true)
      } catch (error) {
        toast('取消自动续跑失败：' + (error instanceof Error ? error.message : String(error)))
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

    async function submitIntake(requestOverride) {
      if (state.busy) return
      const fromPicker = typeof requestOverride === 'string'
      const request = (fromPicker ? requestOverride : state.draft).trim()
      if (request === '') {
        if (fromPicker) state.pickerMessage = '先写一句要交办的事'
        else state.message = '先写一句要交办的事'
        notify()
        return
      }
      state.busy = true
      state.message = ''
      if (fromPicker) state.pickerMessage = ''
      state.created = null
      notify()
      try {
        const data = await api('/api/dsh-bao/intake', {
          method: 'POST',
          // 模型深化会读候选文件并等模型回答（默认上限 45s），面板超时要覆盖这段等待。
          timeoutMs: 120000,
          body: {
            request,
            acceptance: fromPicker ? undefined : (state.acceptance.trim() === '' ? undefined : state.acceptance.trim()),
            project: state.projectId === '' ? undefined : state.projectId,
          },
        })
        state.created = data
        state.brief = data.created === true ? (data.brief ?? null) : null
        if (fromPicker) {
          state.pickerText = ''
          state.pickerPending = ''
          state.pickerMessage = ''
          state.pickedTaskId = ''
          toast('已交办 ' + (data.task?.identifier ?? '新任务'))
        } else {
          state.draft = ''
          state.acceptance = ''
        }
        state.triage = null
        await loadTriage(true)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (fromPicker) state.pickerMessage = '交办失败：' + message
        else state.message = message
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
      scope_unverified: '范围未核实',
      failed: '失败',
      timed_out: '超时',
      paused: '已暂停',
      interrupted: '已中断',
    }
    const SUBTASK_ACTIVE = ['starting', 'running', 'reviewing']
    const SUBTASK_ATTENTION = ['awaiting_review', 'passed', 'accepted', 'changes_requested', 'review_error', 'scope_unverified', 'failed', 'timed_out', 'paused', 'interrupted']
    const SUBTASK_PASSED = ['passed', 'accepted']

    function partitionSubtasks(runs) {
      const ordered = (Array.isArray(runs) ? runs : [])
        .filter((run) => run !== null && typeof run === 'object')
        .slice()
        .sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')))
      return {
        // 主面板只放需要行动或还在跑的记录；已通过/已验收不再堆在这里。
        main: ordered.filter((run) => SUBTASK_ACTIVE.includes(run.status) || (SUBTASK_ATTENTION.includes(run.status) && !SUBTASK_PASSED.includes(run.status))),
        passed: ordered.filter((run) => SUBTASK_PASSED.includes(run.status)),
      }
    }

    function setSubtaskPage(page) {
      const next = page === 'passed' ? 'passed' : 'main'
      if (state.subtaskPage === next) return
      state.subtaskPage = next
      resetPanelScroll = true
      notify()
    }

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
      if (!SUBTASK_ACTIVE.includes(run.status)) {
        row.append(actionButton('删除', () => {
          if (!window.confirm('删除这条子任务记录？只删小宝面板里的运行记录，不取消任务卡，也不删除工作目录里的文件。')) return
          runSubtask({ action: 'delete', runId: run.runId }, '已删除子任务记录').catch(() => {})
        }))
      }
      return row
    }

    function renderSubtaskCard(run, showRecordTime) {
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
      if (showRecordTime === true && run.createdAt) metaParts.push('记录于 ' + formatTimelineTime(run.createdAt))
      row.append(el('div', 'dshb-meta', metaParts.join(' · ')))
      const progress = run.liveProgress
      if (progress !== null && progress !== undefined && typeof progress === 'object') {
        const parts = []
        if (progress.turnsCompleted > 0) parts.push('已完成回合 ' + progress.turnsCompleted)
        if (progress.assistantTurns > 0) parts.push('助手消息 ' + progress.assistantTurns)
        if (progress.toolCalls > 0) parts.push('工具 ' + progress.toolCalls + ' 次' + (progress.toolErrors > 0 ? '（失败 ' + progress.toolErrors + '）' : ''))
        const latest = String(progress.latestText ?? '').replace(/\s+/g, ' ').trim()
        const files = Array.isArray(progress.files) ? progress.files.slice(-3).map((file) => String(file)) : []
        if (parts.length > 0 || latest !== '' || files.length > 0) {
          let text = '实时进度：' + parts.join(' · ')
          if (latest !== '') text += (parts.length > 0 ? ' · ' : '') + truncateText(latest, 180)
          if (files.length > 0) text += ' · 文件：' + files.join('、')
          row.append(el('div', 'dshb-meta', text))
        }
      }
      const noticeTexts = []
      if (run.briefStatus === 'unapproved') noticeTexts.push('任务简报未获用户批准：按卡片原文执行')
      else if (run.briefStatus === 'missing') noticeTexts.push('未找到已批准任务简报：按卡片原文执行')
      else if (run.briefStatus === 'error') noticeTexts.push('任务简报读取失败：按卡片原文执行')
      for (const warning of Array.isArray(run.warnings) ? run.warnings.slice(-3) : []) {
        const text = String(warning ?? '').replace(/\s+/g, ' ').trim()
        if (text !== '' && !noticeTexts.some((item) => item.includes(text) || text.includes(item))) noticeTexts.push(text)
      }
      for (const notice of noticeTexts.slice(-4)) row.append(el('div', 'dshb-meta dshb-warn', truncateText(notice, 240)))
      const scope = run.scope
      if (scope !== null && scope !== undefined && typeof scope === 'object') {
        let scopeText
        if (scope.ok === true) {
          scopeText = '范围护栏：通过（核对 ' + (scope.checked ?? 0) + '/' + (scope.targets ?? 0) + ' 项）'
        } else if (scope.status === 'violation') {
          scopeText = '范围护栏：越界拦截（' + (Array.isArray(scope.violations) ? scope.violations.length : 0) + ' 项，保留在 in_review）'
        } else {
          scopeText = '范围护栏：未核实（scope_unverified，保留在 in_review，不自动放行）'
        }
        row.append(el('div', 'dshb-meta' + (scope.ok === true ? '' : ' dshb-warn'), scopeText))
      }
      const detail = run.error ?? (run.review?.textExcerpt && run.review.textExcerpt.trim() !== '' ? run.review.textExcerpt : '') ?? ''
      if (String(detail).trim() !== '') row.append(el('div', 'dshb-meta', truncateText(String(detail).replace(/\s+/g, ' ').trim(), 240)))
      row.append(subtaskActions(run))
      return row
    }

    function renderSubtaskSection() {
      const all = Array.isArray(state.subtasks) ? state.subtasks : []
      if (all.length === 0) return null
      const { main, passed } = partitionSubtasks(all)
      if (main.length === 0 && passed.length === 0) return null
      const section = el('div', 'dshb-section')
      // 主面板只列进行中和待你处理的记录；暂停、超时、出错的仍在这里。
      const heading = el('div', 'dshb-sectionHeadRow')
      heading.append(sectionHead('待处理的子任务', main.length))
      if (passed.length > 0) {
        const passedBtn = el('button', 'dshb-mini', '已通过 ' + passed.length)
        passedBtn.type = 'button'
        passedBtn.title = '在独立页面查看已通过/已验收的子任务'
        passedBtn.setAttribute('aria-label', '查看已通过的子任务（' + passed.length + '）')
        passedBtn.addEventListener('click', () => setSubtaskPage('passed'))
        heading.append(passedBtn)
      }
      section.append(heading)
      const archiveText = subtaskArchiveText()
      if (archiveText !== '') section.append(el('div', 'dshb-meta', archiveText))
      if (main.length === 0) {
        section.append(el('div', 'dshb-muted', '没有进行中或待处理的子任务。'))
        return section
      }
      for (const run of main.slice(0, 6)) section.append(renderSubtaskCard(run, false))
      if (main.length > 6) section.append(el('div', 'dshb-muted', '还有 ' + (main.length - 6) + ' 条较早的待处理记录。'))
      return section
    }

    function subtaskArchiveText() {
      const archive = state.subtaskArchive
      if (archive === null || archive === undefined || typeof archive !== 'object') return ''
      const count = Number(archive.count) || 0
      if (count <= 0) return ''
      const at = archive.lastArchivedAt ? '（最近 ' + formatTimelineTime(String(archive.lastArchivedAt)) + '）' : ''
      return '已归档 ' + count + ' 条较早的子任务运行记录' + at + '；只保留最近 50 条活跃记录，归档不会自动恢复。'
    }

    function renderPassedSubtaskPage() {
      const { passed } = partitionSubtasks(state.subtasks)
      const section = el('div', 'dshb-section')
      section.append(sectionHead('已通过的子任务', passed.length))
      section.append(el('div', 'dshb-muted', '已通过/已验收的子任务单独放在这里，不再占用主面板；不再需要的记录可删除，只删记录，不改变任务卡或工作目录。'))
      const archiveText = subtaskArchiveText()
      if (archiveText !== '') section.append(el('div', 'dshb-meta', archiveText))
      if (passed.length === 0) {
        section.append(el('div', 'dshb-muted', '当前没有已通过的子任务。'))
        return section
      }
      for (const run of passed) section.append(renderSubtaskCard(run, true))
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

    function buildTimelineSegments(reports, gapMs = TIMELINE_GAP_MS) {
      const threshold = Number.isFinite(Number(gapMs)) && Number(gapMs) >= 0 ? Number(gapMs) : TIMELINE_GAP_MS
      const timed = []
      const untimed = []
      const list = Array.isArray(reports) ? reports : []
      list.forEach((report, index) => {
        if (report === null || typeof report !== 'object') return
        const at = typeof report.generatedAt === 'number' || typeof report.generatedAt === 'string' ? Date.parse(report.generatedAt) : NaN
        const key = report.id !== undefined && report.id !== null && String(report.id) !== ''
          ? 'report:' + String(report.id)
          : 'report:' + String(report.generatedAt ?? '') + ':' + String(report.sessionId ?? '') + ':' + index
        const event = { type: 'event', key, report, at: Number.isFinite(at) ? at : null }
        if (Number.isFinite(at)) timed.push(event)
        else untimed.push(event)
      })
      // 只把「带有效生成时间的报告」作为事件节点；无效时间不参与空档计算，也不伪造时间。
      // 同时间的报告保持后端给出的顺序（sort 在 ES2019+ 是稳定的）。
      timed.sort((a, b) => b.at - a.at)
      const segments = []
      let previous = null
      for (const event of timed) {
        if (previous !== null && previous.at - event.at > threshold) {
          segments.push({
            type: 'gap',
            key: 'gap:' + event.at + ':' + previous.at,
            from: event.at,
            to: previous.at,
            durationMs: previous.at - event.at,
          })
        }
        segments.push(event)
        previous = event
      }
      for (const event of untimed) segments.push(event)
      return segments
    }

    function createTimelineDetails(className, key) {
      const details = el('details', className)
      details.setAttribute('data-dshb-detail-key', key)
      if (openDetailKeys.has(key)) details.open = true
      details.addEventListener('toggle', () => {
        if (details.open === true) openDetailKeys.add(key)
        else openDetailKeys.delete(key)
      })
      return details
    }

    function renderTimelineGap(gap) {
      const details = createTimelineDetails('dshb-timelineGap', gap.key)
      const range = formatTimelineTime(new Date(gap.from).toISOString()) + ' → ' + formatTimelineTime(new Date(gap.to).toISOString())
      details.append(el('summary', undefined, '空档 ' + formatElapsed(gap.durationMs) + ' · ' + range))
      details.append(el('div', 'dshb-timelineGapBody', '这段时间没有生成时间线报告；空档只表示没有报告事件，不代表会话期间没有活动。点上方摘要可收起。'))
      return details
    }

    function renderTimelineReport(report, eventKey) {
      const card = el('div', 'dshb-card dshb-timelineReport')
      const top = el('div', 'dshb-rowTop')
      top.append(el('span', 'dshb-chip', report.source === 'model' ? '模型摘要' : '规则摘要'))
      const trigger = report.trigger === 'realtime' ? '实时' : (report.trigger === 'auto' ? '自动' : (report.trigger === 'tool' ? '会话请求' : '手动'))
      const when = typeof report.generatedAt === 'string' && report.generatedAt !== '' ? formatTimelineTime(report.generatedAt) : '时间未知'
      top.append(el('span', 'dshb-meta', trigger + ' · ' + when))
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
        const details = createTimelineDetails('dshb-timelineDetails', eventKey + ':full')
        details.append(el('summary', undefined, '展开完整报告'))
        details.append(el('pre', 'dshb-timelineText', report.text))
        card.append(details)
      }
      return card
    }

    function renderTimelineSegment(segment) {
      if (segment.type === 'gap') return renderTimelineGap(segment)
      return renderTimelineReport(segment.report, segment.key)
    }

    const RECOVERY_STATUS_TEXT = {
      idle: '空闲',
      scheduled: '等待续跑',
      sent: '已注入',
      running: '续跑中',
      recovered: '已恢复',
      exhausted: '已耗尽 · 需人工处理',
      paused: '已暂停',
      cancelled: '已取消',
      unrecoverable: '不自动续跑',
      failed: '续跑失败',
    }

    function formatRecoveryTime(stamp) {
      const value = Number(stamp)
      if (!Number.isFinite(value) || value <= 0) return ''
      return new Date(value).toLocaleTimeString('zh-CN', { hour12: false })
    }

    function renderRecoverySection() {
      const recovery = state.failureRecovery
      if (recovery === null || recovery === undefined || typeof recovery !== 'object') return null
      const sessions = Array.isArray(recovery.sessions) ? recovery.sessions : []
      if (recovery.enabled === false && sessions.length === 0) return null
      const section = el('div', 'dshb-section')
      section.append(sectionHead('失败自动续跑', sessions.length))
      if (recovery.enabled === false) {
        section.append(el('div', 'dshb-muted', '已关闭（config.failureRecoveryEnabled=false）：回合失败时不会自动续跑。'))
      } else {
        section.append(el('div', 'dshb-muted', '回合遇到临时模型/流错误时，小宝最多自动续跑 ' + String(recovery.maxAttempts ?? 3) + ' 次（' + Math.round(Number(recovery.baseDelayMs ?? 15000) / 1000) + ' 秒起指数退避，最长 ' + Math.round(Number(recovery.maxDelayMs ?? 120000) / 1000) + ' 秒）。只处理临时错误；你亲自发消息会立即接管并取消等待中的续跑。'))
      }
      if (sessions.length === 0) {
        section.append(el('div', 'dshb-muted', recovery.enabled === false ? '没有历史续跑记录。' : '最近没有需要续跑的失败回合。'))
        return section
      }
      for (const session of sessions.slice(0, 8)) {
        const card = el('div', 'dshb-card')
        const top = el('div', 'dshb-rowTop')
        const status = String(session.status ?? 'idle')
        top.append(el('span', 'dshb-chip', RECOVERY_STATUS_TEXT[status] ?? status))
        top.append(el('div', 'dshb-cardTitle', truncateText(String(session.title || session.sessionId || '会话'), 60)))
        card.append(top)
        const metaParts = ['第 ' + String(session.attempts ?? 0) + ' / ' + String(session.maxAttempts ?? recovery.maxAttempts ?? 3) + ' 次']
        if (session.lastFailure?.code) metaParts.push('错误 ' + String(session.lastFailure.code))
        if (session.lastFailure?.at) metaParts.push('失败于 ' + formatRecoveryTime(session.lastFailure.at))
        if (status === 'scheduled' && session.nextRetryAt) metaParts.push('计划 ' + formatRecoveryTime(session.nextRetryAt) + ' 续跑')
        card.append(el('div', 'dshb-meta', metaParts.join(' · ')))
        if (session.lastFailure?.message) card.append(el('div', 'dshb-meta', '失败原因：' + truncateText(String(session.lastFailure.message), 220)))
        if (session.lastError) card.append(el('div', 'dshb-meta', truncateText(String(session.lastError), 220)))
        if (status === 'scheduled') {
          const row = el('div', 'dshb-actions')
          const btn = el('button', 'dshb-mini', '取消续跑')
          btn.type = 'button'
          btn.addEventListener('click', (event) => {
            event.stopPropagation()
            cancelRecovery(String(session.sessionId ?? '')).catch(() => {})
          })
          row.append(btn)
          card.append(row)
        }
        section.append(card)
      }
      return section
    }

    function renderTimelineSection() {
      const reports = Array.isArray(state.timelineReports) ? state.timelineReports : []
      const sessions = Array.isArray(state.timelineSessions) ? state.timelineSessions : []
      const section = el('div', 'dshb-section')
      section.append(sectionHead('会话时间线', reports.length))
      section.append(el('div', 'dshb-muted', '把会话进展压成可追溯的小结：最新进展、工具活动/报错与下一步。实时跟进在回合最终答复或异常结束时生成，中间工具活动并入该回合小结，不再定时巡检。'))
      section.append(el('div', 'dshb-muted', '每份报告按生成时间视作一个节点，相邻报告间隔超过 2 小时折叠为空档；空档只表示没有生成报告，不代表没有会话活动。显示最近 ' + TIMELINE_FETCH_LIMIT + ' 份报告。'))

      // 实时跟进开关：默认开（规则摘要，零模型开销、零等待）；关闭后只保留手动总结。
      const realtimeOn = state.timelineRealtime?.enabled === true
      let realtimeText = '正在读取实时跟进状态…'
      if (state.timelineRealtime !== null) {
        if (!realtimeOn) realtimeText = '已关闭：不会自动生成，仍可手动总结'
        else if (state.timelineRealtime.busy) realtimeText = '实时跟进中 · 正在生成最新小结…'
        else if (Number(state.timelineRealtime.pending) > 0) realtimeText = '实时跟进中 · 有新进展，马上生成…'
        else realtimeText = '实时跟进中 · 回合最终答复或异常结束时生成（已取消定时巡检）'
      }
      const realtimeRow = el('div', 'dshb-realtimeRow')
      const realtimeBtn = el('button', 'dshb-toggle' + (realtimeOn ? ' dshb-toggleOn' : ''), state.timelineRealtimeToggling ? '切换中…' : (realtimeOn ? '● 实时跟进：开' : '○ 实时跟进：关'))
      realtimeBtn.type = 'button'
      realtimeBtn.setAttribute('aria-pressed', realtimeOn ? 'true' : 'false')
      realtimeBtn.disabled = state.timelineRealtimeToggling || state.timelineRealtime === null
      realtimeBtn.title = '回合最终答复或异常结束时自动生成时间线报告（事件驱动，无定时巡检）'
      realtimeBtn.addEventListener('click', () => {
        setTimelineRealtime(!realtimeOn).catch(() => {})
      })
      realtimeRow.append(realtimeBtn, el('span', 'dshb-meta', realtimeText))
      section.append(realtimeRow)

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
        section.append(el('div', 'dshb-muted', state.timelineLoading ? '正在读取时间线…' : (realtimeOn ? '实时跟进中：回合最终答复或异常结束时会生成第一份报告，也可点「总结最近活跃会话」。' : '还没有时间线报告。点上方开关开启实时跟进，或点「总结最近活跃会话」。')))
        return section
      }

      const segments = buildTimelineSegments(reports, TIMELINE_GAP_MS)
      const primary = []
      const older = []
      let eventCount = 0
      for (const segment of segments) {
        if (eventCount >= 3 && (segment.type === 'event' || segment.type === 'gap')) older.push(segment)
        else primary.push(segment)
        if (segment.type === 'event') eventCount += 1
      }
      const track = el('div', 'dshb-timelineTrack')
      for (const segment of primary) track.append(renderTimelineSegment(segment))
      const olderCount = older.filter((segment) => segment.type === 'event').length
      if (olderCount > 0) {
        const details = createTimelineDetails('dshb-timelineOlder', 'timeline-older')
        const hasGap = older.some((segment) => segment.type === 'gap')
        details.append(el('summary', undefined, '展开更早的 ' + olderCount + ' 份报告' + (hasGap ? '（含空档）' : '')))
        const list = el('div', 'dshb-timelineOlderList')
        for (const segment of older) list.append(renderTimelineSegment(segment))
        details.append(list)
        track.append(details)
      }
      section.append(track)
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
      if (item.kind === 'waiting') {
        row.append(actionButton('静音24h', () => {
          runAction(item, { action: 'snooze', hours: 24 }, '已静音 ' + item.identifier + ' 24 小时').catch(() => {})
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

    const TASK_STATUS_LABEL = {
      backlog: '积压',
      todo: '待开工',
      in_progress: '推进中',
      in_review: '待验收',
      blocked: '卡住',
      done: '已完成',
      canceled: '已取消',
    }

    function taskPickerCandidates(triage = state.triage) {
      if (triage === null || typeof triage !== 'object') return []
      const seen = new Set()
      const candidates = []
      const groups = [triage.focus, triage.attention, triage.todos]
      for (const group of groups) {
        if (!Array.isArray(group)) continue
        for (const item of group) {
          if (item === null || typeof item !== 'object') continue
          const taskId = String(item.taskId ?? '').trim()
          if (taskId === '' || seen.has(taskId)) continue
          if (item.status === 'done' || item.status === 'canceled') continue
          seen.add(taskId)
          candidates.push(item)
        }
      }
      return candidates
    }

    function normalizePickerText(value) {
      return String(value ?? '').trim().toLowerCase().replace(/\s+/g, ' ')
    }

    // 只匹配面板当前可选的开放任务：卡号/taskId 精确优先，其次标题精确，最后包含匹配。
    function matchPickerTasks(text, triage = state.triage) {
      const query = normalizePickerText(text)
      if (query === '') return []
      const candidates = taskPickerCandidates(triage)
      const identifierExact = candidates.filter((item) => (
        normalizePickerText(item.identifier) === query || normalizePickerText(item.taskId) === query
      ))
      if (identifierExact.length > 0) return identifierExact
      const titleExact = candidates.filter((item) => normalizePickerText(item.title) === query)
      if (titleExact.length > 0) return titleExact
      return candidates.filter((item) => (
        normalizePickerText(item.identifier).includes(query) || normalizePickerText(item.title).includes(query)
      ))
    }

    function selectPickerTask(item) {
      state.pickedTaskId = item.taskId
      state.pickerText = item.identifier ?? item.taskId
      state.pickerPending = ''
      state.pickerMessage = ''
      notify()
    }

    function clearPickerSelection() {
      state.pickedTaskId = ''
      state.pickerText = ''
      state.pickerPending = ''
      state.pickerMessage = ''
      notify()
    }

    function submitPickerText(text) {
      if (state.busy) return
      const query = String(text ?? '').trim()
      if (query === '') {
        state.pickerPending = ''
        state.pickerMessage = '先点一张候选，或写下卡号、标题或新任务。'
        notify()
        return
      }
      const matches = matchPickerTasks(query)
      if (matches.length === 1) {
        selectPickerTask(matches[0])
        return
      }
      state.pickedTaskId = ''
      if (matches.length > 1) {
        state.pickerPending = ''
        const names = matches.slice(0, 3).map((item) => (
          (item.identifier ?? item.taskId) + '「' + truncateText(String(item.title ?? ''), 28) + '」'
        )).join('、')
        state.pickerMessage = '找到 ' + matches.length + ' 张匹配的任务，请直接点候选：' + names + (matches.length > 3 ? ' 等' : '')
        notify()
        return
      }
      state.pickerPending = query
      state.pickerMessage = ''
      notify()
    }

    function renderPickerOption(item) {
      const selected = state.pickedTaskId !== '' && state.pickedTaskId === item.taskId
      const button = el('button', 'dshb-option' + (selected ? ' dshb-optionSelected' : ''))
      button.type = 'button'
      button.setAttribute('aria-pressed', selected ? 'true' : 'false')
      if (item.reason) button.title = String(item.reason)
      const top = el('span', 'dshb-optionTop')
      top.append(el('span', 'dshb-chip', selected ? '已选 · ' + (item.identifier ?? item.taskId) : (item.identifier ?? item.taskId)))
      if (item.projectName) top.append(el('span', 'dshb-optionMeta', String(item.projectName)))
      if (item.status) top.append(el('span', 'dshb-optionMeta', TASK_STATUS_LABEL[item.status] ?? String(item.status)))
      button.append(top)
      button.append(el('span', 'dshb-optionTitle', item.title ?? '（无标题）'))
      if (item.reason) button.append(el('span', 'dshb-optionReason', String(item.reason)))
      button.addEventListener('click', () => selectPickerTask(item))
      return button
    }

    // 需要「选哪张」时直接用列表点选，而不是让人背卡号；同时保留手写卡号/标题和交办新任务。
    function renderTaskPicker() {
      const candidates = taskPickerCandidates()
      const details = createTimelineDetails('dshb-section dshb-picker', 'task-picker')
      details.append(el('summary', undefined, '选任务 · 点选候选 / 手写卡号、标题或新任务'))
      const body = el('div', 'dshb-pickerBody')
      body.append(el('div', 'dshb-muted', candidates.length === 0
        ? '目前没有可选的未完成任务。可以在下面写下新任务交办。'
        : '共 ' + candidates.length + ' 张待选。先点一张，再选动作（开始、派小宝干、完成等）；不用记卡号。'))
      if (candidates.length > 0) {
        const list = el('div', 'dshb-pickerList')
        for (const item of candidates.slice(0, 6)) list.append(renderPickerOption(item))
        if (candidates.length > 6) {
          const more = el('details', 'dshb-pickerMore')
          more.append(el('summary', undefined, '展开其余 ' + (candidates.length - 6) + ' 张'))
          const rest = el('div', 'dshb-pickerList dshb-pickerMoreList')
          for (const item of candidates.slice(6)) rest.append(renderPickerOption(item))
          more.append(rest)
          list.append(more)
        }
        body.append(list)
      }
      const picked = candidates.find((item) => item.taskId === state.pickedTaskId)
      if (picked !== undefined) {
        const card = el('div', 'dshb-pickerPicked')
        const top = el('div', 'dshb-rowTop')
        top.append(el('span', 'dshb-chip', '已选'))
        top.append(el('span', 'dshb-chip', picked.identifier ?? picked.taskId))
        if (picked.projectName) top.append(el('span', 'dshb-chip', String(picked.projectName)))
        card.append(top)
        card.append(el('div', 'dshb-cardTitle', picked.title ?? '（无标题）'))
        const meta = [picked.status ? (TASK_STATUS_LABEL[picked.status] ?? String(picked.status)) : '', picked.ageText ?? '']
          .filter((part) => part !== '')
          .join(' · ')
        if (meta !== '') card.append(el('div', 'dshb-meta', meta))
        if (picked.reason) card.append(el('div', 'dshb-reason', String(picked.reason)))
        card.append(taskActions(picked))
        const foot = el('div', 'dshb-actions')
        foot.append(actionButton('取消选择', clearPickerSelection))
        card.append(foot)
        body.append(card)
      }
      const row = el('div', 'dshb-pickerRow')
      const input = el('input', 'dshb-input')
      input.setAttribute('data-dshb-field', 'pickerText')
      input.setAttribute('aria-label', '手写卡号、标题或新任务')
      input.placeholder = '也可以手写卡号 / 标题，或写一件新任务…'
      input.value = state.pickerText
      input.disabled = state.busy
      input.addEventListener('input', () => {
        state.pickerText = input.value
        state.pickerPending = ''
        state.pickerMessage = ''
      })
      input.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter') return
        event.preventDefault()
        submitPickerText(state.pickerText)
      })
      const submit = el('button', 'dshb-btn', '选定 / 交办')
      submit.disabled = state.busy
      submit.addEventListener('click', () => submitPickerText(state.pickerText))
      row.append(input, submit)
      body.append(row)
      if (state.pickerMessage !== '') {
        body.append(el('div', 'dshb-muted dshb-pickerMessage', state.pickerMessage))
      }
      if (state.pickerPending !== '') {
        const pending = el('div', 'dshb-pickerPending')
        pending.append(el('div', 'dshb-muted', '没有找到匹配的已有任务。要把「' + truncateText(state.pickerPending, 80) + '」作为新任务交办吗？会保留原话并自动深化。'))
        const create = el('button', 'dshb-btn dshb-btnPrimary', state.busy ? '交办中…' : '作为新任务交办')
        create.disabled = state.busy
        create.addEventListener('click', () => {
          submitIntake(state.pickerPending).catch(() => {})
        })
        pending.append(create)
        body.append(pending)
      }
      details.append(body)
      return details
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
      const metaText = [item.identifier, item.priority !== undefined && item.priority !== 'none' ? item.priority : '', item.aged === true ? '陈旧等待' : '', item.ageText ?? '']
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
      select.setAttribute('data-dshb-field', 'projectId')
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
      textarea.setAttribute('data-dshb-field', 'draft')
      textarea.placeholder = '一句话交办，例：把报价页的筛选条件记住，验收：刷新后仍保留'
      textarea.value = state.draft
      textarea.addEventListener('input', () => {
        state.draft = textarea.value
      })

      const acceptance = el('input', 'dshb-input')
      acceptance.setAttribute('data-dshb-field', 'acceptance')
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

    function syncOpenDetails(container) {
      if (typeof container.querySelectorAll !== 'function') return
      const nodes = Array.from(container.querySelectorAll('details[data-dshb-detail-key]'))
      for (const node of nodes) {
        const key = typeof node.getAttribute === 'function' ? node.getAttribute('data-dshb-detail-key') : null
        if (typeof key !== 'string' || key === '') continue
        if (node.open === true) openDetailKeys.add(key)
        else openDetailKeys.delete(key)
      }
    }

    function capturePanelFocus(container) {
      const active = typeof document.activeElement === 'object' ? document.activeElement : null
      if (active === null || active === undefined) return null
      if (typeof container.contains !== 'function' || !container.contains(active)) return null
      const field = typeof active.getAttribute === 'function' ? active.getAttribute('data-dshb-field') : null
      if (typeof field !== 'string' || field === '') return null
      return {
        field,
        start: typeof active.selectionStart === 'number' ? active.selectionStart : null,
        end: typeof active.selectionEnd === 'number' ? active.selectionEnd : null,
        direction: typeof active.selectionDirection === 'string' ? active.selectionDirection : null,
      }
    }

    function restorePanelFocus(container, focus) {
      if (focus === null || typeof container.querySelectorAll !== 'function') return
      const controls = Array.from(container.querySelectorAll('[data-dshb-field]'))
      const control = controls.find((node) => typeof node.getAttribute === 'function' && node.getAttribute('data-dshb-field') === focus.field)
      if (control === undefined) return
      if (typeof control.focus === 'function') {
        try { control.focus({ preventScroll: true }) } catch { try { control.focus() } catch { /* 忽略宿主不支持 focus */ } }
      }
      if (typeof control.setSelectionRange === 'function' && focus.start !== null && focus.end !== null) {
        try { control.setSelectionRange(focus.start, focus.end, focus.direction ?? undefined) } catch { /* 忽略不支持的输入类型 */ }
      }
    }

    function renderPanel(container) {
      const previousBody = typeof container.querySelector === 'function' ? container.querySelector('.dshb-body') : null
      const scroll = previousBody === null || previousBody === undefined
        ? null
        : { top: Number(previousBody.scrollTop) || 0, left: Number(previousBody.scrollLeft) || 0 }
      const focus = capturePanelFocus(container)
      syncOpenDetails(container)
      const shouldReset = resetPanelScroll
      resetPanelScroll = false
      try {
        renderPanelInner(container)
      } catch (error) {
        container.replaceChildren()
        container.style.display = 'flex'
        const box = el('div', 'dshb-error', '面板渲染失败：' + (error instanceof Error ? error.message + '\n' + error.stack : String(error)))
        box.style.padding = '16px'
        container.append(box)
        return
      }
      const body = typeof container.querySelector === 'function' ? container.querySelector('.dshb-body') : null
      if (body !== null && body !== undefined) {
        if (shouldReset) {
          body.scrollTop = 0
          body.scrollLeft = 0
        } else if (scroll !== null) {
          body.scrollTop = scroll.top
          body.scrollLeft = scroll.left
        }
      }
      restorePanelFocus(container, focus)
    }

    function renderPanelInner(container) {
      container.replaceChildren()
      container.style.display = state.open ? 'flex' : 'none'
      if (!state.open) return

      const passedPage = state.subtaskPage === 'passed'
      const head = el('div', 'dshb-head')
      const title = el('div', 'dshb-title', passedPage ? '已通过的子任务' : '小宝')
      const sub = el('div', 'dshb-sub', passedPage ? '已通过 / 已验收归档' : (state.triage?.summary ?? '项目注意力助理'))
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
      if (passedPage) {
        const back = el('button', 'dshb-btn dshb-btnPrimary', '← 返回小宝')
        back.addEventListener('click', () => setSubtaskPage('main'))
        actions.append(back, refresh, close)
      } else {
        actions.append(reportBtn, refresh, checkBtn, digestBtn, boardBtn, close)
      }
      head.append(actions)
      container.append(head)

      const body = el('div', 'dshb-body')

      if (passedPage) {
        if (state.error !== '' && !state.stale) body.append(el('div', 'dshb-error', '看板读取失败：' + state.error))
        if (state.loading && state.triage === null) body.append(el('div', 'dshb-muted', '正在读数据源…'))
        body.append(renderPassedSubtaskPage())
        container.append(body)
        container.append(renderPanelFoot())
        if (state.toast !== '') container.append(el('div', 'dshb-toast', state.toast))
        return
      }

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
      body.append(renderTaskPicker())
      intakeSection.append(renderIntakeForm())
      body.append(intakeSection)

      const triage = state.triage
      const subtaskSection = renderSubtaskSection()
      if (subtaskSection !== null) body.append(subtaskSection)
      const recoverySection = renderRecoverySection()
      if (recoverySection !== null) body.append(recoverySection)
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

        const snoozedItems = Array.isArray(triage.snoozed) ? triage.snoozed : []
        if (snoozedItems.length > 0) {
          const snoozedPanel = el('div', 'dshb-section')
          snoozedPanel.append(sectionHead('已静音', snoozedItems.length))
          for (const item of snoozedItems) {
            const card = el('div', 'dshb-card')
            const top = el('div', 'dshb-rowTop')
            top.append(el('span', 'dshb-chip', item.projectName ?? ''))
            top.append(el('span', 'dshb-reason', '到期自动恢复提醒'))
            card.append(top)
            card.append(el('div', 'dshb-cardTitle', item.title ?? '（无标题）'))
            const until = new Date(item.until).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })
            const metaText = [item.identifier, '静音至 ' + until, item.note !== '' && item.note !== undefined ? item.note : '']
              .filter((part) => part !== '')
              .join(' · ')
            card.append(el('div', 'dshb-meta', metaText))
            const actions = el('div', 'dshb-actions')
            actions.append(actionButton('恢复提醒', () => {
              runAction(item, { action: 'unsnooze' }, '已恢复提醒 ' + item.identifier).catch(() => {})
            }))
            card.append(actions)
            snoozedPanel.append(card)
          }
          body.append(snoozedPanel)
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

      {
        const storagePanel = el('div', 'dshb-section')
        const degradedCount = (state.storage?.components ?? []).filter((component) => component.degraded !== null).length
        storagePanel.append(sectionHead('数据与备份', state.storage === null ? '' : (degradedCount > 0 ? '有告警' : '正常')))
        if (state.storage === null) {
          storagePanel.append(el('div', 'dshb-muted', '关键数据自动轮转备份；导出包含任务、知识库、审批账本等，不包含密钥、企微日志与可重建缓存。'))
          const viewBtn = el('button', 'dshb-mini', state.storageLoading ? '读取中…' : '查看备份')
          viewBtn.disabled = state.storageLoading
          viewBtn.addEventListener('click', () => { loadStorage().catch(() => {}) })
          storagePanel.append(viewBtn)
        } else {
          if (degradedCount > 0) {
            storagePanel.append(el('div', 'dshb-warn', '有 ' + degradedCount + ' 项数据处于降级保护（禁止写入）：请停用 DSH 后运行 node scripts/bao-backup.mjs list 查看，按提示恢复备份。'))
          }
          for (const component of state.storage.components ?? []) {
            const row = el('div', 'dshb-check')
            const broken = component.degraded !== null || component.validJson === false
            row.append(el('span', broken ? 'dshb-warn' : 'dshb-ok', broken ? '⚠' : '✓'))
            const main = component.main === null
              ? '无主文件'
              : Math.max(1, Math.round(component.main.bytes / 1024)) + ' KB · 修改于 ' + new Date(component.main.mtime).toLocaleString('zh-CN', { hour12: false })
            row.append(el('span', undefined, component.label + '：' + main + ' · 备份 ' + (component.backups?.length ?? 0) + ' 份'))
            storagePanel.append(row)
          }
          if ((state.storage.components ?? []).some((component) => component.locked)) {
            storagePanel.append(el('div', 'dshb-warn', '有数据项当前存在写锁；导入/恢复前请等待写入结束或停用 DSH。'))
          }
          const actions = el('div', 'dshb-muted')
          const exportBtn = el('button', 'dshb-mini', state.storageBusy ? '导出中…' : '导出数据')
          exportBtn.disabled = state.storageBusy
          exportBtn.addEventListener('click', () => { exportStorage().catch(() => {}) })
          actions.append(exportBtn)
          storagePanel.append(actions)
          storagePanel.append(el('div', 'dshb-muted', '导入 / 恢复备份 / 清理历史：先停用 DSH，在插件目录运行 node scripts/bao-backup.mjs help；完成后重启 DSH。'))
        }
        body.append(storagePanel)
      }

      body.append(el('div', 'dshb-muted', '只看结论、不动手：点「小宝模式汇报」直接开一个「小宝」会话；手动新建时把 Agent 选成「小宝」也一样'))

      container.append(body)

      container.append(renderPanelFoot())

      if (state.toast !== '') container.append(el('div', 'dshb-toast', state.toast))
    }

    function renderPanelFoot() {
      const foot = el('div', 'dshb-foot')
      const stamp = state.fetchedAt === 0 ? '尚未同步' : new Date(state.fetchedAt).toLocaleTimeString('zh-CN', { hour12: false })
      foot.append(el('span', undefined, '数据：' + (state.backend === 'local' ? '本地清单' : (state.stale ? '任务看板（旧快照）' : '任务看板'))))
      foot.append(el('span', undefined, '·'))
      const time = el('span', undefined, '更新于 ' + stamp)
      time.setAttribute('data-dshb-foot-time', '')
      foot.append(time)
      return foot
    }

    // ------------------------------------------------------------ open/close
    function setOpen(open) {
      if (state.open === open) return
      state.open = open
      if (!open) state.subtaskPage = 'main'
      if (open) {
        resetPanelScroll = true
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
        resetPanelScroll = true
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
        if (event.key !== 'Escape' || !state.open) return
        if (state.subtaskPage === 'passed') setSubtaskPage('main')
        else setOpen(false)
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
      const timer = setInterval(() => {
        if (document.visibilityState === 'hidden') return
        loadTriage(false, true).catch(() => {})
        if (state.open) loadTimeline(false, true).catch(() => {})
      }, POLL_TICK_MS)
      const onVisible = () => {
        if (document.visibilityState === 'visible') {
          loadTriage(false, true).catch(() => {})
          if (state.open) loadTimeline(false, true).catch(() => {})
        }
      }
      document.addEventListener('visibilitychange', onVisible)
      loadTriage(false, true).catch(() => {})
      ctx.effect(() => () => {
        clearInterval(timer)
        document.removeEventListener('visibilitychange', onVisible)
        for (const dispose of disposers.splice(0)) dispose()
      }, 'dsh-bao: ui mounts')
    }

    exports.apply = apply
    exports.inject = ['sessions']
    exports.__test = {
      state,
      buildTimelineSegments,
      formatElapsed,
      renderTimelineGap,
      renderTimelineSection,
      partitionSubtasks,
      renderSubtaskSection,
      renderPassedSubtaskPage,
      renderPanelInner,
      setSubtaskPage,
      taskPickerCandidates,
      matchPickerTasks,
      submitPickerText,
      selectPickerTask,
      clearPickerSelection,
      renderTaskPicker,
    }
    return module.exports
  },
})
