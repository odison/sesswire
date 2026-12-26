import { readFile } from 'node:fs/promises'
import { localPaths } from '../runtime/config.js'

export class CliError extends Error {
  constructor(message, exitCode = 1) { super(message); this.exitCode = exitCode }
}

const unicodeEscape = character => String.fromCharCode(92) + 'u' + character.charCodeAt(0).toString(16).padStart(4, '0')
export const terminalText = value => String(value ?? '—').replace(/[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/g, unicodeEscape)
export const safeJson = value => JSON.stringify(value, null, 2).replace(/[\u007f-\u009f\u2028-\u202e\u2066-\u2069]/g, unicodeEscape)

export function localEndpoint(env) {
  if (env.SESSWIRE_URL !== undefined) {
    const match = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})$/.exec(env.SESSWIRE_URL)
    if (!match || Number(match[1]) > 65535) throw new CliError('SESSWIRE_URL must be exactly http://127.0.0.1:<port> with a port from 1 to 65535.', 2)
    return env.SESSWIRE_URL
  }
  const port = env.SESSWIRE_PORT ?? '43129'
  if (!/^[1-9][0-9]{0,4}$/.test(port) || Number(port) > 65535) throw new CliError('SESSWIRE_PORT must be an integer from 1 to 65535.', 2)
  return `http://127.0.0.1:${port}`
}

export async function adminRequest(env, path, body, timeoutMs = 5000) {
  const endpoint = localEndpoint(env)
  let token
  try { token = (await readFile(localPaths(env).adminTokenPath, 'utf8')).trim() }
  catch { throw new CliError('Local admin.token was not found. Start Sesswire from this data directory first.') }
  if (!/^[0-9a-f]{64}$/i.test(token)) throw new CliError('Local admin.token is invalid.')
  let response
  try { response = await fetch(endpoint + path, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeoutMs), headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(body) }) }
  catch { throw new CliError('Could not reach the local Sesswire management endpoint.') }
  let result
  try { result = await response.json() } catch { throw new CliError('Sesswire returned an invalid management response.') }
  if (!response.ok) {
    const code = typeof result?.error === 'string' && /^[a-z][a-z-]{0,79}$/.test(result.error) ? result.error : `HTTP ${response.status}`
    throw new CliError(`Sesswire management failed (${code}).`)
  }
  return result
}
