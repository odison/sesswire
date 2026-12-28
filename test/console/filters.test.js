import assert from 'node:assert/strict'
import test from 'node:test'
import { messageBounds, participantCode, sessionLabels, sharedMatches, targetProduct } from '../../src/console/filters.js'

test('date shortcuts follow the browser calendar including midnight and month boundaries', () => {
  const midnight = day => new Date(2026, 0, day).toISOString()
  const now = new Date(2026, 0, 1, 23, 59, 59)
  const range = preset => messageBounds({ preset }, now)
  assert.deepEqual(range('all'), { from: null, until: null })
  assert.deepEqual(range('today'), { from: midnight(1), until: midnight(2) })
  assert.deepEqual(range('yesterday'), { from: midnight(0), until: midnight(1) })
  assert.deepEqual(range('week'), { from: midnight(-5), until: midnight(2) })
  assert.deepEqual(range('month'), { from: midnight(-28), until: midnight(2) })
  now.setSeconds(60)
  assert.deepEqual(range('today'), { from: midnight(2), until: midnight(3) })
})

test('custom dates include the entire final local day and support one-sided ranges', () => {
  const range = (start, end) => messageBounds({ preset: 'custom', start, end })
  const from = new Date(2024, 1, 29).toISOString()
  const until = new Date(2024, 2, 1).toISOString()
  assert.deepEqual(range('2024-02-29', '2024-02-29'), { from, until })
  assert.deepEqual(range('2024-02-29', ''), { from, until: null })
  assert.deepEqual(range('', '2024-02-29'), { from: null, until })
  assert.equal(range('2025-02-29', ''), null)
  assert.equal(range('2026-02-01', '2026-01-30'), null)
})

test('local midnights account for short and long days', t => {
  const tz = process.env.TZ
  t.after(() => { if (tz === undefined) delete process.env.TZ; else process.env.TZ = tz })
  process.env.TZ = 'America/New_York'
  for (const [date, hours] of [['2026-03-08', 23], ['2026-11-01', 25]]) {
    const { from, until } = messageBounds({ preset: 'custom', start: date, end: date })
    assert.equal(Date.parse(until) - Date.parse(from), hours * 3600000)
  }
})

test('neighbor search combines public identity, product and effective reachability', () => {
  const peer = { name: '校对Ａ', product: 'claude', node: 'lab', qualifiedTarget: 'lab:@ABCDE', reachable: true, online: true }
  for (const query of ['lab', '校对a', '@abc', 'LAB:@ABCDE']) {
    assert.ok(sharedMatches(peer, { query, product: 'claude', state: 'online' }))
  }
  assert.equal(sharedMatches(peer, { product: 'codex' }), false)
  const lost = { ...peer, reachable: false }
  assert.ok(sharedMatches(lost, { state: 'unreachable' }))
  assert.equal(sharedMatches(lost, { state: 'online' }), false)
  assert.equal(sharedMatches(lost, { state: 'offline' }), false)
})

test('peer aliases distinguish the same shortcode in message labels and session choices', () => {
  assert.equal(participantCode({ shortcode: '@ABCDE' }), '@ABCDE')
  assert.equal(participantCode({ shortcode: '@ABCDE', node: 'lab' }), 'lab:@ABCDE')
})

test('session labels keep distinct names without repeating the product already shown by the client', () => {
  for (const [product, displayName] of [['Codex', 'Codex CLI'], ['Claude', 'Claude Code'], ['Copilot', 'GitHub Copilot CLI'], ['OpenCode', 'OpenCode'], ['Qoder', 'Qoder SDK']]) {
    assert.deepEqual(sessionLabels({ nickname: '开发', displayName }, product), ['开发', displayName])
    assert.deepEqual(sessionLabels({ displayName }, product), [displayName])
  }
  assert.deepEqual(sessionLabels({}, 'Claude'), ['Claude'])
  assert.deepEqual(sessionLabels({ nickname: '开发', displayName: '开发' }, 'Codex'), ['开发', 'Codex'])
  assert.deepEqual(sessionLabels({ displayName: 'Mac 审查' }, 'Claude'), ['Mac 审查', 'Claude'])
  assert.deepEqual(sessionLabels({ nickname: 'Codex' }, 'Codex'), ['Codex'])
})

test('recipient colors follow the resolved endpoint even when shortcodes collide', () => {
  const participants = new Map([['local', { product: 'codex' }], ['remote', { product: 'claude' }]])
  const deliveries = [{ recipientAddress: 'remote', recipientShortcode: '@ABCDE' }]
  assert.equal(targetProduct('lab:@ABCDE', deliveries, participants), 'claude')
  assert.equal(targetProduct('@abcde', deliveries, participants), 'claude')
  assert.equal(targetProduct('review', deliveries, participants), undefined)
  assert.equal(targetProduct('@ABCDE', deliveries, new Map()), undefined)
  assert.equal(targetProduct('@ABCDE', [...deliveries, ...deliveries], participants), undefined)
})
