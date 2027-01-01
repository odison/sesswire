import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import test from 'node:test'

class Element extends EventTarget {
  value = ''
  options = []
  children = []
  dataset = {}
  classList = { toggle() {} }
  setAttribute() {}
  querySelectorAll() { return [] }
  querySelector() { return new Element() }
  reset() { this.value = '' }
  replaceWith(node) { this.replacement = node }
  submit() { this.dispatchEvent(new Event('submit', { cancelable: true })) }
  contains() { return false }
  append(...children) { this.children.push(...children) }
  add(option) { this.options.push(option) }
  replaceChildren(...children) { this.options = this.children = children }
  scrollIntoView() {}
  focus() {}
  click() { this.dispatchEvent(new Event('click')) }
}

function snapshot({ beforeMessageId, filters }, shrunk) {
  const matched = { messages: shrunk ? 50 : 51, sessions: shrunk ? 20 : 21 }
  const start = beforeMessageId ? 50 : 0
  const messages = Array.from({ length: Math.min(50, matched.messages - start) },
    (_, i) => ({ id: 'm' + (start + i), createdAt: '2026-12-28T01:00:00Z', deliveries: [] }))
  const sessions = Array.from({ length: Math.min(20, matched.sessions - filters.sessionOffset) },
    (_, i) => ({ address: 's' + (filters.sessionOffset + i), product: 'codex', joined: true }))
  return {
    node: { id: 'local' }, messages, sessions, participants: [], remoteSessions: [], matched,
    counts: { messages: 51, sessions: 21, deliveries: {} }, hasMore: { messages: !shrunk && !start }
  }
}

const response = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body })

// Run the console module with controlled fetch completion and polling timers.
async function openConsole(t) {
  const ui = {}, buttons = [], requests = []
  const grants = new Set()
  let password = '9527'
  let grantNumber = 0
  globalThis.window = { location: { hash: '' }, addEventListener() {} }
  globalThis.document = {
    getElementById: id => ui[id] ??= Object.assign(new Element(), { hidden: id === 'connection-controls' }), querySelector: () => new Element(),
    createDocumentFragment: () => new Element(), createTextNode: String,
    createElement(tag) {
      const element = new Element()
      if (tag === 'button') buttons.push(element)
      return element
    }
  }
  globalThis.Option = class { constructor(text, value) { this.text = text; this.value = value } }
  t.after(() => { delete globalThis.window; delete globalThis.document; delete globalThis.Option })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.mock.method(globalThis, 'fetch', (url, { body, signal, headers }) => {
    if (String(url).startsWith('/v1/console/admin/')) {
      const page = JSON.parse(body)
      const route = String(url).slice('/v1/console/admin/'.length)
      const grant = headers?.['X-Sesswire-Console-Session']
      if (route === 'status') return Promise.resolve(response(200, {
        locked: !grants.has(grant), defaultPasswordInUse: password === '9527',
        ...(grants.has(grant) ? { expiresInSeconds: 600 } : {})
      }))
      if (route === 'unlock') {
        if (page.password !== password) return Promise.resolve(response(401, { error: 'invalid-password' }))
        const session = 's'.repeat(42) + (++grantNumber)
        grants.add(session)
        return Promise.resolve(response(200, { session, expiresInSeconds: 600 }))
      }
      if (route === 'lock') {
        grants.delete(grant)
        return Promise.resolve(response(200, { locked: true }))
      }
      if (route === 'password/change') {
        if (!grants.has(grant) || page.currentPassword !== password) return Promise.resolve(response(401, { error: 'invalid-password' }))
        password = page.newPassword
        grants.clear()
        return Promise.resolve(response(200, { changed: true, defaultPasswordInUse: false }))
      }
    }
    const { promise, resolve } = Promise.withResolvers()
    const page = JSON.parse(body)
    requests.push({ ...page, url, signal, headers, async respond(status, data = {}) {
      resolve({ ok: status === 200, status, json: async () => data })
      if (url === '/v1/admin/session/rename' && status === 401) grants.clear()
      await setImmediate()
    }, async reply(shrunk = false) {
      resolve({ ok: shrunk !== null, json: async () => snapshot(page, shrunk) })
      await setImmediate()
    } })
    return promise
  })
  await import('../../src/console/app.js?case=' + encodeURIComponent(t.name))
  ui['message-state-filter'].value = 'pending'
  ui['session-state-filter'].value = 'joined'
  return { ui, buttons, request(ms = 0) {
    t.mock.timers.tick(ms)
    assert.equal(requests.length, 1)
    return requests.shift()
  } }
}

async function unlock(ui, value = '9527') {
  ui['nickname-unlock-button'].click()
  ui['console-admin-password'].value = value
  ui['nickname-unlock-form'].submit()
  await setImmediate()
}

async function reconnect({ ui, request }) {
  ui['console-token'].value = 'next-observer'
  ui['auth-form'].submit()
  await request().reply()
}

test('automatic console connection exposes disconnect and discards an unfinished unlock', async t => {
  const { ui, request } = await openConsole(t)
  await request().reply()
  assert.equal(ui['connection-controls'].hidden, false)
  assert.match(ui['console-password-warning'].textContent, /9527/)
  ui['nickname-unlock-button'].click()
  ui['console-admin-password'].value = 'unfinished'
  ui['logout-button'].click()
  assert.equal(ui['console-admin-password'].value, '')
  assert.equal(ui['nickname-unlock-form'].hidden, true)
})

for (const reason of ['disconnect', 401, 403]) {
  test('nickname access ends on ' + reason + ' and is not inherited on reconnect', async t => {
    const page = await openConsole(t)
    const { ui, buttons, request } = page
    await request().reply()
    await unlock(ui)
    if (reason === 'disconnect') ui['logout-button'].click()
    else await request(3000).respond(reason)
    assert.equal(ui['nickname-unlock-button'].textContent, '解锁改名')
    assert.equal(ui['nickname-feedback'].hidden, true)
    assert.equal(ui.observation.hidden, true)
    await reconnect(page)
    buttons.findLast(button => button.textContent === '编辑昵称').click()
    assert.equal(ui['nickname-unlock-form'].hidden, false)
  })
}

for (const status of [200, 401, 500]) {
  test('late nickname response ' + status + ' cannot affect a new unlock with the same token', async t => {
    const page = await openConsole(t)
    const { ui, buttons, request } = page
    await request().reply()
    await unlock(ui)
    const edit = buttons.find(button => button.textContent === '编辑昵称')
    edit.click()
    edit.replacement.submit()
    const pending = request()
    assert.equal(pending.url, '/v1/admin/session/rename')
    assert.equal(pending.headers['X-Sesswire-Console-Session']?.length, 43)
    assert.equal(pending.headers.authorization, undefined)
    ui['logout-button'].click()
    await reconnect(page)
    await unlock(ui)
    const feedback = ui['nickname-feedback'].textContent
    // Simulate a response that has already arrived despite client-side cancellation.
    await pending.respond(status, { nickname: 'previous' })
    assert.equal(ui['nickname-feedback'].textContent, feedback)
    assert.equal(ui['nickname-unlock-button'].textContent, '锁定管理')
    assert.equal(ui['nickname-unlock-form'].hidden, true)
    assert.equal(pending.signal.aborted, true)
  })
}

test('polls and saving one nickname keep the other editor on its own session', async t => {
  const { ui, buttons, request } = await openConsole(t)
  await request().reply()
    await unlock(ui)
  const [a, b] = buttons.filter(button => button.textContent === '编辑昵称')
  a.click()
  b.click()
  const first = a.replacement, second = b.replacement
  first.children[0].value = '甲'
  second.children[0].value = '乙'
  const list = ui['session-list']
  const original = list.children
  await request(3000).reply()
  assert.equal(list.children === original, true, 'poll detached the focused editor')
  first.submit()
  const save = request()
  assert.equal(save.address, 's0')
  assert.equal(save.nickname, '甲')
  await save.respond(200, { nickname: '甲' })
  const refresh = request()
  const updated = snapshot(refresh, false)
  updated.sessions[0].nickname = '甲'
  updated.sessions.reverse()
  await refresh.respond(200, updated)
  assert.equal(first.replacement === a, true)
  assert.equal(list.children.at(-2) === original[1], true, 'draft must follow its address')
  second.submit()
  const next = request()
  assert.equal(next.address, 's1')
  assert.equal(next.nickname, '乙')
  await next.respond(400, { error: 'invalid-name' })
  assert.equal(second.replacement, undefined)
  assert.equal(second.children[0].value, '乙')
  assert.equal(ui['nickname-feedback'].hidden, false)
})

test('exiting nickname mode discards draft editors even on the remote tab', async t => {
  const { ui, buttons, request } = await openConsole(t)
  await request().reply()
  await unlock(ui)
  const old = buttons.find(button => button.textContent === '编辑昵称')
  old.click()
  ui['remote-sessions-tab'].click()
  ui['nickname-unlock-button'].click()
  await setImmediate()
  ui['local-sessions-tab'].click()
  const fresh = buttons.findLast(button => button.textContent === '编辑昵称')
  fresh.click()
  assert.equal(ui['nickname-unlock-form'].hidden, false)
  await unlock(ui)
  old.replacement.submit()
  await request(3000).reply()
})

test('password unlock rejects invalid passwords and expired grants preserve drafts for re-unlock', async t => {
  const { ui, request } = await openConsole(t)
  await request().reply()
  await unlock(ui, 'invalid-admin')
  assert.equal(ui['nickname-feedback'].textContent, '管理密码不正确。')
  assert.equal(ui['nickname-unlock-button'].textContent, '解锁改名')
  await unlock(ui)

  const [firstCard, secondCard] = ui['session-list'].children.slice(0, 2)
  const first = firstCard.children[5], second = secondCard.children[5]
  first.click()
  second.click()
  first.replacement.children[0].value = '保留草稿A'
  first.replacement.children[0].dispatchEvent(new Event('input'))
  second.replacement.children[0].value = '保留草稿B'
  second.replacement.children[0].dispatchEvent(new Event('input'))
  first.replacement.submit()
  const failedSave = request()
  assert.equal(failedSave.address, 's0')
  await failedSave.respond(401)

  assert.equal(ui['nickname-feedback'].textContent, '管理授权已失效，请重新解锁。未保存草稿已保留。')
  assert.equal(ui['nickname-unlock-form'].hidden, false)
  assert.equal(ui['nickname-unlock-button'].textContent, '解锁改名')
  await unlock(ui)
  await request(3000).reply()

  const [restoredFirstCard, restoredSecondCard] = ui['session-list'].children.slice(0, 2)
  const restoredFirst = restoredFirstCard.children[5], restoredSecond = restoredSecondCard.children[5]
  restoredFirst.click()
  restoredSecond.click()
  assert.equal(restoredFirst.replacement.children[0].value, '保留草稿A')
  assert.equal(restoredSecond.replacement.children[0].value, '保留草稿B')

  ui['nickname-unlock-button'].click()
  await setImmediate()
  await unlock(ui)
  await request(3000).reply()
  const firstAfterExit = ui['session-list'].children[0].children[5]
  firstAfterExit.click()
  assert.equal(firstAfterExit.replacement.children[0].value, '')
})

test('password change clears the grant and updates the visible default-password warning', async t => {
  const { ui, request } = await openConsole(t)
  await request().reply()
  await unlock(ui)
  assert.equal(ui['console-password-change-form'].hidden, false)
  ui['console-current-password'].value = '9527'
  ui['console-new-password'].value = 'my-private-passphrase'
  ui['console-confirm-password'].value = 'my-private-passphrase'
  ui['console-password-change-form'].submit()
  await setImmediate()
  assert.equal(ui['nickname-unlock-button'].textContent, '解锁改名')
  assert.equal(ui['console-password-change-form'].hidden, true)
  assert.match(ui['console-password-warning'].textContent, /管理密码已修改/)
  assert.equal(ui['nickname-feedback'].textContent, '管理密码已修改，所有控制台页面均已锁定。')
})

for (const [next, previous] of [['load-older-messages', 'newer-messages'], ['sessions-next', 'sessions-prev']]) {
  test(previous + ' cannot invalidate polling while the first page reloads after the last row disappears', async t => {
    const { ui, request } = await openConsole(t)
    await request().reply()
    assert.equal(ui[next].hidden, false)
    ui[next].click()
    const page = request()
    assert.equal(page.beforeMessageId, next === 'load-older-messages' ? 'm49' : null)
    assert.equal(page.filters.sessionOffset, next === 'sessions-next' ? 20 : 0)
    await page.reply()
    assert.equal(ui[previous].hidden, false)
    await request(3000).reply(true)
    const home = request()
    const hidden = ui[previous].hidden
    ui[previous].click() // A click already queued before the button disappeared.
    await home.reply(null) // The first request back to page one fails.
    for (let i = 0; i < 2; i++) {
      const poll = request(3000)
      assert.equal(poll.beforeMessageId, null)
      assert.equal(poll.filters.sessionOffset, 0)
      await poll.reply(true)
    }
    assert.equal(hidden, true)
    assert.equal(ui[previous].hidden, true)
    assert.equal(ui['connection-error'].hidden, true)
  })
}

test('one poll can reset both last pages without dropping the open message detail', async t => {
  const { ui, buttons, request } = await openConsole(t)
  await request().reply()
  ui['sessions-next'].click()
  ui['load-older-messages'].click()
  await request().reply()
  buttons.find(button => button.dataset.focusKey === 'details:m50').click()
  const selected = request()
  assert.equal(selected.messageId, 'm50')
  await selected.reply(true)
  const home = request()
  assert.equal(home.beforeMessageId, null)
  assert.equal(home.filters.sessionOffset, 0)
  assert.equal(home.messageId, 'm50')
  assert.equal(ui['message-detail'].hidden, false)
  assert.equal(ui['sessions-prev'].hidden, true)
  assert.equal(ui['newer-messages'].hidden, true)
  await home.reply(true)
})
