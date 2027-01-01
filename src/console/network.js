import { createPairingInvite, parsePairingInvite } from './pairing-invite.js'
import { createConsoleAdminClient } from './admin-session.js'

(() => {
  const byId = id => document.getElementById(id)
  const endpoint = form => ({ host: form.elements.host.value.trim(), port: Number(form.elements.port.value) })
  const time = value => new Date(value).toLocaleString('zh-CN', { hour12: false })
  const seconds = value => Math.max(0, Math.ceil((Date.parse(value) - Date.now()) / 1000))
  const pending = new Map()
  const peers = new Map()
  const localDirectory = new Map()
  let session, expiresAt, poll, noticeTimer, request, view, feedbackField
  let consoleAdmin
  let changing = false
  let remoteDirectorySignature = ''

  function feedback(message, failed = false, field = null) {
    clearTimeout(noticeTimer)
    feedbackField = field
    const box = byId('feedback')
    box.textContent = message
    box.hidden = !message
    box.classList.toggle('error-banner', failed)
    if (message && !failed) noticeTimer = setTimeout(() => { box.hidden = true }, 5000)
  }

  const hasManagement = () => !!session || !!consoleAdmin?.session

  function renderManagement() {
    const unlocked = hasManagement()
    byId('controls').hidden = !unlocked
    byId('admin-unlock-form').hidden = !!consoleAdmin?.session
    byId('network').disabled = !unlocked
    byId('expires').textContent = session ? `授权至 ${time(expiresAt)}` : consoleAdmin?.session ? '10 分钟无操作后锁定' : ''
  }

  function setManagement(grant) {
    session = grant?.session
    expiresAt = grant?.expiresAt
    renderManagement()
    if (!hasManagement() && view) {
      // Drop any cached approval forms together with the management grant.
      view = { ...view, pendingCount: view.pendingCount ?? view.pending.length, pending: [] }
      clearImportedInvite()
      showInvite('')
      renderRequests()
    }
  }

  function updateConsoleAdmin(status) {
    byId('console-password-change-form').hidden = status.locked !== false
    byId('admin-unlock-form').hidden = status.locked === false
    if (status.locked !== false) byId('console-password-change-form').reset()
    byId('console-password-warning').textContent = status.defaultPasswordInUse === true
      ? '默认密码 9527 仍在使用。同机任何能打开控制台的浏览器都可解锁，直到你主动修改。'
      : status.defaultPasswordInUse === false
        ? '管理密码仅保存在本机。忘记后可运行 sesswire console password reset 恢复为 9527。'
        : '管理密码状态不可用，网页管理保持锁定。可运行 sesswire console password reset 恢复。'
    renderManagement()
    if (!hasManagement() && view) {
      view = { ...view, pendingCount: view.pendingCount ?? view.pending.length, pending: [] }
      clearImportedInvite()
      showInvite('')
      renderRequests()
    }
  }

  function readOnly(message) {
    request?.abort()
    request = null
    changing = false
    setManagement(null)
    feedback(message)
    void run()
  }

  async function post(action, args, signal) {
    const headers = { 'content-type': 'application/json' }
    if (action !== 'exchange' && consoleAdmin?.session) headers['X-Sesswire-Console-Session'] = consoleAdmin.session
    else if (session) headers.authorization = 'Bearer ' + session
    const response = await fetch('/v1/network/' + action, {
      method: 'POST', headers, body: JSON.stringify(args), signal,
      credentials: 'same-origin', mode: 'same-origin', cache: 'no-store', redirect: 'error'
    })
    if (response.status === 401) throw new Error('unauthorized')
    const result = await response.json()
    if (!response.ok) throw new Error(result.error || 'request-failed')
    return result
  }

  function showInvite(text) {
    const field = byId('invite-text')
    if (field.value !== text) field.value = text
    byId('invite-output').hidden = byId('invite-copy').hidden = !text
    byId('invite-create').hidden = !!text
  }

  function renderInvite() {
    const { host, port, nodeId, fingerprint, inviteUntil } = view
    if (!hasManagement() || !view.listening || !inviteUntil || !seconds(inviteUntil)) return showInvite('')
    try {
      showInvite(createPairingInvite({ host, port, nodeId, fingerprint, expiresAt: inviteUntil }))
    } catch (error) {
      showInvite('')
      feedback(describe(error.code), true)
    }
  }

  function clearImportedInvite() {
    byId('invite-import-text').value = ''
    byId('invite-preview').hidden = true
    byId('invite-preview').open = false
    for (const id of ['invite-address', 'invite-node', 'invite-key']) byId(id).textContent = ''
  }

  function tick() {
    if (session && !seconds(expiresAt)) {
      const expired = session
      session = null
      void fetch('/v1/network/logout', { method: 'POST', headers: { authorization: 'Bearer ' + expired, 'content-type': 'application/json' },
        body: '{}', credentials: 'same-origin', mode: 'same-origin', cache: 'no-store', redirect: 'error' }).catch(() => {})
      renderManagement()
      if (!hasManagement()) readOnly('管理授权已到期，页面仍可查看。')
      return
    }
    if (!view) return
    const left = view.inviteUntil && seconds(view.inviteUntil)
    byId('invite-time').hidden = !left
    byId('invite-time').textContent = left ? `接收中 · ${left} 秒` : ''
    if (!left && byId('invite-text').value) showInvite('')
    for (const item of view.pending) {
      const card = pending.get(item.requestId)
      const remaining = seconds(item.expiresAt)
      card.querySelector('[data-time]').textContent = remaining ? `剩余 ${remaining} 秒` : '请求已过期'
      card.querySelector('[type=submit]').disabled = card.querySelector('[data-retry]').disabled = !remaining
    }
  }

  // Bind the confirmation to this exact request. A fresh request always gets
  // its own unchecked box, even when the IP and node ID look familiar.
  function requestCard(card, item) {
    const form = card.querySelector('form')
    const reject = card.querySelector('[data-reject]')
    const label = card.querySelector('.trusted')
    const { requestId } = item
    card.querySelector('h3').textContent = `${item.direction === 'inbound' ? '来自' : '发往'} ${item.host}:${item.port}`
    form.hidden = item.confirmed
    card.querySelector('[data-wait]').hidden = !item.confirmed
    card.querySelector('[data-retry]').onclick = () => run('confirm', { requestId, alias: item.alias })
    label.textContent = item.confirmed ? `已确认「${item.alias}」，等待对方确认` : ''
    form.onsubmit = event => {
      event.preventDefault()
      run('confirm', { requestId, alias: form.elements.alias.value.trim() })
    }
    reject.textContent = item.direction === 'outbound' || item.confirmed ? '取消配对' : '拒绝配对'
    reject.onclick = () => run('reject', { requestId })
  }

  function peerCard(card, peer) {
    const form = card.querySelector('form')
    const { nodeId } = peer
    card.querySelector('h3').textContent = peer.alias
    card.querySelector('[data-seen]').textContent = peer.lastSeenAt ? `上次验证成功 ${time(peer.lastSeenAt)}` : '暂无连接验证记录'
    card.querySelector('[data-paired]').textContent = time(peer.pairedAt)
    const address = card.querySelector('[data-address]')
    const saved = `${peer.host}:${peer.port}`
    if (address.textContent !== saved) {
      address.textContent = saved
      form.elements.host.value = peer.host
      form.elements.port.value = peer.port
    }
    form.querySelector('button').disabled = !view.listening
    form.onsubmit = event => {
      event.preventDefault()
      run('probe', { nodeId, ...endpoint(form) })
    }
    card.querySelector('[data-revoke]').onclick = () => {
      if (window.confirm(`从本机撤销对「${peer.alias}」的信任？对方也需移除本机后，才能重新配对。`)) run('revoke', { nodeId })
    }
  }

  // Polling must not replace a form while the user is typing or checking keys.
  function reconcile(records, items, list, template, render) {
    const stale = new Set(records.keys())
    for (const item of items) {
      const id = item.requestId ?? item.nodeId
      stale.delete(id)
      let card = records.get(id)
      if (!card || card.querySelector('[data-key]').textContent !== item.fingerprint || card.querySelector('[data-node]').textContent !== item.nodeId) {
        card?.remove()
        card = byId(template).content.firstElementChild.cloneNode(true)
        card.querySelector('[data-node]').textContent = item.nodeId
        card.querySelector('[data-key]').textContent = item.fingerprint
        records.set(id, card)
        byId(list).append(card)
      }
      render(card, item)
    }
    for (const id of stale) {
      records.get(id).remove()
      records.delete(id)
    }
  }

  function describe(code) {
    const messages = {
      'network-disabled': '请先在本机启用局域网。',
      'network-bind-failed': '监听失败，请检查网卡地址和端口是否被占用。',
      'network-identity-unavailable': '无法读取本机网络身份，请检查本机身份文件。',
      'network-store-unavailable': '无法访问本机网络设置。',
      'network-busy': '正在更新网络设置，请稍后重试。',
      'invalid-endpoint': '请使用局域网 IPv4 地址或 127.0.0.1，端口范围为 1024–65535。',
      'invalid-name': '请输入有效的节点别名，例如 lab。',
      'alias-in-use': '该别名已被使用，请更换别名。',
      'peer-unreachable': '无法连接对方，请核对地址和端口，并确认两端已开启局域网。',
      'peer-identity-mismatch': '对方身份与保存的记录不一致，已停止连接。请在对方机器上核对节点 ID 和指纹。',
      'peer-not-trusted': '对方未信任本机，请核对两台机器的信任关系。',
      'peer-already-known': '该节点已有配对记录，请检查两端的请求和邻居列表。',
      'peer-not-found': '本机未找到此邻居。',
      'session-not-found': '本机未找到这个会话。',
      'session-not-joined': '只有已加入的会话才能共享。',
      'name-in-use': '这个公开名称已经被本机或邻居占用，请更换名称。',
      'invalid-sharing': '共享设置无效，请重试。',
      'invalid-invite': '邀请格式或地址无效。请粘贴完整的局域网邀请，包括第一行 SESSWIRE-PAIR/1。',
      'invite-expired': '邀请已过期，请让对方重新生成邀请。',
      'invite-closed': '对方尚未生成邀请，或邀请已用完或过期。请检查待配对请求，必要时重新生成邀请。',
      'request-expired': '请求已失效，请重新配对。'
    }
    return Object.hasOwn(messages, code) ? messages[code] : `操作未完成，请核对当前状态后重试。${/^[a-z-]+$/.test(code) ? `（${code}）` : ''}`
  }

  function directoryCard(card, item) {
    const form = card
    const shared = form.querySelector('[data-shared]')
    const name = form.querySelector('[data-name]')
    const target = form.querySelector('[data-target]')
    const nickname = form.querySelector('[data-nickname]')
    const product = form.querySelector('[data-product]')
    const online = form.querySelector('[data-online]')
    target.textContent = item.shortcode
    nickname.textContent = item.nickname ?? ''
    nickname.hidden = !item.nickname
    product.textContent = item.product
    online.textContent = item.online ? '在线' : '离线'
    online.dataset.state = item.online ? 'online' : 'offline'
    if (document.activeElement !== name) name.value = item.name ?? ''
    shared.checked = !!item.shared
    shared.onchange = () => {
      void saveShare(item, shared.checked, name.value.trim())
    }
    form.onsubmit = event => {
      event.preventDefault()
      void saveShare(item, shared.checked, name.value.trim())
    }
  }

  async function saveShare(item, shared, name) {
    const card = localDirectory.get(item.address)
    const error = card?.querySelector('[data-error]')
    if (error) error.hidden = true
    await run('share', { address: item.address, shared, name: shared ? (name || null) : null })
  }

  function renderDirectory(next) {
    const local = Array.isArray(next.localSessions) ? next.localSessions : []
    const remote = Array.isArray(next.remoteSessions) ? next.remoteSessions : []
    const signature = JSON.stringify(remote)
    const localList = byId('local-directory')
    const remoteList = byId('remote-directory')
    const stale = new Set(localDirectory.keys())
    for (const item of local) {
      stale.delete(item.address)
      let card = localDirectory.get(item.address)
      if (!card) {
        card = byId('local-directory-template').content.firstElementChild.cloneNode(true)
        localDirectory.set(item.address, card)
        localList.append(card)
      }
      directoryCard(card, item)
    }
    for (const address of stale) { localDirectory.get(address).remove(); localDirectory.delete(address) }
    byId('local-directory-empty').hidden = local.length > 0

    if (signature !== remoteDirectorySignature) {
      remoteDirectorySignature = signature
      remoteList.replaceChildren(...remote.map(item => {
        const card = byId('remote-directory-template').content.firstElementChild.cloneNode(true)
        card.querySelector('[data-target]').textContent = item.qualifiedTarget ?? item.target ?? item.shortcode
        card.querySelector('[data-node]').textContent = item.node ? `节点 ${item.node}` : '未知节点'
        card.querySelector('[data-product]').textContent = item.product
        const online = card.querySelector('[data-online]')
        online.textContent = item.reachable ? (item.online ? '在线' : '已连接 · 离线') : '目录过期'
        online.dataset.state = item.reachable ? (item.online ? 'online' : 'offline') : 'failed'
        card.querySelector('[data-meta]').textContent = item.name
          ? `公开名称 ${item.name}${item.nameConflict ? ' · 名称冲突，请使用上方地址' : ''}`
          : '未设置公开名称'
        return card
      }))
      byId('remote-directory-empty').hidden = remote.length > 0
    }
  }

  function renderRequests() {
    const count = view.pendingCount ?? view.pending.length
    byId('requests').hidden = !count
    byId('pending-count').textContent = count
    byId('pending-hint').textContent = hasManagement()
      ? '请在对方电脑的「本机节点」逐项核对下方节点 ID 和完整公钥指纹。双方都确认后才会建立信任。'
      : '请解锁管理以查看和处理配对请求。'
    reconcile(pending, view.pending, 'pending-list', 'request-template', requestCard)
  }

  function render(next) {
    const previous = view
    view = next
    const { listening, enabled, host, port, interfaces } = view
    const state = byId('state')
    state.textContent = listening ? '正在监听' : enabled ? '监听失败' : '局域网已关闭'
    state.dataset.state = listening ? 'online' : enabled ? 'failed' : 'offline'
    byId('address').hidden = !listening
    byId('address').textContent = `${host}:${port}`
    byId('listen-error').hidden = !view.error
    byId('listen-error').textContent = view.error ? describe(view.error) : ''
    byId('node-id').textContent = view.nodeId
    byId('fingerprint').textContent = view.fingerprint || '启用后显示'
    byId('enable').hidden = listening
    byId('disable').hidden = !enabled
    byId('pair-controls').disabled = !listening
    const select = byId('interface')
    if (JSON.stringify(interfaces) !== JSON.stringify(previous?.interfaces) || previous?.host !== host) {
      const chosen = select.value || host
      select.replaceChildren(new Option('选择本机地址', ''), ...interfaces.map(item =>
        new Option(`${item.host} · ${item.host === '127.0.0.1' ? '仅本机测试' : item.name}`, item.host)))
      if (interfaces.some(item => item.host === chosen)) select.value = chosen
    }
    if (!previous || previous.port !== port) byId('enable').elements.port.value = port || 43130
    renderInvite()
    renderRequests()
    byId('empty').hidden = !!view.peers.length
    byId('peer-hint').hidden = !view.peers.length
    byId('peer-count').textContent = view.peers.length
    reconcile(peers, view.peers, 'peer-list', 'peer-template', peerCard)
    renderDirectory(view)
    if (previous && view.peers.some(item => !previous.peers.some(peer => peer.nodeId === item.nodeId))) {
      feedback('配对完成。可在已信任的邻居中检查连接。')
    }
    byId('network').hidden = false
    byId('offline').hidden = true
    byId('locked').hidden = true
    tick()
  }

  // A router restart or an expired cookie invalidates the read-only session.
  // Renew it once on the same origin. Never replay a management operation.
  async function status(signal) {
    try { return await post('status', {}, signal) }
    catch (error) {
      if (session || error.message !== 'unauthorized') throw error
      const page = await fetch('/console/network', {
        credentials: 'same-origin', mode: 'same-origin', cache: 'no-store', redirect: 'error', signal
      })
      if (!page.ok) throw new Error('request-failed')
      await page.body?.cancel()
      return post('status', {}, signal)
    }
  }

  // A write supersedes any in-flight poll. An older response must not replace
  // a newer snapshot or restore controls after logout.
  async function run(action = 'status', args = {}) {
    if (changing || (action !== 'status' && !hasManagement())) return
    const submittedInvite = action === 'pair' && args.expectedNodeId ? imported.value : null
    clearTimeout(poll)
    request?.abort()
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 10000)
    request = controller
    changing = action !== 'status'
    if (changing) feedback('正在处理…')
    try {
      const result = changing ? await post(action, args, controller.signal) : await status(controller.signal)
      if (controller !== request) return
      if (changing) feedback('')
      render(result)
      if (action === 'pair') {
        if (submittedInvite !== null && imported.value === submittedInvite) clearImportedInvite()
        feedback('请求已发送。请在下方「待配对」核对对方身份，并在两台电脑上分别确认。')
      }
      if (action === 'probe') feedback('连接成功，已验证对方身份并确认地址。')
      if (action === 'revoke') feedback('本机已撤销信任。')
      if (action === 'reject') feedback('本机已取消配对请求。')
      if (action === 'share') feedback(args.shared ? `已共享 ${args.address ? '会话' : '名片'}，邻居将在下一次同步后看到。` : '已停止共享会话。')
      if (action === 'sync') feedback('目录同步完成。')
    } catch (error) {
      if (controller !== request) return
      if (error.message === 'unauthorized') {
        if (session) readOnly('管理授权已失效，页面仍可查看。')
        else {
          void consoleAdmin?.refreshStatus().catch(() => {})
          byId('locked').hidden = false
          byId('network').hidden = byId('offline').hidden = true
        }
      } else if (submittedInvite !== null) {
        const message = error.message === 'peer-identity-mismatch'
          ? '对方身份与邀请不符，未发送请求。请在对方电脑上核对节点 ID 和指纹，确认后重新复制邀请。'
          : describe(error.message)
        feedback(imported.value === submittedInvite ? message : '上一条邀请未能配对。' + message, true, imported)
      } else if (changing) feedback(describe(error.message), true)
      else byId('offline').hidden = false
    } finally {
      clearTimeout(timeout)
      if (controller === request) {
        request = null
        changing = false
        if (byId('locked').hidden) poll = setTimeout(run, 2000)
      }
    }
  }

  for (const action of ['enable', 'pair']) {
    byId(action).onsubmit = event => {
      event.preventDefault()
      run(action, endpoint(event.currentTarget))
    }
  }
  byId('disable').onclick = () => {
    if (window.confirm('关闭局域网会中止配对和连接检查，已保存的邻居会保留。确认关闭？')) run('disable')
  }
  byId('invite-create').onclick = () => run('invite')
  byId('invite-copy').onclick = async () => {
    const field = byId('invite-text')
    const text = field.value
    if (!text || !seconds(view.inviteUntil)) return feedback(describe('invite-expired'), true)
    try {
      await navigator.clipboard.writeText(text)
      if (field.value === text) feedback('邀请已复制。请在另一台电脑的「收到邀请」中粘贴。')
    } catch {
      if (field.value !== text) return
      field.focus()
      field.select()
      feedback('浏览器无法自动复制，已选中邀请。请按 Ctrl+C 或 ⌘C 手动复制。')
    }
  }
  const imported = byId('invite-import-text')
  imported.oninput = () => {
    if (feedbackField === imported) feedback('')
    const preview = byId('invite-preview')
    preview.hidden = true
    try {
      const { host, port, nodeId, fingerprint } = parsePairingInvite(imported.value)
      byId('invite-address').textContent = host + ':' + port
      byId('invite-node').textContent = nodeId
      byId('invite-key').textContent = fingerprint
      preview.hidden = false
    } catch { /* Wait for the user to finish pasting before reporting an error. */ }
  }
  byId('invite-form').onsubmit = event => {
    event.preventDefault()
    // Recheck the expiry and pin the identity from this exact paste. Manual
    // pairing has its own form and never reuses or overrides these fields.
    try {
      const { host, port, nodeId, fingerprint } = parsePairingInvite(imported.value)
      run('pair', { host, port, expectedNodeId: nodeId, expectedFingerprint: fingerprint })
    } catch (error) {
      byId('invite-preview').hidden = true
      feedback(describe(error.code), true, imported)
    }
  }
  byId('sync').onclick = () => run('sync')
  byId('logout').onclick = () => {
    const ticket = session
    session = null
    if (ticket) void fetch('/v1/network/logout', { method: 'POST', headers: { authorization: 'Bearer ' + ticket, 'content-type': 'application/json' },
      body: '{}', credentials: 'same-origin', mode: 'same-origin', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(5000) }).catch(() => {})
    void consoleAdmin.lock().finally(() => readOnly('已锁定管理。网络状态仍可查看。'))
  }

  async function exchangeTicket(ticket) {
    const grant = await post('exchange', { ticket }, AbortSignal.timeout(5000))
    setManagement(grant)
    byId('locked').hidden = true
  }

  byId('admin-unlock-form').onsubmit = async event => {
    event.preventDefault()
    if (changing || hasManagement()) return
    const input = byId('console-admin-password')
    const password = input.value
    input.value = ''
    if (!password) return
    changing = true
    clearTimeout(poll)
    request?.abort()
    request = null
    const submit = event.currentTarget.querySelector('button[type="submit"]')
    submit.disabled = true
    feedback('正在验证本机管理密码…')
    try {
      await consoleAdmin.unlock(password)
      feedback('管理操作已解锁。')
    } catch (error) {
      const message = error.code === 'invalid-password' ? '管理密码不正确。'
        : error.code === 'console-auth-cooldown' ? `尝试次数过多，请 ${error.retryAfterSeconds ?? '稍后'} 秒后重试。`
          : error.code === 'console-auth-unavailable' ? '本机密码状态不可用，请使用 CLI 重置后再试。'
            : '无法解锁管理，请稍后重试。'
      feedback(message, true)
      input.focus()
    } finally {
      changing = false
      submit.disabled = false
      void run()
    }
  }

  byId('console-password-change-cancel').onclick = () => {
    byId('console-password-change-form').reset()
    byId('console-password-change-form').hidden = true
  }
  byId('console-password-change-form').onsubmit = async event => {
    event.preventDefault()
    const form = event.currentTarget
    const current = byId('console-current-password').value
    const next = byId('console-new-password').value
    const confirm = byId('console-confirm-password').value
    if (next !== confirm) return feedback('两次输入的新密码不一致。', true)
    const submit = event.currentTarget.querySelector('button[type="submit"]')
    submit.disabled = true
    try {
      await consoleAdmin.changePassword(current, next)
      session = null
      expiresAt = null
      renderManagement()
      form.reset()
      feedback('管理密码已修改，所有控制台页面均已锁定。')
    } catch (error) {
      feedback(error.code === 'invalid-password-policy' ? '新密码至少 12 个字符。'
        : error.code === 'invalid-password' ? '当前密码不正确。' : '无法修改管理密码，请稍后重试。', true)
    } finally { submit.disabled = false }
  }

  async function open() {
    consoleAdmin = createConsoleAdminClient({ Channel: window.BroadcastChannel ?? null, onChange: updateConsoleAdmin })
    await consoleAdmin.initialize().catch(() => updateConsoleAdmin({ locked: true, defaultPasswordInUse: null }))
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
    const ticket = location.hash ? new URLSearchParams(location.hash.slice(1)).get('ticket') : null
    if (location.hash) history.replaceState(null, '', location.pathname)
    if (ticket) {
      try { await exchangeTicket(ticket) }
      catch { feedback('管理链接已失效，仍可查看网络状态。', true) }
    }
    if (!session) setManagement(null)
    setInterval(tick, 1000)
    await run()
  }
  void open()
})()
