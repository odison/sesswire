import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomInt, randomUUID } from 'node:crypto'
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { accept } from './scenarios.js'

const root = resolve(import.meta.dirname, '../..')
const run = 'sesswire-' + randomUUID()
const label = 'sesswire.acceptance=' + run
const stage = mkdtempSync(join(tmpdir(), run + '-'))
const nodes = []
const dropId = randomUUID()
let network

// Use the checkout's npm ci, including nested dependencies. No image build,
// bind mounts, user configuration, or registry access from the test network.
function stageRouter() {
  const copy = path => cpSync(join(root, path), join(stage, path), { recursive: true })
  copy('package.json')
  for (const dir of ['core', 'network', 'runtime', 'transport']) {
    for (const file of readdirSync(join(root, 'src', dir))) {
      if (file.endsWith('.js')) copy(join('src', dir, file))
    }
  }
  for (const file of ['client.js', 'drop-ack.js']) copy('tools/docker-acceptance/' + file)
  const { packages } = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'))
  const required = new Set(['@peculiar/x509', 'reflect-metadata'])
  for (const name of required) {
    const path = 'node_modules/' + name
    copy(path)
    for (const dependency of Object.keys(packages[path].dependencies ?? {})) {
      if (!packages[path + '/node_modules/' + dependency]) required.add(dependency)
    }
  }
}

function docker(args, input) {
  const { stdout, stderr, status, error } = spawnSync('docker', args, {
    encoding: 'utf8', input, timeout: args[0] === 'create' ? 180_000 : 30_000, windowsHide: true
  })
  if (error) throw error
  if (status !== 0) throw new Error('docker ' + args.join(' ') + ' failed: ' + stderr)
  return args[0] === 'logs' ? stdout + stderr : stdout.trim()
}

function start(name, host) {
  controller.signal.throwIfAborted()
  const probe = name === 'b'
  const id = docker(['create', '--name', run + '-' + name, '--label', label,
    '--network', network, '--ip', host, '--user', 'node', '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges', '--volume', '/home/node', '--log-driver', 'local',
    '--env', 'LOCALAPPDATA=/home/node/data', '--env', 'SESSWIRE_PORT=43901',
    ...(probe ? ['--env', 'DROP_ACK_FOR=' + dropId] : []),
    '--workdir', '/opt/app', 'node:24-bookworm-slim', 'node',
    ...(probe ? ['--import', './tools/docker-acceptance/drop-ack.js'] : []), 'src/runtime/main.js'])
  const node = {
    id, name, host, port: 43130,
    post(path, body = {}, expected = 200) {
      controller.signal.throwIfAborted()
      const { status, result } = JSON.parse(docker(['exec', '-i', id, 'node', 'tools/docker-acceptance/client.js'],
        JSON.stringify({ path, body })))
      assert.equal(status, expected, name + ' ' + path + ' returned ' + status + ' ' + (result.error ?? ''))
      return result
    },
    admin(action, body, expected) { return this.post('admin/network/' + action, body, expected) },
    restart() { docker(['restart', '--timeout', '5', id]) },
    disconnect() { docker(['network', 'disconnect', network, id]) },
    reconnect() { docker(['network', 'connect', '--ip', host, network, id]) },
    logs() { return docker(['logs', id]) }
  }
  nodes.push(node)
  docker(['cp', stage + '/.', id + ':/opt/app'])
  docker(['start', id])
  return node
}

// Collect before removal, even on a clean run, so cleanup failures have logs too.
function finish(failure) {
  const errors = failure ? [failure] : []
  const logs = new Map()
  const containers = new Map(nodes.map(node => [node.id, node.name]))
  // A timed-out create can succeed in the daemon before the CLI returns its ID.
  if (failure && nodes.length < 3) {
    try {
      const filter = ['--no-trunc', '--filter', 'label=' + label, '--quiet']
      const ids = docker(['ps', '--all', ...filter])
      for (const id of ids.split(/\s+/)) {
        if (id && !containers.has(id)) containers.set(id, id)
      }
      if (!network) network = docker(['network', 'ls', ...filter])
    } catch (error) { errors.push(error) }
  }
  for (const [id, name] of containers) {
    try { logs.set(name, docker(['logs', id])) }
    catch (error) { errors.push(error); logs.set(name, String(error)) }
    // -v is scoped to this container's anonymous data volume.
    try { docker(['rm', '-f', '-v', id]) } catch (error) { errors.push(error) }
  }
  if (network) {
    try { docker(['network', 'rm', network]) } catch (error) { errors.push(error) }
  }
  try { rmSync(stage, { recursive: true, force: true }) } catch (error) { errors.push(error) }
  if (errors.length) {
    process.exitCode = 1
    const dir = mkdtempSync(join(tmpdir(), run + '-logs-'))
    for (const [name, log] of logs) writeFileSync(join(dir, name + '.log'), log)
    writeFileSync(join(dir, 'failure.log'), errors.map(error => error.stack).join('\n'))
    for (const error of errors) console.error(error)
    console.error('Failure logs:', dir)
  } else console.log('Docker acceptance passed. Test resources removed.')
}

const controller = new AbortController()
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => controller.abort())
let failure
try {
  console.log('Run', run)
  stageRouter()
  const prefix = '10.' + randomInt(1, 255) + '.' + randomInt(1, 255) + '.'
  network = docker(['network', 'create', '--internal', '--driver', 'bridge', '--label', label,
    '--subnet', prefix + '0/24', run])
  const [a, b, c] = ['a', 'b', 'c'].map((name, i) => start(name, prefix + (i + 2)))
  await accept(a, b, c, dropId, controller.signal)
  controller.signal.throwIfAborted()
} catch (error) { failure = error }
finally { finish(failure) }
