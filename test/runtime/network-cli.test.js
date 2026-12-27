import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { runCli } from '../../src/cli/index.js'
import { localPaths } from '../../src/runtime/config.js'

async function fixture(t) {
  const env = { LOCALAPPDATA: await mkdtemp(join(tmpdir(), 'sesswire-network-cli-')) }
  const { root, adminTokenPath } = localPaths(env)
  const token = randomBytes(32).toString('hex')
  await mkdir(root)
  await writeFile(adminTokenPath, token)
  const ticket = randomUUID()
  const peer = { nodeId: randomUUID(), host: '192.168.1.3', port: 43130, fingerprint: 'DE:AD:BE:EF' }
  const status = {
    nodeId: randomUUID(), fingerprint: 'AB:CD:01:23', host: '192.168.1.2', port: 43130, enabled: true, listening: true,
    interfaces: [{ name: 'LAN\u001b[2J', host: '192.168.1.2' }], error: null, inviteUntil: null,
    pending: [{ ...peer, requestId: randomUUID(), direction: 'outbound', confirmed: false, alias: null, expiresAt: new Date().toISOString() }], peers: []
  }
  const requests = []
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    requests.push({ url: req.url, body: JSON.parse(body) })
    if (req.headers.authorization !== `Bearer ${token}` || req.method !== 'POST') {
      res.writeHead(401)
      return res.end(JSON.stringify({ error: 'unauthorized' }))
    }
    res.end(JSON.stringify(req.url === '/v1/admin/network/ticket' ? { ticket } : status))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  env.SESSWIRE_URL = `http://127.0.0.1:${server.address().port}`
  t.after(async () => {
    await new Promise(resolve => server.close(resolve))
    await rm(env.LOCALAPPDATA, { recursive: true, force: true, maxRetries: 5 })
  })
  const invoke = async (args, openBrowser = () => { throw new Error('Unexpected browser launch') }) => {
    let out = '', err = ''
    const code = await runCli(['network', ...args], { env, openBrowser, stdout: { write: text => { out += text } }, stderr: { write: text => { err += text } } })
    assert.ok(![ticket, token].some(value => (out + err).includes(value)))
    return { code, out, err }
  }
  return { env, invoke, ticket, requests, status, peer }
}

test('network CLI distinguishes pending from trusted peers and presents full identities for two-sided verification', async t => {
  const { invoke, status, peer, requests } = await fixture(t)
  const requestId = status.pending[0].requestId
  const result = await invoke(['pair', peer.host])
  assert.equal(result.code, 0, result.err)
  assert.deepEqual(requests[0], { url: '/v1/admin/network/pair', body: { host: peer.host, port: 43130 } })
  for (const value of [status.nodeId, status.fingerprint, peer.nodeId, peer.fingerprint, requestId]) assert.ok(result.out.includes(value))
  assert.match(result.out, /Trusted peers: 0/)
  assert.match(result.out, /Compare both/)
  assert.doesNotMatch(result.out, /\u001b/)
  status.pending = []
  status.peers.push({ ...peer, alias: 'lab', pairedAt: new Date().toISOString(), lastSeenAt: null })
  const approved = await invoke(['confirm', requestId, 'lab', '--json'])
  assert.equal(approved.code, 0, approved.err)
  assert.deepEqual(JSON.parse(approved.out), status)
  assert.deepEqual(requests[1], { url: '/v1/admin/network/confirm', body: { requestId, alias: 'lab' } })
  const probe = await invoke(['probe', peer.nodeId, '192.168.1.4', '43200'])
  assert.match(probe.out, /last verified: unknown/)
  assert.deepEqual(requests[2].body, { nodeId: peer.nodeId, host: '192.168.1.4', port: 43200 })
  await invoke(['probe', peer.nodeId])
  assert.deepEqual(requests[3].body, { nodeId: peer.nodeId })
})

test('network help distinguishes agent delivery from LAN management and quotes PowerShell shortcodes', async t => {
  const { invoke, requests } = await fixture(t)
  const { code, out } = await invoke(['help'])
  assert.equal(code, 0)
  assert.deepEqual(requests, [])
  assert.match(out, /PowerShell.*share '@ABCDE'/)
  assert.match(out, /Claude Code.*mcp__sesswire__send/)
  assert.match(out, /agent.*sesswire_send.*shared/i)
  assert.match(out, /lab:@ABCDE/)
  assert.match(out, /multi-hop.*not supported/i)
  assert.match(out, /pairings.*saved.*disable/i)
  assert.match(out, /enabled.*next.*start/i)
  assert.match(out, /address.*probe/i)
  assert.doesNotMatch(out, /forwarding is not enabled/i)
})

test('network status shows qualified agent targets without changing the JSON directory', async t => {
  const { invoke, status } = await fixture(t)
  status.remoteSessions = [{
    node: 'desk', shortcode: '@FGHJK', target: '@FGHJK', qualifiedTarget: 'desk:@FGHJK',
    product: 'claude', reachable: true, online: true
  }]
  const { code, out } = await invoke(['status'])
  assert.equal(code, 0)
  assert.match(out, /desk:@FGHJK.*reachable, online/)
  assert.match(out, /agent.*sesswire_send.*shared/i)
  assert.match(out, /multi-hop.*not supported/i)
  assert.doesNotMatch(out, /forwarding is not enabled/i)
  assert.deepEqual(JSON.parse((await invoke(['status', '--json'])).out), status)
})

test('network open hands its ticket to the local browser only, even with JSON output or opener failure', async t => {
  const { invoke, env, ticket, requests } = await fixture(t)
  let opened
  const success = await invoke(['open', '--json'], url => { opened = url })
  assert.equal(success.code, 0, success.err)
  assert.deepEqual(JSON.parse(success.out), { opened: true })
  assert.equal(opened, `${env.SESSWIRE_URL}/console/network#ticket=${ticket}`)
  assert.deepEqual(requests[0], { url: '/v1/admin/network/ticket', body: {} })
  const failed = await invoke(['open'], url => { throw new Error(url) })
  assert.equal(failed.code, 1)
  assert.equal(failed.out, '')
  assert.match(failed.err, /browser/i)
  await writeFile(localPaths(env).adminTokenPath, 'a'.repeat(64))
  const denied = await invoke(['open'], () => { opened = 'unexpected' })
  assert.equal(denied.code, 1)
  assert.match(denied.err, /unauthorized/)
  assert.notEqual(opened, 'unexpected')
})

test('network CLI refuses malformed actions and nonlocal admin endpoints before contacting a service', async t => {
  const { env, invoke, requests, peer } = await fixture(t)
  for (const args of [['ticket'], ['open', 'extra'], ['pair', '192.168.1.2:43130'], ['enable', peer.host, '80'], ['pair', peer.host, '65536'], ['confirm', 'invalid', 'lab'], ['revoke', 'lab'], ['status', '--json', '--json']]) {
    assert.equal((await invoke(args)).code, 2)
  }
  env.SESSWIRE_URL = 'http://192.168.1.4:43129'
  assert.equal((await invoke(['open'])).code, 2)
  assert.equal(requests.length, 0)
})
