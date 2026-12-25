import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { canonicalTarget, normalizePart, parseTarget } from '../../src/core/addressing.js'
import { Router } from '../../src/core/router.js'
import { Store } from '../../src/core/store.js'

test('target parser keeps shortcodes exact and normalizes scoped logical names', () => {
  assert.deepEqual(parseTarget('@ab2cd'), { kind: 'shortcode', code: '@AB2CD' })
  assert.deepEqual(parseTarget('ＰＲＯＪＥＣＴ/ＴＯＴＡＬ'), { kind: 'name', scope: 'project', name: 'total' })
  assert.equal(canonicalTarget(parseTarget('project/Total')), 'project/total')
  assert.equal(normalizePart('ÉQUIPE'), 'équipe')
  for (const value of ['', '@AB1CD', 'a b', '/name', 'scope/', 'one/two/three', 'a'.repeat(65), 'a\u0000b']) assert.throws(() => parseTarget(value))
})

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sesswire-directory-'))
  const store = new Store(join(dir, 'router.sqlite'))
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  const router = new Router(store)
  const a = router.observe({ product: 'codex', namespace: 'one', nativeId: 'a', runtimeId: 'a' })
  const b = router.observe({ product: 'claude', namespace: 'one', nativeId: 'b', runtimeId: 'b' })
  router.join(a.address); router.join(b.address)
  return { store, router, a, b }
}

test('member scope and default selection are explicit, stable-address based, and owner writable', t => {
  const { store, router, a, b } = setup(t)
  const scope = store.setScope({ scope: 'alpha', expectedVersion: 0, members: [a.shortcode, b.address], defaults: [a.address] })
  assert.equal(scope.version, 1)
  assert.deepEqual(scope.members.map(item => item.address).sort(), [a.address, b.address].sort())
  assert.equal(scope.members.find(item => item.address === a.address).isDefault, true)
  store.setScope({ scope: 'beta', expectedVersion: 0, members: [a.address], defaults: [] })
  store.setName({ scope: 'alpha', name: 'leader', expectedVersion: 0, mode: 'unicast', targets: [b.shortcode] })
  assert.equal(router.send({ senderAddress: a.address, target: 'leader', body: 'ok', requestId: 'one' }).queuedCount, 1)
  assert.throws(() => store.setScope({ scope: 'alpha', expectedVersion: 1, members: [a.address], defaults: [a.address] }), error => error.code === 'member-still-referenced')
})

test('CAS scope versions reject stale updates and only one default scope is allowed', t => {
  const { store, a } = setup(t)
  store.setScope({ scope: 'alpha', expectedVersion: 0, members: [a.address], defaults: [a.address] })
  assert.throws(() => store.setScope({ scope: 'alpha', expectedVersion: 0, members: [a.address], defaults: [] }), error => error.code === 'version-conflict')
  assert.throws(() => store.setScope({ scope: 'beta', expectedVersion: 0, members: [a.address], defaults: [a.address] }), error => error.code === 'default-scope-conflict')
})
