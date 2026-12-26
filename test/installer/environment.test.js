import assert from 'node:assert/strict'
import { randomInt } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { checkRouterEnvironment, routerSettings } from '../../src/installer/router-settings.js'

const port = randomInt(49152, 65535)
const target = { port, namespace: '本机' }
const url = 'http://127.0.0.1:' + port

test('missing and matching process and user settings can coexist with a custom endpoint', () => {
  const match = Object.freeze({ SESSWIRE_URL: url + '/', SESSWIRE_NAMESPACE: target.namespace, SESSWIRE_PORT: String(port) })
  checkRouterEnvironment(target, {}, () => ({}))
  checkRouterEnvironment(target, match, () => ({ SESSWIRE_URL: url }))
  checkRouterEnvironment(target, { SESSWIRE_NAMESPACE: target.namespace }, () => match)
})

for (const scope of ['process', 'user']) {
  test('the installer names conflicting ' + scope + ' settings without printing their values', () => {
    for (const [name, value] of [
      ['SESSWIRE_URL', 'http://127.0.0.1:' + (port + 1)],
      ['SESSWIRE_URL', url + '/private-value'],
      ['SESSWIRE_NAMESPACE', 'private-value'],
      ['SESSWIRE_NAMESPACE', ''],
      ['SESSWIRE_PORT', String(port + 1)]
    ]) {
      const settings = Object.freeze({ SESSWIRE_URL: url, [name]: value, SESSWIRE_TOKEN: 'private-token' })
      const env = scope === 'process' ? settings : {}
      const user = scope === 'user' ? settings : {}
      assert.throws(() => checkRouterEnvironment(target, env, () => user), error => {
        assert.match(error.message, new RegExp(scope + '.*' + name, 'i'))
        assert.match(error.message, /remove|unset/i)
        assert.doesNotMatch(error.message, /private|SESSWIRE_TOKEN|127\.0\.0\.1/)
        return true
      })
    }
  })
}

test('both scopes are checked even if one already conflicts', () => {
  assert.throws(() => checkRouterEnvironment(target, { SESSWIRE_URL: url + '/wrong' }, () => ({ SESSWIRE_NAMESPACE: 'other' })),
    /process.*SESSWIRE_URL.*user.*SESSWIRE_NAMESPACE/i)
})

test('a failed user settings lookup stops installation without disclosing its output', () => {
  assert.throws(() => checkRouterEnvironment(target, {}, () => { throw new Error('private-output') }),
    error => /user/i.test(error.message) && !error.message.includes('private-output'))
})

test('invalid overrides found while resolving the target identify the setting and how to fix it', async t => {
  const root = await mkdtemp(join(tmpdir(), 'sesswire-env-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  for (const [name, value] of [
    ['SESSWIRE_URL', 'http://127.0.0.1:65536'], ['SESSWIRE_URL', 'private-value'],
    ['SESSWIRE_PORT', '80'], ['SESSWIRE_PORT', 'private-value'], ['SESSWIRE_NAMESPACE', ' ']
  ]) {
    await assert.rejects(routerSettings(root, { [name]: value }), error => {
      assert.match(error.message, new RegExp('Invalid ' + name))
      assert.match(error.message, /remove|unset/i)
      assert.doesNotMatch(error.message, /private-value/)
      return true
    })
  }
})
