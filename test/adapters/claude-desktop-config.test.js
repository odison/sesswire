import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { register } from '../../src/adapters/claude-desktop/hooks/register.js'
import { isRouterPort } from '../../src/runtime/port.js'

const local = 'D:/mock profile/本机'
const json = local + '/Sesswire/router.json'
const tokenPath = local + '/Sesswire/router.token'
const token = 'aB09'.repeat(16)
const saved = { port: 43129, namespace: '测试 group' }
const envToken = 'override-'.repeat(4)
const override = { SESSWIRE_URL: 'http://127.0.0.1:54321', SESSWIRE_NAMESPACE: 'override', SESSWIRE_TOKEN: envToken }
const isolated = {
  SESSWIRE_DESKTOP_TEST_URL: 'http://127.0.0.1:51000',
  SESSWIRE_DESKTOP_TEST_NAMESPACE: 'isolated',
  SESSWIRE_DESKTOP_TEST_TOKEN: 'isolated'.repeat(4)
}

// All capabilities are synthetic. Even a request to the example installer port
// terminates in this function without a listener or a network connection.
async function desktop(overrides = {}, { exists } = {}) {
  const hooks = new Map(), reads = [], requests = [], lookups = []
  const env = { LOCALAPPDATA: local, ...overrides }
  const files = new Map([[json, JSON.stringify(saved)], [tokenPath, token + '\r\n']])
  const existsFile = exists ?? (path => files.has(path))
  const id = randomUUID()
  const context = {
    session: { id: async () => id },
    env: { get: async key => {
      lookups.push(key)
      if (env[key] instanceof Error) throw env[key]
      return env[key] ?? null
    } },
    fs: { exists: async path => existsFile(path), read: async path => {
      reads.push(path)
      const value = files.get(path)
      if (value instanceof Error) throw value
      return value
    } },
    tool: { register: async ({ name }) => ({ tool: name }) },
    http: { fetch: async (url, options) => {
      const payload = JSON.parse(options.body)
      requests.push({ url, ...options, payload })
      const session = { ...payload, online: true, address: randomUUID(), bindingId: randomUUID(), generation: 1,
        joined: false, left: false, nickname: null, shortcode: '@ABCDE' }
      return { ok: true, status: 200, text: JSON.stringify({ session }) }
    } }
  }
  register((name, filter, fn) => hooks.set(filter.tool ?? name, fn ?? filter))
  await hooks.get('session.start')(context, {}, async event => event)
  const call = (tool = 'sesswire_identity') => hooks.get(tool)(context, { tool, tool_use_id: randomUUID() })
  return { env, files, reads, requests, lookups, call }
}

async function observed(host, port, namespace, credential) {
  const result = await host.call()
  assert.deepEqual(JSON.parse(result.result ?? 'null'), { shortcode: '@ABCDE', joined: false, left: false, nickname: null })
  assert.deepEqual(host.requests.map(r => r.url), ['observe', 'offline'].map(op => 'http://127.0.0.1:' + port + '/v1/session/' + op))
  for (const request of host.requests) {
    assert.equal(request.payload.namespace, namespace)
    assert.equal(request.headers.authorization, 'Bearer ' + credential)
    assert.equal(request.redirect, 'manual')
    assert.equal(request.body.includes(credential), false)
  }
}

async function denied(host, reason = 'router-config-invalid') {
  assert.deepEqual(await host.call('sesswire_join'), { deny: reason })
  assert.deepEqual(host.requests, [])
}

test('Desktop reads the installer files only on demand and keeps the credential out of results', async () => {
  const host = await desktop({ LOCALAPPDATA: 'D:\\mock profile\\本机\\' })
  assert.deepEqual([host.lookups, host.reads, host.requests], [[], [], []])
  await observed(host, saved.port, saved.namespace, token)
  assert.deepEqual(host.reads, [json, tokenPath])
})

test('Desktop applies URL, namespace and token overrides independently, skipping unneeded files', async () => {
  for (const [env, settings, port, namespace, paths] of [
    [{ SESSWIRE_URL: override.SESSWIRE_URL }, { ...saved, port: 'ignored' }, 54321, saved.namespace, [json, tokenPath]],
    [{ SESSWIRE_NAMESPACE: 'env' }, { port: 65535, namespace: null }, 65535, 'env', [json, tokenPath]],
    [{ SESSWIRE_TOKEN: envToken }, saved, saved.port, saved.namespace, [json]],
    [{ ...override, SESSWIRE_TOKEN: null }, null, 54321, 'override', [tokenPath]],
    [{ ...override, LOCALAPPDATA: new Error('must not read') }, null, 54321, 'override', []]
  ]) {
    const host = await desktop(env)
    host.files.set(json, settings ? JSON.stringify(settings) : new Error('must not read'))
    if (env.SESSWIRE_TOKEN) host.files.delete(tokenPath)
    await observed(host, port, namespace, env.SESSWIRE_TOKEN ?? token)
    assert.deepEqual(host.reads, paths)
    if (!paths.length) assert.equal(host.lookups.includes('LOCALAPPDATA'), false)
  }
})

test('Desktop uses the contract defaults when router.json is absent', async () => {
  const host = await desktop()
  host.files.delete(json)
  await observed(host, 43129, 'local', token)
  assert.deepEqual(host.reads, [tokenPath])
})

test('Desktop treats an absent router.json as a default through fs.exists', async () => {
  const host = await desktop()
  host.files.delete(json)
  await observed(host, 43129, 'local', token)
  assert.deepEqual(host.reads, [tokenPath])
})

test('Desktop fails closed when fs.exists is unreadable', async () => {
  const host = await desktop({}, { exists: async () => { throw new Error('denied') } })
  await denied(host)
  assert.deepEqual(host.reads, [])
})

test('Desktop refuses missing, relative or nonlocal data roots without probing a profile or project', async () => {
  for (const root of [null, '', 'relative', 'D:relative', 'D:/local/../other', '\\\\host\\share', '/tmp', 'C:/x\0y']) {
    const host = await desktop({ LOCALAPPDATA: root })
    await denied(host)
    assert.deepEqual(host.reads, [])
  }
})

test('Desktop requires complete, valid installer settings and never reads a token for an invalid endpoint', async () => {
  const invalid = [null, [], 1, {}, { port: 43128 }, { namespace: 'test' }, { ...saved, host: 'other' },
    { ...saved, token }, ...[-1, 0, 1.5, 65536, '43129'].map(port => ({ ...saved, port })),
    ...[null, 2, '', ' ', 'x'.repeat(129), 'bad\0', '\ud800'].map(namespace => ({ ...saved, namespace }))]
  for (const value of [undefined, null, '{' + token, new Error('denied ' + token), ...invalid.map(item => JSON.stringify(item))]) {
    const host = await desktop()
    host.files.set(json, value)
    await denied(host)
    assert.deepEqual(host.reads, [json])
  }
})

test('Desktop rejects every port excluded by the runtime, including environment overrides', async () => {
  for (let port = 1; port <= 65535; port++) {
    if (isRouterPort(port)) continue
    const host = await desktop()
    host.files.set(json, JSON.stringify({ ...saved, port }))
    await denied(host)
    await denied(await desktop({ ...override, SESSWIRE_URL: 'http://127.0.0.1:' + port }))
  }
})

test('Desktop rejects missing, malformed or unreadable installer credentials without disclosing them', async () => {
  for (const value of [undefined, null, '', token.slice(1), 'g'.repeat(64), token + '\nextra', new Error(tokenPath + token)]) {
    const host = await desktop()
    host.files.set(tokenPath, value)
    await denied(host)
    assert.deepEqual(host.reads, [json, tokenPath])
  }
})

test('Desktop rejects invalid or inaccessible overrides instead of falling back to valid files', async () => {
  const base = override.SESSWIRE_URL
  for (const [key, values] of [
    ['SESSWIRE_URL', ['', base + '/', 'http://localhost:51000', 'http://127.0.0.1:65536', 'http://127.0.0.1:00080',
      'https://127.0.0.1:12345', base + '@other', base + '/path', base + '?q=' + token, base + '#x']],
    ['SESSWIRE_NAMESPACE', ['', ' ', 'x'.repeat(129), 'bad\0', '\udfff']],
    ['SESSWIRE_TOKEN', ['', 'x'.repeat(31), ' '.repeat(64), token + '\r\nX: leak']],
    ['LOCALAPPDATA', []], ['SESSWIRE_DESKTOP_TEST_TOKEN', []]
  ]) {
    for (const value of [...values, new Error('denied ' + token)]) await denied(await desktop({ [key]: value }))
  }
})

test('explicit test settings take precedence and cannot fall back even after all three disappear', async () => {
  const host = await desktop({ ...override, ...isolated })
  await observed(host, 51000, 'isolated', isolated.SESSWIRE_DESKTOP_TEST_TOKEN)
  host.requests.length = 0
  for (const key of Object.keys(isolated)) delete host.env[key]
  await denied(host, 'desktop-test-config-invalid')
  assert.deepEqual(host.reads, [])
  assert.equal(host.lookups.some(key => Object.hasOwn(override, key) || key === 'LOCALAPPDATA'), false)
})

test('test settings accept every usable router port except the production port', async () => {
  const lowPort = 10000
  const host = await desktop({
    ...isolated,
    SESSWIRE_DESKTOP_TEST_URL: 'http://127.0.0.1:' + lowPort
  })
  await observed(host, lowPort, 'isolated', isolated.SESSWIRE_DESKTOP_TEST_TOKEN)

  const deniedHost = await desktop({
    ...isolated,
    SESSWIRE_DESKTOP_TEST_URL: 'http://127.0.0.1:43129'
  })
  await denied(deniedHost, 'desktop-test-config-invalid')
})

test('even one empty test setting prevents access to installed files and regular overrides', async () => {
  for (const key of Object.keys(isolated)) {
    const host = await desktop({ ...override, [key]: '' })
    await denied(host, 'desktop-test-config-invalid')
    assert.deepEqual(host.reads, [])
    assert.equal(host.lookups.some(name => Object.hasOwn(override, name) || name === 'LOCALAPPDATA'), false)
  }
})
