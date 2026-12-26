import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { readNodeId } from '../runtime/config.js'
import { isMain } from '../runtime/is-main.js'
import { copyDatabase, inspect } from './database.js'

// Run the previous program in a separate process. The implementation may read
// process.env during import, before startSesswire receives its options.
async function probe(entry) {
  const { startSesswire } = await import(pathToFileURL(entry).href)
  const root = join(process.env.LOCALAPPDATA, 'Sesswire')
  const app = await startSesswire({ env: process.env, port: 0 })
  try {
    const address = new URL(app.endpoint)
    if (app.databasePath !== join(root, 'router.sqlite') || !address.port || address.port === '43129' ||
        app.endpoint !== 'http://127.0.0.1:' + address.port) throw new Error('Unexpected rehearsal endpoint or database')
    const token = (await readFile(join(root, 'router.token'), 'utf8')).trim()
    const response = await fetch(app.endpoint + '/v1/health', {
      method: 'POST', body: '{}', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      redirect: 'error', signal: AbortSignal.timeout(3000)
    })
    if (!response.ok || (await response.json()).ready !== true) throw new Error('Unhealthy previous release')
  } finally { await app.close() }
}

export async function verifyPrevious(root, releaseDir) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'sesswire-previous-')))
  try {
    const data = join(home, 'Sesswire')
    await mkdir(data, { mode: 0o700 })
    // Copy the committed database and node ID only. The old runtime generates
    // new credentials and cannot restore any saved LAN listeners or peers.
    await copyDatabase(join(root, 'router.sqlite'), join(data, 'router.sqlite'))
    const id = await readNodeId(join(root, 'node.id'))
    if (id) await writeFile(join(data, 'node.id'), id, { flag: 'wx', mode: 0o600 })
    const before = await inspect(data)
    if (!before.version) throw new Error('Missing previous database schema')
    const env = { HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
      CODEX_HOME: join(home, 'codex'), CLAUDE_CONFIG_DIR: join(home, 'claude'), COPILOT_HOME: join(home, 'copilot'),
      XDG_DATA_HOME: home, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home, TMP: home, TEMP: home, TMPDIR: home }
    if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot
    try {
      execFileSync(process.execPath, [import.meta.filename, resolve(releaseDir, 'src/runtime/main.js')], {
        cwd: home, env, windowsHide: true, stdio: 'ignore', timeout: 15000
      })
    } catch { throw new Error('Previous release could not open the database and pass its isolated health check') }
    const after = await inspect(data)
    if (after.version !== before.version) throw new Error('Previous release changed the database schema')
    if (before.sessionDigest !== after.sessionDigest || before.sessions !== after.sessions || before.messages !== after.messages ||
        (id && await readNodeId(join(data, 'node.id')) !== id)) throw new Error('Previous release changed database identities or counts')
    return after
  } finally { await rm(home, { recursive: true, force: true, maxRetries: 5 }) }
}

if (isMain(import.meta)) {
  if (process.argv.length !== 3 || process.env.LOCALAPPDATA !== process.cwd() || process.env.HOME !== process.cwd()) {
    throw new Error('Missing isolated rehearsal profile')
  }
  await probe(process.argv[2])
}
