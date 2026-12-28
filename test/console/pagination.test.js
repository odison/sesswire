import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import test from 'node:test'

class Element extends EventTarget {
  value = ''
  options = []
  dataset = {}
  contains() { return false }
  append() {}
  add(option) { this.options.push(option) }
  replaceChildren(...children) { this.options = children }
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

// Run the console module with controlled fetch completion and polling timers.
async function openConsole(t) {
  const ui = {}, buttons = [], requests = []
  globalThis.window = { location: { hash: '' } }
  globalThis.document = {
    getElementById: id => ui[id] ??= new Element(), querySelector: () => new Element(),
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
  t.mock.method(globalThis, 'fetch', (_, { body }) => {
    const { promise, resolve } = Promise.withResolvers()
    const page = JSON.parse(body)
    requests.push({ ...page, async reply(shrunk = false) {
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
