import { messageBounds, participantCode, sessionLabels, sharedMatches, sharedStatus, targetProduct } from './filters.js'
import { createConsoleAdminClient } from './admin-session.js'

(() => {
  const POLL_MS = 3000
  const REQUEST_TIMEOUT_MS = 8000
  const limits = { sessionLimit: 20, messageLimit: 50 }
  const deliveryLabels = { pending: '等待投递', accepted: '原生入口已受理', failed: '投递失败', unknown: '结果未知' }
  const resolutionLabels = new Map([
    ['nickname', '本机昵称'], ['public-name', '名片公开名称'], ['name', '角色或组'], ['shortcode', '短码'], ['reply', '显式回复']
  ])
  const byId = id => document.getElementById(id)
  const ui = Object.fromEntries([
    'auth-panel', 'auth-form', 'console-token', 'connection-indicator', 'connection-state', 'last-refresh', 'connection-controls',
    'connection-error', 'observation', 'node-id', 'session-count', 'joined-count', 'online-count', 'message-count', 'refresh-button', 'logout-button', 'delivery-counts',
    'session-window', 'message-window', 'session-filter-count', 'session-search', 'session-product-filter', 'session-state-filter',
    'reset-sessions', 'sessions-prev', 'sessions-next', 'session-list', 'remote-session-list', 'remote-session-count',
    'nickname-unlock-button', 'nickname-unlock-form', 'console-admin-password', 'nickname-unlock-cancel', 'nickname-feedback',
    'console-password-warning', 'console-password-change-form', 'console-current-password', 'console-new-password',
    'console-confirm-password', 'console-password-change-cancel',
    'local-sessions-tab', 'remote-sessions-tab', 'local-sessions-panel', 'remote-sessions-panel', 'message-list', 'message-search',
    'message-session-filter', 'message-state-filter', 'message-filter-count', 'load-older-messages',
    'message-dates', 'custom-dates', 'message-from', 'message-to', 'date-error', 'reset-messages', 'latest-messages', 'newer-messages',
    'message-detail', 'close-detail', 'detail-status', 'detail-content',
  ].map(id => [id, byId(id)]))

  let token = ''
  let autoAuth = true
  let selectedMessageId = null
  let detailSignature = null
  let messageRenderSignature = null
  let lastSuccessAt = null
  let snapshot = null
  let activeRequest = null
  let timer = null
  let participants = new Map()
  let preset = 'all'
  let bounds = messageBounds({ preset })
  let lastValidBounds = bounds
  let cursors = [null]
  let remoteTab = false
  let localPending = false
  let messagesPending = false
  let renameAccess = null
  let consoleAdmin
  const nicknameDrafts = new Map()
  let sessionCards = new Map()
  const blankSessionFilter = () => ({ query: '', product: '', state: '', offset: 0 })
  const local = blankSessionFilter()
  const remote = blankSessionFilter()
  const products = new Map([...ui['session-product-filter'].options].map(option => [option.value, option.text]))
  const productName = id => products.get(id) ?? id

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

  function nicknameFeedback(text, failed = false) {
    ui['nickname-feedback'].hidden = !text
    ui['nickname-feedback'].textContent = text || ''
    ui['nickname-feedback'].classList.toggle('error-banner', failed)
  }

  function showNicknameUnlock(show = true) {
    ui['nickname-unlock-form'].hidden = !show
    if (show) ui['console-admin-password'].focus()
    else ui['console-admin-password'].value = ''
  }

  function lockNicknames({ preserveDrafts = false } = {}) {
    renameAccess?.controller.abort()
    renameAccess = null
    if (!preserveDrafts) nicknameDrafts.clear()
    clearSessionCards()
    showNicknameUnlock(false)
    ui['console-password-change-form'].reset()
    ui['console-password-change-form'].hidden = true
    ui['nickname-unlock-button'].textContent = '解锁改名'
    nicknameFeedback('')
    if (!remoteTab) showSessions()
  }

  function updateConsoleAdmin(status) {
    const unlocked = status.locked === false
    if (unlocked) {
      if (!renameAccess) renameAccess = { controller: new AbortController() }
      showNicknameUnlock(false)
      ui['console-password-change-form'].hidden = false
      ui['nickname-unlock-button'].textContent = '锁定管理'
      ui['console-password-warning'].textContent = status.defaultPasswordInUse === true
        ? '默认密码 9527 仍在使用。同机任何能打开控制台的浏览器都可解锁，直到你主动修改。'
        : status.defaultPasswordInUse === false
          ? '管理密码仅保存在本机。忘记后可运行 sesswire console password reset 恢复为 9527。'
          : '管理密码状态不可用，网页管理保持锁定。可运行 sesswire console password reset 恢复。'
      return
    }
    if (renameAccess) lockNicknames({ preserveDrafts: true })
    ui['console-password-change-form'].hidden = true
    ui['nickname-unlock-button'].textContent = '解锁改名'
    ui['console-password-warning'].textContent = status.defaultPasswordInUse === false
      ? '管理密码已修改。忘记后可运行 sesswire console password reset 恢复为 9527。'
      : status.defaultPasswordInUse === true
        ? '默认密码为 9527。同机任何能打开此页面的浏览器都可使用，直到你主动修改。'
        : '管理密码状态不可用，网页管理保持锁定。可运行 sesswire console password reset 恢复。'
  }

  async function renameSession(address, nickname, signal) {
    if (signal.aborted) return
    const response = await fetch('/v1/admin/session/rename', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-Sesswire-Console-Session': consoleAdmin.session },
      body: JSON.stringify({ address, nickname }),
      credentials: 'same-origin', mode: 'same-origin', cache: 'no-store', redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
    })
    const result = await response.json().catch(() => ({}))
    if (signal.aborted) return
    if (response.status === 401) {
      void consoleAdmin.refreshStatus().catch(() => {})
      lockNicknames({ preserveDrafts: true })
      nicknameFeedback(nicknameDrafts.size
        ? '管理授权已失效，请重新解锁。未保存草稿已保留。'
        : '管理授权已失效，请重新解锁。', true)
      showNicknameUnlock(true)
      return
    }
    if (!response.ok) throw new Error(result.error || 'rename-failed')
    nicknameFeedback(`昵称已${result.nickname ? '设置为「' + result.nickname + '」' : '清除'}。`)
    requestRefresh()
    return true
  }

  function emptyState(text) {
    return element('p', text, 'empty')
  }

  const labelsFor = session => sessionLabels(session, productName(session.product))

  function code(text, product) {
    const label = element('code', text, 'shortcode')
    label.dataset.product = product || 'other'
    if (product) label.title = productName(product)
    return label
  }

  function person(address, shortcode) {
    const session = participants.get(address)
    const label = element('span', null, 'person')
    const key = session ? participantCode(session) : shortcode
    if (key) label.append(code(key, session?.product))
    const name = session ? labelsFor(session).join(' · ') : address
    if (name) label.append(key ? ' · ' + name : name)
    return label
  }

  function originalTarget(message) {
    const product = targetProduct(message.target, message.deliveries, participants)
    return product ? code(message.target, product) : message.target || '—'
  }

  function updateParticipants(data) {
    participants = new Map([...data.sessions, ...data.participants].map(session => [session.address, session]))
    const select = ui['message-session-filter']
    const selected = select.value
    const options = new Map([['', '全部会话']])
    for (const [address, session] of participants) options.set(address, [participantCode(session), ...labelsFor(session)].join(' · '))
    if (!options.has(selected)) options.set(selected, selected)
    if (options.size !== select.options.length || [...select.options].some(option => options.get(option.value) !== option.text)) {
      select.replaceChildren(...[...options].map(([value, label]) => new Option(label, value)))
      select.value = selected
    }
    for (const { product } of [...data.sessions, ...data.remoteSessions]) {
      if (!product || products.has(product)) continue
      products.set(product, product)
      ui['session-product-filter'].add(new Option(product, product))
    }
  }

  function clearSessionCards() {
    sessionCards.clear()
    ui['session-list'].replaceChildren()
  }

  function createSessionCard(address) {
    const card = element('article', null, 'session-card')
    const heading = element('div', null, 'session-heading')
    const meta = element('div', null, 'session-meta')
    const project = element('p', null, 'session-project')
    const heartbeat = element('p', null, 'muted')
    const choose = element('button', '筛选此会话', 'link-button session-filter-link')
    choose.type = 'button'
    choose.dataset.address = address
    choose.addEventListener('click', () => {
      ui['message-session-filter'].value = address
      changeMessages()
      document.querySelector('.message-panel').scrollIntoView({ block: 'start' })
    })
    const rename = element('button', '编辑昵称', 'link-button session-filter-link')
    rename.type = 'button'
    rename.addEventListener('click', () => {
      if (!renameAccess) {
        nicknameFeedback('请先解锁改名操作。')
        showNicknameUnlock(true)
        return
      }
      // A fresh unlock can use the same token, but never the previous editor.
      const { signal } = renameAccess.controller
      const form = element('form', null, 'session-rename-form')
      const input = document.createElement('input')
      input.type = 'text'
      input.maxLength = 256
      input.value = nicknameDrafts.has(address) ? nicknameDrafts.get(address) : participants.get(address)?.nickname || ''
      input.placeholder = '留空后保存可清除昵称'
      input.autocomplete = 'off'
      input.addEventListener('input', () => nicknameDrafts.set(address, input.value))
      const save = element('button', '保存', 'secondary')
      save.type = 'submit'
      const clear = element('button', '清除', 'link-button')
      clear.type = 'button'
      const cancel = element('button', '取消', 'link-button')
      cancel.type = 'button'
      form.append(input, save, clear, cancel)
      rename.replaceWith(form)
      form.addEventListener('submit', async event => {
        event.preventDefault()
        if (save.disabled || signal.aborted) return
        nicknameDrafts.set(address, input.value)
        input.disabled = save.disabled = clear.disabled = cancel.disabled = true
        try {
          if (await renameSession(address, input.value.trim() || null, signal)) {
            nicknameDrafts.delete(address)
            form.replaceWith(rename)
          }
        } catch {
          if (!signal.aborted) nicknameFeedback('昵称未保存，请检查输入或稍后重试。', true)
        } finally {
          input.disabled = save.disabled = clear.disabled = cancel.disabled = false
        }
      })
      clear.addEventListener('click', () => { input.value = ''; form.requestSubmit() })
      cancel.addEventListener('click', () => {
        nicknameDrafts.delete(address)
        form.replaceWith(rename)
      })
      input.focus()
    })
    card.append(heading, meta, project, element('code', address, 'session-address'), choose, rename, heartbeat)
    return { card, heading, meta, project, heartbeat }
  }

  function renderSessions(sessions) {
    const list = ui['session-list']
    const next = new Map()
    for (const session of sessions) {
      const view = sessionCards.get(session.address) ?? createSessionCard(session.address)
      next.set(session.address, view)
      const title = element('h3', null, 'session-name')
      const [name, ...details] = labelsFor(session)
      title.append(code(session.shortcode, session.product), ' ', name || '未命名会话')
      view.heading.replaceChildren(title, statusBadge(session.online ? 'online' : 'offline', { online: '在线', offline: '离线' }))
      view.meta.replaceChildren(...details.map(label => element('span', label)),
        statusBadge(session.joined ? 'joined' : 'unjoined', { joined: '已加入', unjoined: '未加入' }))
      view.project.textContent = session.projectPath || '未提供项目'
      view.heartbeat.textContent = `最近心跳 ${formatTime(session.lastSeenAt)}`
    }
    sessionCards = next
    // Keep live editors attached during polling, including while composing text.
    const cards = [...next.values()].map(view => view.card)
    if (!cards.length) {
      list.replaceChildren(emptyState(snapshot.counts.sessions ? '没有匹配的会话' : '尚无会话'))
    } else if (list.children.length !== cards.length || cards.some((card, i) => list.children[i] !== card)) {
      const focused = list.contains(document.activeElement) ? document.activeElement : null
      list.replaceChildren(...cards)
      if (focused?.isConnected) focused.focus({ preventScroll: true })
    }
  }

  function renderRemoteSessions(sessions) {
    const fragment = document.createDocumentFragment()
    const labels = { unreachable: '暂不可达', online: '在线', offline: '离线' }
    for (const session of sessions) {
      const card = element('article', null, 'session-card remote-session-card')
      const heading = element('div', null, 'session-heading')
      const [name, ...details] = labelsFor(session)
      const title = element('h3', name, 'session-name')
      const state = sharedStatus(session)
      heading.append(title, statusBadge(state, labels))
      const meta = element('div', null, 'session-meta')
      meta.append(element('span', `邻居 ${session.node}`))
      for (const label of details) meta.append(element('span', label))
      const target = code(session.qualifiedTarget, session.product)
      target.classList.add('remote-session-target')
      card.append(heading, target, meta)
      if (session.nameConflict || session.codeConflict) {
        card.append(element('p', `${session.nameConflict ? '公开名称' : '短码'}重复，请使用上方完整地址。`, 'notice'))
      }
      fragment.append(card)
    }
    ui['remote-session-list'].replaceChildren(sessions.length ? fragment : emptyState(snapshot.remoteSessions.length ? '没有匹配的会话' : '邻居尚未共享会话'))
  }

  function showSessions() {
    if (!snapshot) return
    if (!remoteTab && localPending) {
      clearSessionCards()
      ui['session-window'].textContent = ''
      ui['session-filter-count'].textContent = '正在查询…'
      ui['sessions-prev'].hidden = true
      ui['sessions-next'].hidden = true
      return
    }
    const filters = remoteTab ? remote : local
    const shared = snapshot.remoteSessions
    ui['remote-session-count'].textContent = shared.length
    const results = remoteTab ? shared.filter(item => sharedMatches(item, remote)) : snapshot.sessions
    const count = remoteTab ? results.length : snapshot.matched.sessions
    const total = remoteTab ? shared.length : snapshot.counts.sessions
    if (remoteTab && filters.offset >= count) filters.offset = 0
    const { offset } = filters
    const end = Math.min(offset + limits.sessionLimit, count)
    ui['session-window'].textContent = count ? (offset + 1) + '–' + end + ' / ' + count : '0 条'
    ui['session-filter-count'].textContent = '匹配 ' + count + ' / 共 ' + total
    ui['sessions-prev'].hidden = offset === 0
    ui['sessions-next'].hidden = end >= count
    if (remoteTab) renderRemoteSessions(results.slice(offset, end))
    else renderSessions(results)
  }

  function selectSessionTab(isRemote) {
    remoteTab = isRemote
    const selected = isRemote ? ui['remote-sessions-tab'] : ui['local-sessions-tab']
    const other = isRemote ? ui['local-sessions-tab'] : ui['remote-sessions-tab']
    selected.setAttribute('aria-selected', 'true')
    selected.tabIndex = 0
    other.setAttribute('aria-selected', 'false')
    other.tabIndex = -1
    ui['remote-sessions-panel'].hidden = !isRemote
    ui['local-sessions-panel'].hidden = isRemote
    const fields = isRemote ? remote : local
    ui['session-search'].placeholder = isRemote ? '公开名称、短码或邻居别名' : '昵称、短码或项目路径'
    ui['session-search'].value = fields.query
    ui['session-product-filter'].value = fields.product
    const states = ui['session-state-filter']
    for (const option of states.options) {
      option.hidden = isRemote ? ['joined', 'unjoined'].includes(option.value) : option.value === 'unreachable'
    }
    states.value = fields.state
    showSessions()
    return selected
  }

  function selectMessage(id, moveFocus = false) {
    selectedMessageId = id
    detailSignature = null
    ui['message-detail'].hidden = false
    ui['detail-status'].textContent = '正在读取消息详情…'
    ui['detail-content'].replaceChildren()
    renderMessages()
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

  function renderMessages() {
    if (!snapshot || !bounds || messagesPending) return
    const { messages, matched, counts } = snapshot
    ui['message-window'].textContent = '第 ' + cursors.length + ' 页 · ' + messages.length + ' 条'
    ui['message-filter-count'].textContent = '匹配 ' + matched.messages + ' / 共 ' + counts.messages
    ui['latest-messages'].hidden = cursors.length <= 2
    ui['newer-messages'].hidden = cursors.length <= 1
    ui['load-older-messages'].hidden = !snapshot.hasMore.messages
    const signature = JSON.stringify([selectedMessageId, messages, snapshot.participants, counts.messages])
    if (signature === messageRenderSignature) return
    messageRenderSignature = signature
    const activeElement = document.activeElement
    const focusKey = ui['message-list'].contains(activeElement) ? activeElement.dataset.focusKey : null
    const fragment = document.createDocumentFragment()
    let previousDate = ''
    for (const message of messages) {
      const date = new Date(message.createdAt).toLocaleDateString('zh-CN', { year: 'numeric', month: 'long', day: 'numeric', weekday: 'short' })
      if (previousDate !== date) {
        fragment.append(element('h3', date, 'message-day'))
        previousDate = date
      }
      const card = element('article', null, 'message-card')
      card.dataset.selected = String(message.id === selectedMessageId)
      const heading = element('div', null, 'message-heading')
      const route = element('p', null, 'message-route')
      route.append(person(message.senderAddress, message.senderShortcode), ' → ', originalTarget(message))
      heading.append(route)
      const badges = element('div', null, 'message-badges')
      for (const delivery of message.deliveries || []) {
        const item = element('span', null, 'delivery-item')
        item.append(person(delivery.recipientAddress, delivery.recipientShortcode), statusBadge(delivery.state))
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
    const empty = counts.messages ? '没有匹配的消息，请更换日期或清除筛选。' : '尚无消息'
    ui['message-list'].replaceChildren(messages.length ? fragment : emptyState(empty))
    if (focusKey) {
      const restored = [...ui['message-list'].querySelectorAll('[data-focus-key]')].find(button => button.dataset.focusKey === focusKey)
      restored?.focus({ preventScroll: true })
    }
  }

  function metadataItem(list, name, value) {
    const wrapper = element('div')
    const content = element('dd')
    content.append(value || '—')
    wrapper.append(element('dt', name), content)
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
    const signature = JSON.stringify([message, snapshot.participants])
    if (signature === detailSignature) return
    detailSignature = signature
    ui['message-detail'].hidden = false
    ui['detail-status'].textContent = message ? '' : '未找到该消息。'
    ui['detail-content'].replaceChildren()
    if (!message) return
    const metadata = element('dl', null, 'detail-metadata')
    metadataItem(metadata, '消息 ID', message.id)
    metadataItem(metadata, '创建时间', formatTime(message.createdAt))
    metadataItem(metadata, '发送方', person(message.senderAddress, message.senderShortcode))
    metadataItem(metadata, '发送方地址', message.senderAddress)
    metadataItem(metadata, '原始目标', originalTarget(message))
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
      person(delivery.recipientAddress, delivery.recipientShortcode), statusBadge(delivery.state), delivery.attemptCount, element('span', delivery.detail || '—', 'evidence'),
    ])) : emptyState('没有接收方记录'))
    ui['detail-content'].append(element('h3', '投递尝试', 'detail-subheading'))
    if (message.attemptsTruncated) ui['detail-content'].append(element('p', '投递尝试已截断，仅显示最近 100 次。', 'notice'))
    const attempts = message.attempts || []
    ui['detail-content'].append(attempts.length ? makeTable(['尝试 / 接收方', '状态', '开始 / 结束', 'Evidence'], attempts.map(attempt => {
      const identity = element('div')
      const recipient = element('p', null, 'muted')
      recipient.append(person(attempt.recipientAddress))
      identity.append(element('code', attempt.id), recipient)
      const times = element('div')
      times.append(element('div', formatTime(attempt.startedAt)), element('div', formatTime(attempt.finishedAt), 'muted'))
      return [identity, statusBadge(attempt.state), times, element('span', attempt.evidence, 'evidence')]
    })) : emptyState('尚无投递尝试'))
  }

  function renderSnapshot(data) {
    snapshot = data
    localPending = false
    messagesPending = false
    updateParticipants(data)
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
    showSessions()
    renderMessages()
    renderDetail(data.selectedMessage)
  }

  function validateSnapshot(data) {
    if (!data || typeof data.node?.id !== 'string' || !Array.isArray(data.sessions) || !Array.isArray(data.messages) ||
        !Array.isArray(data.remoteSessions) || !Array.isArray(data.participants) || !data.matched || !data.counts?.deliveries || !data.hasMore) {
      throw new Error('INVALID_RESPONSE')
    }
    return data
  }

  async function requestObserve(filters, signal) {
    const headers = { 'Content-Type': 'application/json' }
    if (token) headers.Authorization = `Bearer ${token}`
    const response = await fetch('/v1/observe', {
      method: 'POST', headers,
      body: JSON.stringify({ ...limits, messageId: selectedMessageId, beforeMessageId: cursors.at(-1), filters }),
      cache: 'no-store', credentials: 'same-origin', redirect: 'error', referrerPolicy: 'no-referrer', signal,
    })
    if (response.status === 401 || response.status === 403) throw new Error('AUTH')
    if (!response.ok) throw new Error('HTTP')
    return validateSnapshot(await response.json())
  }

  function errorMessage(error) {
    if (error.message === 'AUTH') return '只读 token 无效。请输入本机控制台 token 后重新连接。'
    if (error.name === 'AbortError') return '本机路由器响应超时，将自动重试。'
    if (error.message === 'INVALID_RESPONSE') return '本机路由器返回的观测数据无效，将自动重试。'
    return '暂时无法连接本机路由器，将自动重试。'
  }

  function currentBounds() {
    const from = ui['message-from'], to = ui['message-to']
    if (preset === 'custom' && (!from.validity.valid || !to.validity.valid)) return null
    return messageBounds({ preset, start: from.value, end: to.value })
  }

  function clearMessagePage() {
    selectedMessageId = null
    detailSignature = null
    ui['message-detail'].hidden = true
    ui['detail-content'].replaceChildren()
    clearMessageList()
  }

  function clearMessageList() {
    messagesPending = true
    messageRenderSignature = null
    ui['message-filter-count'].textContent = bounds ? '正在查询…' : ''
    ui['message-window'].textContent = ''
    ui['message-list'].replaceChildren()
    for (const id of ['latest-messages', 'newer-messages', 'load-older-messages']) ui[id].hidden = true
  }

  function updateBounds() {
    bounds = currentBounds()
    if (bounds) lastValidBounds = bounds
    setNotice(ui['date-error'], !bounds, '请填写有效日期，结束日期不能早于开始日期。')
    for (const id of ['message-from', 'message-to']) ui[id].setAttribute('aria-invalid', String(!bounds))
  }

  async function refresh() {
    if (!token && !autoAuth) return
    // Relative dates roll over at local midnight, including while an older page is open.
    const next = currentBounds()
    if (next?.from !== bounds?.from || next?.until !== bounds?.until) {
      updateBounds()
      cursors = [null]
      clearMessagePage()
    }
    const filters = {
      // Keep session polling within the previous date range while a custom date is incomplete.
      ...lastValidBounds, query: ui['message-search'].value.trim(), state: ui['message-state-filter'].value,
      participant: ui['message-session-filter'].value, sessionQuery: local.query.trim(),
      product: local.product, sessionState: local.state, sessionOffset: local.offset
    }
    ui['refresh-button'].disabled = true
    if (!lastSuccessAt) setConnection('connecting', '正在连接')
    const controller = new AbortController()
    activeRequest = controller
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
    try {
      const data = await requestObserve(filters, controller.signal)
      if (controller !== activeRequest) return
      // A poll can empty either last page. Retire its controls before fetching
      // page one, even if that request is slow or has to be retried.
      const resetMessages = cursors.length > 1 && !data.messages.length
      const resetSessions = local.offset > 0 && local.offset >= data.matched.sessions
      if (resetMessages) {
        cursors = [null]
        clearMessageList()
      }
      if (resetSessions) {
        local.offset = 0
        localPending = true
        if (!remoteTab) showSessions()
      }
      if (resetMessages || resetSessions) {
        requestRefresh()
        return
      }
      renderSnapshot(data)
      lastSuccessAt = data.capturedAt || new Date().toISOString()
      ui['connection-error'].hidden = true
      ui['auth-panel'].hidden = true
      ui['connection-controls'].hidden = false
      setConnection('connected', '已连接 · 只读')
    } catch (error) {
      if (controller !== activeRequest) return
      if (error.message === 'AUTH') disconnect()
      if (localPending && !remoteTab) ui['session-filter-count'].textContent = '会话查询失败'
      if (bounds && !ui['message-list'].childElementCount) ui['message-filter-count'].textContent = '消息查询失败'
      ui['connection-error'].textContent = errorMessage(error)
      ui['connection-error'].hidden = false
      setConnection('error', lastSuccessAt ? '连接中断 · 数据未更新' : '未连接')
    } finally {
      clearTimeout(timeout)
      if (activeRequest === controller) {
        activeRequest = null
        ui['refresh-button'].disabled = false
        if (token || autoAuth) timer = setTimeout(refresh, POLL_MS)
      }
    }
  }

  // An earlier response must never replace a newer filter or cursor, even during debounce.
  function requestRefresh(delay = 0) {
    clearTimeout(timer)
    activeRequest?.abort()
    activeRequest = null
    timer = setTimeout(refresh, delay)
  }

  function changeMessages(delay = 0) {
    updateBounds()
    cursors = [null]
    clearMessagePage()
    requestRefresh(delay)
  }

  function setPreset(value) {
    preset = value
    for (const button of ui['message-dates'].querySelectorAll('button')) {
      button.setAttribute('aria-pressed', String(button.dataset.range === preset))
    }
    ui['custom-dates'].hidden = preset !== 'custom'
  }

  function resetMessageFilters() {
    setPreset('all')
    for (const id of ['message-search', 'message-from', 'message-to', 'message-state-filter', 'message-session-filter']) ui[id].value = ''
  }

  function pageMessages(direction) {
    if (direction === 'older') {
      if (ui['load-older-messages'].hidden) return
      cursors.push(snapshot.messages.at(-1).id)
    } else if (cursors.length <= 1) return
    else if (direction === 'newer') cursors.pop()
    else cursors = [null]
    clearMessagePage()
    requestRefresh()
    document.querySelector('.message-panel').scrollIntoView({ block: 'start' })
  }

  function changeSessions(offset = 0, delay = 0) {
    const fields = remoteTab ? remote : local
    fields.query = ui['session-search'].value
    fields.product = ui['session-product-filter'].value
    fields.state = ui['session-state-filter'].value
    fields.offset = offset
    if (!remoteTab) {
      localPending = true
      requestRefresh(delay)
    }
    showSessions()
    ui[remoteTab ? 'remote-session-list' : 'session-list'].scrollTop = 0
  }

  function pageSessions(step) {
    const offset = (remoteTab ? remote : local).offset + step * limits.sessionLimit
    if (offset < 0 || ui[step < 0 ? 'sessions-prev' : 'sessions-next'].hidden) return
    changeSessions(offset)
    document.querySelector('.session-panel').scrollIntoView({ block: 'start' })
  }

  ui['auth-form'].addEventListener('submit', event => {
    event.preventDefault()
    const value = ui['console-token'].value.trim()
    ui['console-token'].value = ''
    if (!value) return
    token = value
    autoAuth = false
    ui['auth-panel'].hidden = true
    ui['connection-controls'].hidden = false
    ui['connection-error'].hidden = true
    setConnection('connecting', '正在连接')
    requestRefresh()
  })
  ui['refresh-button'].addEventListener('click', () => requestRefresh())
  ui['load-older-messages'].addEventListener('click', () => pageMessages('older'))
  ui['newer-messages'].addEventListener('click', () => pageMessages('newer'))
  ui['latest-messages'].addEventListener('click', () => pageMessages('latest'))
  ui['message-search'].addEventListener('input', () => changeMessages(200))
  for (const id of ['message-state-filter', 'message-session-filter', 'message-from', 'message-to']) {
    ui[id].addEventListener('change', () => changeMessages())
  }
  ui['message-dates'].addEventListener('click', event => {
    if (!event.target.dataset.range) return
    setPreset(event.target.dataset.range)
    changeMessages()
  })
  ui['reset-messages'].addEventListener('click', () => { resetMessageFilters(); changeMessages() })
  ui['session-search'].addEventListener('input', () => changeSessions(0, 200))
  ui['session-product-filter'].addEventListener('change', () => changeSessions())
  ui['session-state-filter'].addEventListener('change', () => changeSessions())
  ui['nickname-unlock-button'].addEventListener('click', () => {
    if (renameAccess) {
      nicknameDrafts.clear()
      ui['nickname-unlock-button'].disabled = true
      void consoleAdmin.lock().then(() => nicknameFeedback('已锁定管理操作。'))
        .finally(() => { ui['nickname-unlock-button'].disabled = false })
      return
    }
    showNicknameUnlock(true)
  })
  ui['nickname-unlock-cancel'].addEventListener('click', () => showNicknameUnlock(false))
  ui['nickname-unlock-form'].addEventListener('submit', event => {
    event.preventDefault()
    const value = ui['console-admin-password'].value
    ui['console-admin-password'].value = ''
    if (!value) return
    if (renameAccess || ui.observation.hidden) return
    const submit = event.currentTarget.querySelector('button[type="submit"]')
    submit.disabled = true
    void consoleAdmin.unlock(value).then(() => {
      nicknameFeedback(nicknameDrafts.size
        ? `管理操作已解锁。已保留 ${nicknameDrafts.size} 个未保存草稿。`
        : '管理操作已解锁。')
    }).catch(error => {
      const messages = {
        'invalid-password': '管理密码不正确。',
        'console-auth-cooldown': `尝试次数过多，请 ${error.retryAfterSeconds ?? '稍后'} 秒后重试。`,
        'console-auth-unavailable': '本机密码状态不可用，请使用 CLI 重置后再试。'
      }
      nicknameFeedback(messages[error.code] || '无法解锁管理操作，请稍后重试。', true)
      showNicknameUnlock(true)
    }).finally(() => { submit.disabled = false })
  })
  ui['console-password-change-cancel'].addEventListener('click', () => {
    ui['console-password-change-form'].reset()
    ui['console-password-change-form'].hidden = true
  })
  ui['console-password-change-form'].addEventListener('submit', event => {
    event.preventDefault()
    const form = event.currentTarget
    const current = ui['console-current-password'].value
    const next = ui['console-new-password'].value
    const confirm = ui['console-confirm-password'].value
    if (next !== confirm) return nicknameFeedback('两次输入的新密码不一致。', true)
    const submit = event.currentTarget.querySelector('button[type="submit"]')
    submit.disabled = true
    void consoleAdmin.changePassword(current, next).then(() => {
      form.reset()
      nicknameFeedback('管理密码已修改，所有控制台页面均已锁定。')
    }).catch(error => {
      nicknameFeedback(error.code === 'invalid-password-policy'
        ? '新密码至少 12 个字符。'
        : error.code === 'invalid-password' ? '当前密码不正确。' : '无法修改管理密码，请稍后重试。', true)
    }).finally(() => { submit.disabled = false })
  })
  ui['reset-sessions'].addEventListener('click', () => {
    for (const id of ['session-search', 'session-product-filter', 'session-state-filter']) ui[id].value = ''
    changeSessions()
  })
  ui['sessions-prev'].addEventListener('click', () => pageSessions(-1))
  ui['sessions-next'].addEventListener('click', () => pageSessions(1))
  ui['local-sessions-tab'].addEventListener('click', () => selectSessionTab(false))
  ui['remote-sessions-tab'].addEventListener('click', () => selectSessionTab(true))
  for (const tab of [ui['local-sessions-tab'], ui['remote-sessions-tab']]) tab.addEventListener('keydown', event => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    const remote = event.key === 'End' || (event.key !== 'Home' && tab === ui['local-sessions-tab'])
    selectSessionTab(remote).focus()
  })
  function disconnect() {
    token = ''
    autoAuth = false
    activeRequest?.abort()
    activeRequest = null
    clearTimeout(timer)
    lastSuccessAt = null
    snapshot = null
    nicknameDrafts.clear()
    void consoleAdmin.lock().catch(() => {})
    lockNicknames()
    participants.clear()
    Object.assign(local, blankSessionFilter())
    Object.assign(remote, blankSessionFilter())
    resetMessageFilters()
    updateBounds()
    cursors = [null]
    clearMessagePage()
    ui['auth-panel'].hidden = false
    ui['connection-controls'].hidden = true
    ui['refresh-button'].disabled = false
    ui.observation.hidden = true
    ui['message-detail'].hidden = true
    ui['connection-error'].hidden = true
    selectSessionTab(false)
    ui['remote-session-count'].textContent = '0'
    for (const id of ['session-list', 'remote-session-list', 'message-list', 'detail-content', 'delivery-counts', 'message-session-filter']) ui[id].replaceChildren()
    setConnection('idle', '已断开')
    ui['console-token'].focus()
  }
  ui['logout-button'].addEventListener('click', disconnect)
  ui['close-detail'].addEventListener('click', () => {
    const closedMessageId = selectedMessageId
    selectedMessageId = null
    detailSignature = null
    messageRenderSignature = null
    ui['message-detail'].hidden = true
    ui['detail-content'].replaceChildren()
    renderMessages()
    const trigger = [...ui['message-list'].querySelectorAll('[data-focus-key]')].find(button => button.dataset.focusKey === `details:${closedMessageId}`)
    trigger?.focus({ preventScroll: true })
  })

  consoleAdmin = createConsoleAdminClient({ Channel: window.BroadcastChannel ?? null, onChange: updateConsoleAdmin })
  void consoleAdmin.initialize().catch(() => updateConsoleAdmin({ locked: true, defaultPasswordInUse: null }))
  let adminStatusTimer
  let adminStatusActive = true
  const refreshAdminStatus = async () => {
    try { await consoleAdmin.refreshStatus() } catch { /* A failed status check cannot extend a grant. */ }
    if (adminStatusActive) adminStatusTimer = setTimeout(refreshAdminStatus, 30_000)
  }
  adminStatusTimer = setTimeout(refreshAdminStatus, 30_000)
  window.addEventListener('pagehide', () => {
    adminStatusActive = false
    clearTimeout(adminStatusTimer)
    consoleAdmin.close()
  }, { once: true })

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
