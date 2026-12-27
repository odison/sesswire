(() => {
  'use strict'

  const POLL_MS = 3000
  const REQUEST_TIMEOUT_MS = 8000
  const limits = { sessionLimit: 100, messageLimit: 50 }
  const deliveryLabels = { pending: '等待投递', accepted: '原生入口已受理', failed: '投递失败', unknown: '结果未知' }
  const resolutionLabels = new Map([
    ['nickname', '本机昵称'], ['public-name', '名片公开名称'], ['name', '角色或组'], ['shortcode', '短码'], ['reply', '显式回复']
  ])
  const byId = id => document.getElementById(id)
  const ui = Object.fromEntries([
    'auth-panel', 'auth-form', 'console-token', 'connection-indicator', 'connection-state', 'last-refresh', 'connection-controls',
    'connection-error', 'observation', 'node-id', 'session-count', 'joined-count', 'online-count', 'message-count', 'refresh-button', 'logout-button', 'delivery-counts',
    'session-window', 'message-window', 'sessions-truncated', 'messages-truncated', 'session-list', 'remote-session-list', 'remote-session-count',
    'local-sessions-tab', 'remote-sessions-tab', 'local-sessions-panel', 'remote-sessions-panel', 'message-list', 'message-search',
    'message-session-filter', 'message-state-filter', 'message-filter-count', 'load-older-messages',
    'message-detail', 'close-detail', 'detail-status', 'detail-content',
  ].map(id => [id, byId(id)]))

  let token = ''
  let autoAuth = true
  let selectedMessageId = null
  let detailSignature = null
  let messageRenderSignature = null
  let lastSuccessAt = null
  let snapshot = null
  let messages = []
  let loadedPageCount = 0
  let hasMoreOlder = false
  let timer = null
  let inFlight = false
  let refreshQueued = false
  let olderQueued = false
  let authEpoch = 0
  let activeRequest = null
  let olderError = ''

  function element(tag, text, className) {
    const node = document.createElement(tag)
    if (text !== undefined && text !== null) node.textContent = String(text)
    if (className) node.className = className
    return node
  }

  function formatTime(value) {
    if (!value) return '—'
    const date = new Date(value)
    return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString(undefined, { hour12: false })
  }

  function statusBadge(state, labels = deliveryLabels) {
    const badge = element('span', labels[state] || String(state || '—'), 'badge')
    badge.dataset.state = state || ''
    return badge
  }

  function setConnection(state, label) {
    ui['connection-indicator'].dataset.state = state
    ui['connection-state'].textContent = label
    ui['last-refresh'].textContent = lastSuccessAt ? `最后刷新 ${formatTime(lastSuccessAt)}` : '尚未刷新'
  }

  function setNotice(node, visible, text) {
    node.hidden = !visible
    node.textContent = visible ? text : ''
  }

  function emptyState(text) {
    return element('p', text, 'empty')
  }

  function sessionLabel(session) {
    return [session.shortcode, session.nickname, session.displayName || session.product].filter(Boolean).join(' · ')
  }

  function sessionDescription(session, shortcode) {
    const known = snapshot && snapshot.sessions.find(item => item.address === session)
    return known ? sessionLabel(known) : (shortcode ? `${shortcode} · ${session}` : session || '—')
  }

  function renderSessions(sessions) {
    const fragment = document.createDocumentFragment()
    const selected = ui['message-session-filter'].value
    const options = [new Option('全部会话', '')]
    for (const session of sessions) {
      options.push(new Option(sessionLabel(session), session.address))
      const card = element('article', null, 'session-card')
      const heading = element('div', null, 'session-heading')
      const title = element('h3', null, 'session-name')
      title.append(element('code', session.shortcode, 'shortcode'), ' ', session.nickname || session.displayName || session.product || '未命名会话')
      heading.append(title, statusBadge(session.online ? 'online' : 'offline', { online: '在线', offline: '离线' }))
      const meta = element('div', null, 'session-meta')
      if (session.nickname && session.displayName && session.displayName !== session.nickname) {
        meta.append(element('span', session.displayName))
      }
      meta.append(element('span', session.product), statusBadge(session.joined ? 'joined' : 'unjoined', { joined: '已加入', unjoined: '未加入' }))
      const choose = element('button', '筛选此会话', 'link-button session-filter-link')
      choose.type = 'button'
      choose.addEventListener('click', () => {
        ui['message-session-filter'].value = session.address
        renderMessages(messages)
      })
      card.append(heading, meta, element('p', session.projectPath || '未提供项目', 'session-project'), element('code', session.address, 'session-address'), choose,
        element('p', `最近心跳 ${formatTime(session.lastSeenAt)}`, 'muted'))
      fragment.append(card)
    }
    ui['session-list'].replaceChildren(sessions.length ? fragment : emptyState('尚无会话'))
    const currentOptions = [...ui['message-session-filter'].options].map(option => `${option.value}|${option.textContent}`)
    const nextOptions = options.map(option => `${option.value}|${option.textContent}`)
    if (JSON.stringify(currentOptions) !== JSON.stringify(nextOptions)) {
      ui['message-session-filter'].replaceChildren(...options)
      // Renaming a participant changes labels without changing the message itself.
      messageRenderSignature = null
      detailSignature = null
    }
    if (sessions.some(session => session.address === selected)) ui['message-session-filter'].value = selected
  }

  function renderRemoteSessions(sessions) {
    const fragment = document.createDocumentFragment()
    const labels = { unreachable: '暂不可达', online: '在线', offline: '离线' }
    for (const session of sessions) {
      const card = element('article', null, 'session-card remote-session-card')
      const heading = element('div', null, 'session-heading')
      const title = element('h3', session.name || session.product, 'session-name')
      const state = !session.reachable ? 'unreachable' : session.online ? 'online' : 'offline'
      heading.append(title, statusBadge(state, labels))
      const meta = element('div', null, 'session-meta')
      meta.append(element('span', `邻居 ${session.node}`))
      if (session.name) meta.append(element('span', session.product))
      card.append(heading, element('code', session.qualifiedTarget, 'remote-session-target'), meta)
      if (session.nameConflict || session.codeConflict) {
        card.append(element('p', `${session.nameConflict ? '公开名称' : '短码'}重复，请使用上方完整地址。`, 'notice'))
      }
      fragment.append(card)
    }
    ui['remote-session-list'].replaceChildren(sessions.length ? fragment : emptyState('邻居尚未共享会话'))
    ui['remote-session-count'].textContent = String(sessions.length)
  }

  function selectSessionTab(remote) {
    const selected = remote ? ui['remote-sessions-tab'] : ui['local-sessions-tab']
    const other = remote ? ui['local-sessions-tab'] : ui['remote-sessions-tab']
    selected.setAttribute('aria-selected', 'true')
    selected.tabIndex = 0
    other.setAttribute('aria-selected', 'false')
    other.tabIndex = -1
    ui['remote-sessions-panel'].hidden = !remote
    ui['local-sessions-panel'].hidden = remote
    ui['session-window'].hidden = remote
    return selected
  }

  function selectMessage(id, moveFocus = false) {
    selectedMessageId = id
    detailSignature = null
    ui['message-detail'].hidden = false
    ui['detail-status'].textContent = '正在读取消息详情…'
    ui['detail-content'].replaceChildren()
    renderMessages(messages)
    if (moveFocus) {
      ui['message-detail'].focus({ preventScroll: true })
      ui['message-detail'].scrollIntoView({ block: 'nearest' })
    }
    requestRefresh()
  }

  function messageLink(id, label, focusKey) {
    const button = element('button', label, 'link-button')
    button.type = 'button'
    if (focusKey) button.dataset.focusKey = focusKey
    button.addEventListener('click', () => selectMessage(id, true))
    return button
  }

  function renderMessages(values) {
    const activeElement = document.activeElement
    const focusKey = ui['message-list'].contains(activeElement) ? activeElement.dataset.focusKey : null
    const query = ui['message-search'].value.normalize('NFKC').toLocaleLowerCase()
    const state = ui['message-state-filter'].value
    const participant = ui['message-session-filter'].value
    const visible = values.filter(message => {
      const deliveries = message.deliveries || []
      if (participant && message.senderAddress !== participant && !deliveries.some(delivery => delivery.recipientAddress === participant)) return false
      if (state && !deliveries.some(delivery => delivery.state === state)) return false
      if (!query) return true
      const recipients = deliveries.map(delivery => sessionDescription(delivery.recipientAddress, delivery.recipientShortcode))
      const searchable = [message.id, message.senderAddress, sessionDescription(message.senderAddress, message.senderShortcode), message.target,
        message.body, message.replyTo, ...recipients].filter(Boolean).join(' ').normalize('NFKC').toLocaleLowerCase()
      return searchable.includes(query)
    })
    const signature = JSON.stringify([selectedMessageId, query, state, snapshot?.counts.messages, participant, visible])
    if (signature === messageRenderSignature) {
      ui['load-older-messages'].hidden = !hasMoreOlder
      ui['load-older-messages'].disabled = inFlight
      ui['load-older-messages'].textContent = inFlight && olderQueued ? '等待当前刷新…' : (olderError || '加载更早消息')
      setNotice(ui['messages-truncated'], Boolean(olderError), olderError)
      return
    }
    messageRenderSignature = signature
    const fragment = document.createDocumentFragment()
    for (const message of visible) {
      const card = element('article', null, 'message-card')
      card.dataset.selected = String(message.id === selectedMessageId)
      const heading = element('div', null, 'message-heading')
      heading.append(element('p', `${sessionDescription(message.senderAddress, message.senderShortcode)} → ${message.target || '—'}`, 'message-route'))
      const badges = element('div', null, 'message-badges')
      for (const delivery of message.deliveries || []) {
        const item = element('span', null, 'delivery-item')
        item.append(element('span', sessionDescription(delivery.recipientAddress, delivery.recipientShortcode), 'delivery-recipient'), statusBadge(delivery.state))
        badges.append(item)
      }
      const footer = element('div', null, 'message-footer')
      footer.append(element('time', formatTime(message.createdAt)), messageLink(message.id, '详情 →', `details:${message.id}`))
      card.append(heading, badges, element('p', message.body, 'message-body'))
      if (message.replyTo) {
        const reply = element('p', '显式回复 · ', 'muted')
        reply.append(messageLink(message.replyTo, message.replyTo, `reply:${message.id}`))
        card.append(reply)
      }
      card.append(footer)
      fragment.append(card)
    }
    ui['message-filter-count'].textContent = `匹配 ${visible.length} / 已载入 ${values.length} / 总计 ${snapshot?.counts.messages ?? values.length}`
    ui['message-list'].replaceChildren(visible.length ? fragment : emptyState(values.length ? '已载入消息中没有匹配项' : '尚无消息'))
    if (focusKey) {
      const restored = [...ui['message-list'].querySelectorAll('[data-focus-key]')].find(button => button.dataset.focusKey === focusKey)
      restored?.focus({ preventScroll: true })
    }
    ui['message-window'].textContent = `${values.length} 条已载入`
    ui['load-older-messages'].hidden = !hasMoreOlder
    ui['load-older-messages'].disabled = inFlight
    ui['load-older-messages'].textContent = inFlight && olderQueued ? '等待当前刷新…' : (olderError || '加载更早消息')
    let notice = ui['messages-truncated']
    setNotice(notice, Boolean(olderError), olderError)
  }

  function metadataItem(list, name, value) {
    const wrapper = element('div')
    wrapper.append(element('dt', name), element('dd', value || '—'))
    list.append(wrapper)
  }

  function makeTable(headers, rows) {
    const wrapper = element('div', null, 'table-scroll')
    const table = element('table')
    const header = element('tr')
    for (const label of headers) {
      const cell = element('th', label)
      cell.scope = 'col'
      header.append(cell)
    }
    const head = element('thead')
    head.append(header)
    const body = element('tbody')
    for (const cells of rows) {
      const row = element('tr')
      for (const value of cells) {
        const cell = element('td')
        cell.append(value instanceof Node ? value : document.createTextNode(String(value ?? '—')))
        row.append(cell)
      }
      body.append(row)
    }
    table.append(head, body)
    wrapper.append(table)
    return wrapper
  }

  function renderDetail(message) {
    if (!selectedMessageId) return
    const signature = JSON.stringify(message ?? null)
    if (signature === detailSignature) return
    detailSignature = signature
    ui['message-detail'].hidden = false
    ui['detail-status'].textContent = message ? '' : '未找到该消息。'
    ui['detail-content'].replaceChildren()
    if (!message) return
    const metadata = element('dl', null, 'detail-metadata')
    metadataItem(metadata, '消息 ID', message.id)
    metadataItem(metadata, '创建时间', formatTime(message.createdAt))
    metadataItem(metadata, '发送方', sessionDescription(message.senderAddress, message.senderShortcode))
    metadataItem(metadata, '发送方地址', message.senderAddress)
    metadataItem(metadata, '原始目标', message.target)
    if (message.resolution) {
      const kind = message.resolution.kind
      const label = resolutionLabels.get(kind)
      metadataItem(metadata, '解析类型', label ? `${label} (${kind})` : kind)
      metadataItem(metadata, '解析作用域', message.resolution.scope || '—')
      metadataItem(metadata, '解析版本', message.resolution.version ?? '—')
      metadataItem(metadata, '解析模式', message.resolution.mode || '—')
    }
    const reply = element('div')
    const replyValue = element('dd')
    replyValue.append(message.replyTo ? messageLink(message.replyTo, message.replyTo) : document.createTextNode('无'))
    reply.append(element('dt', '显式回复到'), replyValue)
    metadata.append(reply)
    const body = element('pre', message.body, 'full-body')
    ui['detail-content'].append(metadata, element('h3', '消息原文', 'detail-subheading'), body, element('h3', '固定接收方与投递状态', 'detail-subheading'))
    const deliveries = message.deliveries || []
    ui['detail-content'].append(deliveries.length ? makeTable(['接收方', '状态', '尝试次数', '详情'], deliveries.map(delivery => [
      element('code', sessionDescription(delivery.recipientAddress, delivery.recipientShortcode)), statusBadge(delivery.state), delivery.attemptCount, element('span', delivery.detail || '—', 'evidence'),
    ])) : emptyState('没有接收方记录'))
    ui['detail-content'].append(element('h3', '投递尝试', 'detail-subheading'))
    if (message.attemptsTruncated) ui['detail-content'].append(element('p', '投递尝试已截断，仅显示最近 100 次。', 'notice'))
    const attempts = message.attempts || []
    ui['detail-content'].append(attempts.length ? makeTable(['尝试 / 接收方', '状态', '开始 / 结束', 'Evidence'], attempts.map(attempt => {
      const identity = element('div')
      identity.append(element('code', attempt.id), element('p', sessionDescription(attempt.recipientAddress), 'muted'))
      const times = element('div')
      times.append(element('div', formatTime(attempt.startedAt)), element('div', formatTime(attempt.finishedAt), 'muted'))
      return [identity, statusBadge(attempt.state), times, element('span', attempt.evidence, 'evidence')]
    })) : emptyState('尚无投递尝试'))
  }

  function renderSnapshot(data, requestedMessageId, pageHasMore) {
    snapshot = { ...data, messages }
    ui.observation.hidden = false
    ui['node-id'].textContent = data.node.id
    ui['session-count'].textContent = data.counts.sessions
    ui['joined-count'].textContent = data.counts.joined
    ui['online-count'].textContent = data.counts.online
    ui['message-count'].textContent = data.counts.messages
    ui['delivery-counts'].replaceChildren(...Object.entries(deliveryLabels).map(([state, label]) => {
      const item = element('span', null, 'delivery-count')
      item.append(statusBadge(state), document.createTextNode(` ${data.counts.deliveries[state] ?? 0}`))
      item.title = `${label}的投递总数`
      return item
    }))
    ui['session-window'].textContent = `显示 ${data.sessions.length} / ${data.counts.sessions} 条`
    setNotice(ui['sessions-truncated'], data.hasMore.sessions, `会话列表已截断：显示 ${data.sessions.length} / ${data.counts.sessions} 个会话。`)
    renderSessions(data.sessions)
    renderRemoteSessions(Array.isArray(data.remoteSessions) ? data.remoteSessions : [])
    renderMessages(messages)
    if (requestedMessageId === selectedMessageId) renderDetail(data.selectedMessage)
    hasMoreOlder = pageHasMore
    olderError = ''
    ui['load-older-messages'].hidden = !hasMoreOlder
  }

  function validateSnapshot(data) {
    if (!data || typeof data.node?.id !== 'string' || !Array.isArray(data.sessions) || !Array.isArray(data.messages) ||
        (data.remoteSessions !== undefined && !Array.isArray(data.remoteSessions)) || !data.counts?.deliveries || !data.hasMore) {
      throw new Error('INVALID_RESPONSE')
    }
    return data
  }

  async function requestObserve(beforeMessageId, messageId, signal) {
    const headers = { 'Content-Type': 'application/json' }
    if (token) headers.Authorization = `Bearer ${token}`
    const response = await fetch('/v1/observe', {
      method: 'POST', headers,
      body: JSON.stringify({ ...limits, messageId, beforeMessageId }),
      cache: 'no-store', credentials: 'same-origin', redirect: 'error', referrerPolicy: 'no-referrer', signal,
    })
    if (response.status === 401 || response.status === 403) throw new Error('AUTH')
    if (!response.ok) throw new Error('HTTP')
    return validateSnapshot(await response.json())
  }

  function mergePages(pages) {
    const seen = new Set()
    const merged = []
    for (const page of pages) for (const message of page.messages) {
      if (seen.has(message.id)) continue
      seen.add(message.id)
      merged.push(message)
    }
    for (const existing of messages) if (!seen.has(existing.id)) merged.push(existing)
    messages = merged
  }

  function errorMessage(error) {
    if (error.message === 'AUTH') return '只读 token 无效。请输入本机控制台 token 后重新连接。'
    if (error.name === 'AbortError') return '本机路由器响应超时，将自动重试。'
    if (error.message === 'INVALID_RESPONSE') return '本机路由器返回的观测数据无效，将自动重试。'
    return '暂时无法连接本机路由器，将自动重试。'
  }

  async function refresh() {
    if (!token && !autoAuth) return
    if (inFlight) { refreshQueued = true; return }
    inFlight = true
    refreshQueued = false
    clearTimeout(timer)
    ui['refresh-button'].disabled = true
    if (!lastSuccessAt) setConnection('connecting', '正在连接')
    const requestedMessageId = selectedMessageId
    const requestEpoch = authEpoch
    const controller = new AbortController()
    activeRequest = controller
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS * Math.max(1, loadedPageCount))
    try {
      const pages = []
      let beforeMessageId = null
      let latest = null
      for (let page = 0; page < Math.max(loadedPageCount, 1); page++) {
        const data = await requestObserve(beforeMessageId, page === 0 ? requestedMessageId : null, controller.signal)
        if (!latest) latest = data
        pages.push(data)
        const pageMessages = data.messages.slice(0, limits.messageLimit)
        if (pageMessages.length === 0) break
        beforeMessageId = pageMessages.at(-1).id
      }
      if (requestEpoch !== authEpoch) return
      mergePages(pages)
      loadedPageCount = Math.max(loadedPageCount, pages.length)
      const lastPage = pages.at(-1)
      hasMoreOlder = Boolean(lastPage?.hasMore.messages)
      snapshot = { ...latest, messages }
      renderSnapshot(latest, requestedMessageId, hasMoreOlder)
      lastSuccessAt = latest.capturedAt || new Date().toISOString()
      ui['connection-error'].hidden = true
      ui['auth-panel'].hidden = true
      setConnection('connected', '已连接 · 只读')
    } catch (error) {
      if (requestEpoch !== authEpoch) return
      if (error.message === 'AUTH') {
        token = ''
        autoAuth = false
        ui['auth-panel'].hidden = false
        ui['connection-controls'].hidden = true
      }
      const retained = lastSuccessAt ? ' 页面保留上次成功刷新的内容。' : ''
      ui['connection-error'].textContent = errorMessage(error) + retained
      ui['connection-error'].hidden = false
      setConnection('error', lastSuccessAt ? '连接中断 · 显示旧数据' : '未连接')
    } finally {
      clearTimeout(timeout)
      activeRequest = null
      inFlight = false
      ui['refresh-button'].disabled = false
      renderMessages(messages)
      if (olderQueued && (token || autoAuth)) {
        olderQueued = false
        void loadOlderMessages()
      } else if (token || autoAuth) {
        const delay = refreshQueued ? 0 : POLL_MS
        refreshQueued = false
        timer = setTimeout(refresh, delay)
      }
    }
  }

  async function loadOlderMessages() {
    if (inFlight) { olderQueued = true; renderMessages(messages); return }
    if (!hasMoreOlder || messages.length === 0) return
    inFlight = true
    clearTimeout(timer)
    olderError = ''
    renderMessages(messages)
    const requestEpoch = authEpoch
    const controller = new AbortController()
    activeRequest = controller
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
    try {
      const cursor = messages.at(-1).id
      const data = await requestObserve(cursor, null, controller.signal)
      if (requestEpoch !== authEpoch) return
      const seen = new Set(messages.map(message => message.id))
      const older = data.messages.filter(message => !seen.has(message.id))
      messages = [...messages, ...older]
      loadedPageCount += 1
      hasMoreOlder = data.hasMore.messages
      snapshot = { ...snapshot, messages, counts: data.counts, sessions: data.sessions, remoteSessions: data.remoteSessions, node: data.node, capturedAt: data.capturedAt }
      renderSnapshot(snapshot, null, hasMoreOlder)
      lastSuccessAt = data.capturedAt || new Date().toISOString()
      ui['connection-error'].hidden = true
    } catch (error) {
      if (requestEpoch !== authEpoch) return
      olderError = error.message === 'AUTH' ? '只读 token 无效，请重新连接。' : '加载更早消息失败，现有内容已保留；可再次尝试。'
      if (error.message === 'AUTH') {
        token = ''
        autoAuth = false
        ui['auth-panel'].hidden = false
        ui['connection-controls'].hidden = true
      }
    } finally {
      clearTimeout(timeout)
      activeRequest = null
      inFlight = false
      renderMessages(messages)
      if (refreshQueued && (token || autoAuth)) {
        refreshQueued = false
        void refresh()
      } else if (token || autoAuth) timer = setTimeout(refresh, POLL_MS)
    }
  }

  function requestRefresh() {
    clearTimeout(timer)
    void refresh()
  }

  ui['auth-form'].addEventListener('submit', event => {
    event.preventDefault()
    const value = ui['console-token'].value.trim()
    ui['console-token'].value = ''
    if (!value) return
    token = value
    autoAuth = false
    authEpoch += 1
    ui['auth-panel'].hidden = true
    ui['connection-controls'].hidden = false
    ui['connection-error'].hidden = true
    setConnection('connecting', '正在连接')
    requestRefresh()
  })
  ui['refresh-button'].addEventListener('click', requestRefresh)
  ui['load-older-messages'].addEventListener('click', () => { void loadOlderMessages() })
  ui['message-search'].addEventListener('input', () => renderMessages(messages))
  ui['message-state-filter'].addEventListener('change', () => renderMessages(messages))
  ui['message-session-filter'].addEventListener('change', () => renderMessages(messages))
  ui['local-sessions-tab'].addEventListener('click', () => selectSessionTab(false))
  ui['remote-sessions-tab'].addEventListener('click', () => selectSessionTab(true))
  for (const tab of [ui['local-sessions-tab'], ui['remote-sessions-tab']]) tab.addEventListener('keydown', event => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    const remote = event.key === 'End' || (event.key !== 'Home' && tab === ui['local-sessions-tab'])
    selectSessionTab(remote).focus()
  })
  ui['logout-button'].addEventListener('click', () => {
    token = ''
    autoAuth = false
    authEpoch += 1
    activeRequest?.abort()
    clearTimeout(timer)
    refreshQueued = false
    olderQueued = false
    selectedMessageId = null
    detailSignature = null
    lastSuccessAt = null
    snapshot = null
    messages = []
    loadedPageCount = 0
    hasMoreOlder = false
    ui['auth-panel'].hidden = false
    ui['connection-controls'].hidden = true
    ui.observation.hidden = true
    ui['message-detail'].hidden = true
    ui['connection-error'].hidden = true
    selectSessionTab(false)
    ui['remote-session-count'].textContent = '0'
    for (const id of ['session-list', 'remote-session-list', 'message-list', 'detail-content', 'delivery-counts', 'message-session-filter']) ui[id].replaceChildren()
    setConnection('idle', '已断开')
    ui['console-token'].focus()
  })
  ui['close-detail'].addEventListener('click', () => {
    const closedMessageId = selectedMessageId
    selectedMessageId = null
    detailSignature = null
    messageRenderSignature = null
    ui['message-detail'].hidden = true
    ui['detail-content'].replaceChildren()
    renderMessages(messages)
    const trigger = [...ui['message-list'].querySelectorAll('[data-focus-key]')].find(button => button.dataset.focusKey === `details:${closedMessageId}`)
    trigger?.focus({ preventScroll: true })
  })

  if (window.location.hash) {
    const fragment = window.location.hash.slice(1)
    window.history.replaceState(null, '', window.location.pathname + window.location.search)
    token = new URLSearchParams(fragment).get('token') || ''
    if (token) {
      autoAuth = false
      ui['auth-panel'].hidden = true
      ui['connection-controls'].hidden = false
      requestRefresh()
    }
  } else requestRefresh()
})()
