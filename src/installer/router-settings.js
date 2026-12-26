import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { validText } from '../core/text.js'
import { isMain } from '../runtime/is-main.js'
import { isRouterPort } from '../runtime/port.js'
import { readOptional, writeJson } from './files.js'

function checked(port, namespace, env = {}) {
  if (!isRouterPort(port)) {
    if (env.SESSWIRE_URL !== undefined) throw new Error('Invalid SESSWIRE_URL. Remove it or use http://127.0.0.1:<port>.')
    if (env.SESSWIRE_PORT !== undefined) throw new Error('Invalid SESSWIRE_PORT. Remove it or specify a valid router port.')
    throw new Error('Invalid Sesswire router port')
  }
  if (!validText(namespace) || !namespace.trim() || namespace.length > 128) {
    if (env.SESSWIRE_NAMESPACE !== undefined) throw new Error('Invalid SESSWIRE_NAMESPACE. Remove it or specify a nonempty namespace of up to 128 characters.')
    throw new Error('Invalid Sesswire namespace')
  }
  return { port, namespace }
}

export async function routerSettings(root, env = process.env) {
  const text = await readOptional(join(root, 'router.json'))
  let saved
  try { saved = text === undefined ? {} : JSON.parse(text) }
  catch { throw new Error('Invalid Sesswire router.json') }
  if (!saved || typeof saved !== 'object' || Array.isArray(saved) ||
      Object.keys(saved).some(key => key !== 'port' && key !== 'namespace')) throw new Error('Invalid Sesswire router.json')

  let { port = 43129, namespace = 'local' } = saved
  if (env.SESSWIRE_URL !== undefined) {
    const url = env.SESSWIRE_URL
    const match = typeof url === 'string' && /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/?$/.exec(url)
    port = match ? Number(match[1]) : NaN
  } else if (env.SESSWIRE_PORT !== undefined) {
    const value = env.SESSWIRE_PORT
    port = typeof value === 'string' && /^[1-9][0-9]{0,4}$/.test(value) ? Number(value) : NaN
  }
  if (env.SESSWIRE_NAMESPACE !== undefined) namespace = env.SESSWIRE_NAMESPACE
  return checked(port, namespace, env)
}

// Only read routing overrides. Windows may have persisted values that this
// terminal did not inherit, but a newly started product will pick up.
export function readUserEnvironment() {
  if (process.platform !== 'win32') return {}
  const script = `
    $ErrorActionPreference = 'Stop'
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    $settings = @{}
    foreach ($name in 'SESSWIRE_URL', 'SESSWIRE_PORT', 'SESSWIRE_NAMESPACE') {
      $value = [Environment]::GetEnvironmentVariable($name, 'User')
      if ($null -ne $value) { $settings[$name] = $value }
    }
    ConvertTo-Json -Compress -InputObject $settings`
  return JSON.parse(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']
  }))
}

export function checkRouterEnvironment({ port, namespace }, env, readUser) {
  let user
  try { user = readUser() }
  catch { throw new Error('Could not check Windows user environment settings. Check PowerShell and retry.') }
  const url = 'http://127.0.0.1:' + port
  const conflicts = []
  for (const [scope, settings] of [['process', env], ['user', user]]) {
    const { SESSWIRE_URL, SESSWIRE_PORT, SESSWIRE_NAMESPACE } = settings
    if (SESSWIRE_URL !== undefined && SESSWIRE_URL !== url && SESSWIRE_URL !== url + '/') conflicts.push(scope + ' SESSWIRE_URL')
    if (SESSWIRE_PORT !== undefined && SESSWIRE_PORT !== String(port)) conflicts.push(scope + ' SESSWIRE_PORT')
    if (SESSWIRE_NAMESPACE !== undefined && SESSWIRE_NAMESPACE !== namespace) conflicts.push(scope + ' SESSWIRE_NAMESPACE')
  }
  if (conflicts.length) throw new Error('Conflicting router settings in ' + conflicts.join(', ') +
    '. Remove these variables or set them to the requested endpoint and namespace, then reopen the terminal and restart the products.')
}

export async function writeRouterSettings(root, { port, namespace }) {
  await writeJson(join(root, 'router.json'), checked(port, namespace))
}

// The PowerShell launchers only need the validated loopback endpoint.
if (isMain(import.meta)) {
  try {
    const { port } = await routerSettings(process.argv[2])
    process.stdout.write('http://127.0.0.1:' + port + '\n')
  } catch {
    process.stderr.write('Check router.json and the Sesswire environment settings.\n')
    process.exitCode = 1
  }
}
