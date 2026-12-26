import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { configure, integrations } from './products.js'
import { selectProducts } from './selection.js'
import { parseArgs } from 'node:util'
import { localPaths } from '../runtime/config.js'
import { offline, recoverDatabase, upgrade } from './upgrade.js'
import { isRouterPort } from '../runtime/port.js'
import { prepareVersion, prune, withInstallation } from './releases.js'

const source = join(import.meta.dirname, '..', '..')
const windows = process.platform === 'win32'

function windowsScript(directory, script, port, ...args) {
  try {
    execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
      join(directory, 'scripts', script + '.ps1'), ...args], { windowsHide: true, stdio: 'ignore',
      env: { ...process.env, SESSWIRE_INSTALL_START: '1', SESSWIRE_URL: 'http://127.0.0.1:' + port, SESSWIRE_PORT: String(port) } })
  } catch { throw new Error('Failed to run ' + script + '.ps1') }
}

export async function install(args) {
  const { values } = parseArgs({ args, options: {
    port: { type: 'string' }, namespace: { type: 'string' }, startup: { type: 'boolean' },
    products: { type: 'string' }, 'no-auto-join': { type: 'string' }, uninstall: { type: 'string' },
    'accept-experimental': { type: 'boolean' }, 'non-interactive': { type: 'boolean' },
    'confirm-upgrade': { type: 'boolean' }, 'confirm-message-loss': { type: 'string' },
    'allow-dirty': { type: 'boolean' }, rollback: { type: 'boolean' }
  } })
  if (!windows && values.startup) throw new Error('--startup is Windows only')
  const { root } = localPaths()
  const service = windows ? (action, port) => windowsScript(source, action, port, ...(action === 'start' ? ['-Wait'] : [])) : undefined
  await withInstallation(root, async (paths, state) => {
    const port = Number(values.port ?? state.port ?? process.env.SESSWIRE_PORT ?? 43129)
    const namespace = values.namespace ?? state.namespace ?? 'local'
    if (!isRouterPort(port) || !namespace.trim() || namespace.length > 128) throw new Error('Invalid port or namespace')
    const record = await integrations(root)
    const terminal = process.stdin.isTTY && process.stdout.isTTY && !values['non-interactive']
      ? createInterface({ input: process.stdin, output: process.stdout }) : undefined
    let selection
    try {
      selection = await selectProducts(values, { ask: terminal?.question.bind(terminal), existing: record.data.products })
    } finally { terminal?.close() }
    const apply = () => configure({ root, current: paths.current, selection, record })
    if (values.uninstall !== undefined) {
      if (selection.all && state.current) {
        if (windows) windowsScript(paths.current, 'stop', port)
        await offline(root, () => {})
      }
      await apply()
      console.log('Removed selected integrations. Program and data retained.')
      return
    }
    const id = values.rollback ? state.previous : await prepareVersion(paths, source, { allowDirty: values['allow-dirty'] })
    if (!id) throw new Error('No previous release available')
    const next = await upgrade({ root, paths, state, id, values, port, namespace, service, apply })
    if (values.startup) windowsScript(paths.current, 'startup', port)
    await prune(paths, next).catch(() => console.warn('Deferred cleanup of older versions.'))
    console.log('Installed Sesswire ' + id + ' at ' + paths.current)
    if (!windows) console.log('Run npm run supervisor from this directory to start the foreground service.')
  }, (paths, state, current) => recoverDatabase(root, paths, state, current, service))
}
