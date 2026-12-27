import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { configure, integrations, migrationChanges, reverseMigration } from './products.js'
import { loadCodexToml } from './codex.js'
import { hasCopilotWrapper } from './copilot.js'
import { selectProducts, selectWindowsStartup } from './selection.js'
import { parseArgs } from 'node:util'
import { localPaths } from '../runtime/config.js'
import { applyProducts, offline, previousRelease, recoverDatabase, upgrade } from './upgrade.js'
import { readOptional } from './files.js'
import { checkRouterEnvironment, readUserEnvironment, routerSettings } from './router-settings.js'
import { configureStartup, installLaunchers, removeStartup } from './startup.js'
import { macService } from './mac-service.js'
import { prepareVersion, prune, withInstallation } from './releases.js'

const source = join(import.meta.dirname, '..', '..')

function windowsScript(directory, script, port, ...args) {
  try {
    execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
      join(directory, 'scripts', script + '.ps1'), ...args], { windowsHide: true, stdio: script === 'stop' ? ['ignore', 'ignore', 'pipe'] : 'ignore',
      env: { ...process.env, SESSWIRE_INSTALL_START: '1', SESSWIRE_URL: 'http://127.0.0.1:' + port, SESSWIRE_PORT: String(port) } })
  } catch (error) {
    // Never relay raw PowerShell output or process arguments to the installer log.
    if (script === 'stop' && error.stderr?.includes('Unexpected Sesswire process command line.')) {
      throw new Error('stop.ps1 refused to stop a process whose command line does not match this installation. ' +
        'Verify the saved supervisor PID and script path. If you started Sesswire from another checkout, ' +
        'run npm run stop in the original checkout, then retry the installer.')
    }
    throw new Error('Failed to run ' + script + '.ps1')
  }
}

async function targetSettings(root, values, state, readUser) {
  const { SESSWIRE_URL, SESSWIRE_PORT, SESSWIRE_NAMESPACE } = process.env
  const env = { SESSWIRE_URL, SESSWIRE_PORT, SESSWIRE_NAMESPACE }
  if (values.port !== undefined) { delete env.SESSWIRE_URL; env.SESSWIRE_PORT = values.port }
  if (values.namespace !== undefined) env.SESSWIRE_NAMESPACE = values.namespace
  const settings = await routerSettings(root, env)
  if (values.rollback) {
    settings.port = state.previousPort ?? settings.port
    settings.namespace = state.previousNamespace ?? settings.namespace
  }
  if (values.uninstall === undefined) checkRouterEnvironment(settings, process.env, readUser)
  return settings
}

export async function install(args, { readUser = readUserEnvironment, startupDirectory,
  platform = process.platform, manageMac = macService, buildVersion = prepareVersion } = {}) {
  const windows = platform === 'win32', mac = platform === 'darwin'
  const { values } = parseArgs({ args, options: {
    port: { type: 'string' }, namespace: { type: 'string' }, startup: { type: 'boolean' }, 'no-startup': { type: 'boolean' },
    products: { type: 'string' }, 'no-auto-join': { type: 'string' }, uninstall: { type: 'string' },
    'accept-experimental': { type: 'boolean' }, 'non-interactive': { type: 'boolean' },
    'confirm-upgrade': { type: 'boolean' }, 'previous-commit': { type: 'string' }, 'confirm-message-loss': { type: 'string' },
    'allow-dirty': { type: 'boolean' }, rollback: { type: 'boolean' }
  } })
  if (values.startup && values['no-startup']) throw new Error('Do not combine --startup and --no-startup.')
  if (!windows && !mac && (values.startup || values['no-startup'])) throw new Error('Login startup requires Windows or macOS.')
  const { root } = localPaths()
  // Reject stale overrides even before creating the installation directories or lock.
  // Recovery under the lock may restore a different router.json, so resolve again there.
  const prior = values.rollback ? await readOptional(join(root, 'app', 'release.json')) : undefined
  let user
  const userSettings = () => user ??= readUser()
  await targetSettings(root, values, JSON.parse(prior ?? '{}'), userSettings)
  const service = windows ? (action, port, identity) => {
    const options = action === 'start' ? ['-Wait', ...(identity?.record ? ['-RecordCandidate'] : [])]
      : identity ? ['-ExpectedPid', String(identity.pid), '-ExpectedStarted', identity.started, '-ExpectedDirectory', identity.directory] : []
    try { windowsScript(source, action, port, ...options) }
    catch (error) {
      if (identity?.pid) throw new Error('Cannot verify or stop the candidate. Check its PID, start time and release directory.')
      throw error
    }
  } : undefined
  await withInstallation(root, async (paths, state) => {
    const settings = await targetSettings(root, values, state, userSettings)
    const { port, namespace } = settings
    const existing = await routerSettings(root)
    let record = await integrations(root)
    const terminal = process.stdin.isTTY && process.stdout.isTTY && !values['non-interactive']
      ? createInterface({ input: process.stdin, output: process.stdout }) : undefined
    let selection, startup
    try {
      const ask = terminal?.question.bind(terminal)
      selection = await selectProducts(values, { ask, existing: record.data.products })
      if (windows) startup = await selectWindowsStartup(values, ask)
    } finally { terminal?.close() }
    if (values.rollback && state.migration) selection = reverseMigration(record, state.migration)
    const migration = migrationChanges(record, selection)
    const apply = async prepare => {
      if ((windows || mac) && values.uninstall === undefined) await installLaunchers(root, platform)
      return configure({ root, current: paths.current, selection, record, prepare, rollback: values.rollback })
    }
    if (values.uninstall !== undefined) {
      if (selection.all && state.current) {
        if (windows) windowsScript(source, 'stop', port)
        if (mac) await manageMac(root, 'stop', { startupDirectory })
        await offline(root, () => {})
      }
      await applyProducts(root, paths, apply)
      if (selection.all && windows) removeStartup(root, { startupDirectory })
      if (selection.all && mac) await manageMac(root, 'disable', { startupDirectory })
      console.log('Removed selected integrations. Program and data retained.')
      return
    }
    const previous = await previousRelease(root, paths, state, values, source)
    const id = values.rollback ? state.previous : await buildVersion(paths, source, { allowDirty: values['allow-dirty'] })
    if (!id) throw new Error('No previous release available')
    const configured = process.env.SESSWIRE_URL || process.env.SESSWIRE_PORT || await readOptional(join(root, 'router.json'))
    const beforeRollback = async prepare => {
      if (!record.data.products.copilot || await hasCopilotWrapper(join(paths.versions, id))) return
      const undo = await configure({ root, current: paths.current, selection: { install: {}, remove: [] },
        record, prepare, withdrawCopilot: true })
      record = await integrations(root)
      return undo
    }
    const next = await upgrade({ root, paths, state, id, values, port, namespace, service, apply, previous, beforeRollback,
      previousSettings: configured ? existing : settings, migration })
    if (windows) configureStartup(root, { startupDirectory, enabled: startup })
    await prune(paths, next).catch(() => console.warn('Deferred cleanup of older versions.'))
    console.log('Installed Sesswire ' + id + ' at ' + paths.current)
    // A login job only runs a committed version. Never start it inside upgrade's rollback window.
    if (mac) {
      const action = values.startup ? 'enable' : values['no-startup'] ? 'disable' : 'refresh'
      const started = await manageMac(root, action, { startupDirectory })
      if (started) console.log('Sesswire background service is healthy. Login startup configured.')
      else console.log('Run npm run start:background for this session or npm run service -- enable for login startup.')
    } else if (!windows) console.log('Run npm run supervisor from this directory to start the foreground service.')
  }, (paths, state, current) => {
    // Resolve from verified version directories before recovery unlinks the candidate.
    const versions = [current, state.current, state.previous].filter(Boolean)
    loadCodexToml(...versions.map(id => join(paths.versions, id)))
    return recoverDatabase(root, paths, state, current, service, values['confirm-message-loss'], async plan => {
      if (!plan) return
      const record = await integrations(root)
      await configure({ root, current: paths.current, selection: reverseMigration(record, plan), record, rollback: true })
    })
  })
}
