import { join } from 'node:path'
import { validText } from '../core/text.js'
import { isMain } from '../runtime/is-main.js'
import { isRouterPort } from '../runtime/port.js'
import { readOptional, writeJson } from './files.js'

function checked(port, namespace) {
  if (!isRouterPort(port)) throw new Error('Invalid Sesswire router port')
  if (!validText(namespace) || !namespace.trim() || namespace.length > 128) throw new Error('Invalid Sesswire namespace')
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
    if (!match) throw new Error('Invalid SESSWIRE_URL. Use http://127.0.0.1:<port>.')
    port = Number(match[1])
  } else if (env.SESSWIRE_PORT !== undefined) {
    const value = env.SESSWIRE_PORT
    if (typeof value !== 'string' || !/^[1-9][0-9]{0,4}$/.test(value)) throw new Error('Invalid SESSWIRE_PORT')
    port = Number(value)
  }
  if (env.SESSWIRE_NAMESPACE !== undefined) namespace = env.SESSWIRE_NAMESPACE
  return checked(port, namespace)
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
