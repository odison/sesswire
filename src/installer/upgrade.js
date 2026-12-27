import { rm } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { isRouterPort } from '../runtime/port.js'
import { acquireInstanceLock, acquireSupervisorLock } from '../runtime/instance-lock.js'
import { inspect, messageLoss, migrate, rehearse, restore, snapshot, verify } from './database.js'
import { readOptional, writeJson } from './files.js'
import { activate, preparePrevious } from './releases.js'
import { verifyPrevious } from './legacy.js'
import { writeRouterSettings } from './router-settings.js'
import { recoverProducts } from './products.js'

export async function offline(root, run) {
  const path = join(root, 'router.sqlite')
  const supervisor = acquireSupervisorLock(path)
  try {
    const instance = acquireInstanceLock(path)
    try { return await run() } finally { instance.close() }
  } finally { supervisor.close() }
}

async function running(root) {
  try { return await offline(root, () => false) }
  catch (error) {
    if (error.code === 'SESSWIRE_SUPERVISOR_RUNNING') return true
    throw error
  }
}

async function checkPort(port) {
  const server = createServer()
  server.listen(port, '127.0.0.1')
  await once(server, 'listening')
  await new Promise(resolve => server.close(resolve))
}

export async function healthy(root, port) {
  const token = (await readOptional(join(root, 'router.token')))?.trim()
  if (!token) return false
  try {
    const response = await fetch('http://127.0.0.1:' + port + '/v1/health', {
      method: 'POST', body: '{}', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      redirect: 'error', signal: AbortSignal.timeout(3000)
    })
    return response.ok && (await response.json()).ready === true
  } catch { return false }
}

function confirmLoss(root, saved, value) {
  const count = messageLoss(root, saved)
  if (count && value !== String(count)) {
    throw new Error('Rollback would discard ' + count + ' messages. Review the backup and repeat with --confirm-message-loss ' + count + ' to proceed.')
  }
}

export async function previousRelease(root, paths, state, values, source) {
  const commit = values['previous-commit']
  if (commit !== undefined && (state.current || values.rollback || values.uninstall !== undefined)) {
    throw new Error('--previous-commit is only valid for the first migration from a checkout.')
  }
  if (state.current || (commit === undefined && !await running(root))) return null
  const id = await preparePrevious(paths, source, commit)
  await verifyPrevious(root, join(paths.versions, id))
  return id
}

function candidateIdentity(journal, paths, current) {
  const candidate = journal.candidate
  if (!candidate || !Number.isSafeInteger(candidate.pid) || candidate.pid <= 0 ||
      typeof candidate.started !== 'string' || !/^[1-9][0-9]{15,18}$/.test(candidate.started) ||
      current !== journal.release || candidate.directory !== join(paths.versions, current)) {
    throw new Error('Cannot verify candidate PID, start time and version directory. Refusing to stop.')
  }
  return candidate
}

async function restoreProducts(root, marker, products, databaseBackup) {
  try { await recoverProducts(root, products) }
  catch (error) {
    if (!/^(Damaged|Invalid) product backup/.test(error.message)) throw error
    const backups = join(root, 'backups')
    const directory = typeof products?.backup === 'string' && /^products-[a-zA-Z0-9]+$/.test(products.backup)
      ? join(backups, products.backup) : backups
    // Only release recovery has taken the router offline. A product-only
    // operation can fail while the current supervisor is still running.
    const status = databaseBackup ? ' The router is stopped. Keep it stopped until recovery succeeds.' +
      ' Database backup at ' + databaseBackup + '.' : ''
    throw new Error('Damaged product backup at ' + directory + '.' + status + ' Recovery record retained at ' + marker +
      '. Verify the record and repair the backup, then rerun the installer.')
  }
}

// With no release switch, removing the journal commits the product changes.
// Never restore a live database for a product-only operation.
export async function applyProducts(root, paths, apply, finish) {
  const marker = join(paths.app, 'restore.json')
  let products, undo
  try {
    undo = await apply(async saved => {
      await writeJson(marker, { phase: 'products', products: saved })
      products = saved
    })
    await finish?.()
  } catch (error) {
    if (products) {
      await restoreProducts(root, marker, products)
      await rm(marker)
    } else await undo?.()
    throw error
  }
  if (products) await rm(marker)
}

export async function upgrade({ root, paths, state, id, values, port, namespace, service, apply,
  previous, migration, previousSettings, beforeRollback }) {
  const target = join(paths.versions, id)
  const previousPort = state.port ?? previousSettings?.port ?? port
  const previousNamespace = state.namespace ?? previousSettings?.namespace ?? namespace
  const wasRunning = await running(root)
  if (wasRunning && !service) {
    throw new Error('Stop the foreground supervisor with Ctrl+C first. If it is a background service, run npm run stop.')
  }
  if (wasRunning && !state.current && !previous) throw new Error('Missing verified --previous-commit')
  const before = await inspect(root)
  const changed = id !== state.current || previousPort !== port || state.namespace !== namespace
  if (!changed) {
    await applyProducts(root, paths, apply, async () => {
      await writeRouterSettings(root, { port, namespace })
      await service?.('start', port)
    })
    return state
  }
  if (!values.rollback && (wasRunning || before.version) && !values['confirm-upgrade']) {
    throw new Error('Existing router or database detected. Confirm this upgrade explicitly with --confirm-upgrade.')
  }
  const pid = wasRunning ? Number(await readOptional(join(root, 'supervisor.pid'))) : null
  if (wasRunning && (!Number.isSafeInteger(pid) || pid < 1 || !await healthy(root, previousPort))) {
    throw new Error('Cannot verify the existing supervisor and health endpoint. Stop it from its original directory first.')
  }
  const trial = await snapshot(root)
  if (values.rollback && !/^database-[a-zA-Z0-9]+$/.test(state.backup)) throw new Error('Missing rollback snapshot')
  const rollback = values.rollback ? join(root, 'backups', state.backup) : undefined
  const loss = values['confirm-message-loss']
  await rehearse(rollback ?? trial, target)
  if (rollback) confirmLoss(root, rollback, loss)
  await writeJson(join(trial, 'upgrade.json'), { ...before, pid, healthy: wasRunning, port: previousPort, release: state.current ?? previous })
  if (wasRunning) await service('stop', previousPort)
  const marker = join(paths.app, 'restore.json')
  let saved, undo, undoWithdrawal
  const journal = { previous: state.current ?? previous ?? null, previousPort, previousNamespace,
    release: id, port, namespace, restart: wasRunning, phase: 'prepared', candidate: null, products: null, migration }
  try {
    saved = await offline(root, async () => {
      if (service) await checkPort(previousPort)
      if (rollback) confirmLoss(root, rollback, loss)
      return wasRunning ? snapshot(root) : trial
    })
    journal.backup = basename(saved)
    await writeJson(marker, journal)
    if (previous) state = await activate(paths, state, previous, { metadata: { port: previousPort, namespace: previousNamespace } })
  } catch (error) {
    // The old checkout can have changed. Never let it open the restored database.
    if (previous && !state.current) state = await activate(paths, state, previous, { metadata: { port: previousPort, namespace: previousNamespace } })
    await rm(marker, { force: true })
    if (wasRunning) await service('start', previousPort)
    throw error
  }
  const baseline = rollback ?? saved
  const metadata = { port, namespace, backup: journal.backup, previousPort, previousNamespace,
    ...(state.current?.startsWith('previous-') ? { migration } : {}) }
  const prepare = key => async products => {
    journal[key] = products
    await writeJson(marker, journal)
  }
  const beforeSwitch = rollback && beforeRollback ? async () => {
    undoWithdrawal = await beforeRollback(prepare('withdrawnProducts'))
  } : undefined
  const recoverData = (paths, state, current) => recoverDatabase(root, paths, state, current, service, undefined,
    undo, undoWithdrawal)
  const next = await activate(paths, state, id, { metadata, beforeSwitch, recoverData, check: async () => {
    await offline(root, async () => {
      journal.phase = 'migrating'
      await writeJson(marker, journal)
      if (rollback) await restore(root, rollback)
      await migrate(root, target)
      await verify(root, baseline)
      await writeRouterSettings(root, { port, namespace })
    })
    undo = await apply(prepare('products'))
    if (service) {
      journal.phase = 'starting'
      await writeJson(marker, journal)
      await service('start', port, { record: true })
      if (!await healthy(root, port)) throw new Error('Router health check failed')
      await verify(root, baseline)
    }
    if (id === state.current) await writeJson(paths.record, { ...state, port, namespace })
  } })
  await rm(marker, { force: true }).catch(() => console.warn('Check the installation recovery marker.'))
  return next
}

export async function recoverDatabase(root, paths, state, current, service, loss, undoProducts, undoWithdrawal) {
  const marker = join(paths.app, 'restore.json')
  const data = await readOptional(marker)
  if (!data) return
  const journal = JSON.parse(data)
  if (journal.phase === 'products') return async () => {
    await restoreProducts(root, marker, journal.products)
    await rm(marker)
  }
  const { backup, release, port, namespace, restart, previous, previousPort, previousNamespace } = journal
  const committed = state.current === release && (port === undefined || port === state.port) &&
    (namespace === undefined || namespace === state.namespace)
  if (committed) return async () => { await rm(marker) }
  if (!/^database-[a-zA-Z0-9]+$/.test(backup) || (current && current !== state.current && current !== release && current !== previous) ||
      (state.current && previous !== undefined && state.current !== previous) || (!state.current && previous && !/^previous-(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(previous))) {
    throw new Error('Invalid recovery snapshot or release')
  }
  const saved = join(root, 'backups', backup)
  if (journal.phase === 'starting' || journal.phase === undefined) confirmLoss(root, saved, loss)
  if (await running(root)) {
    if (!service || !current || await readOptional(join(paths.versions, current, '.installed')) !== current) {
      throw new Error('Cannot verify the running candidate. Refusing to stop.')
    }
    const identity = candidateIdentity(journal, paths, current)
    if (Number(await readOptional(join(root, 'supervisor.pid'))) !== identity.pid) throw new Error('Candidate PID changed. Refusing to stop.')
    await service('stop', port, identity)
  }
  await offline(root, async () => {
    if (service && isRouterPort(port)) await checkPort(port)
    if (journal.phase === 'starting' || journal.phase === undefined) {
      confirmLoss(root, saved, loss)
      await writeJson(marker, { ...journal, phase: 'restoring' })
    }
    await restore(root, saved)
  })
  return async () => {
    if (!state.current && previous) {
      state = await activate(paths, state, previous, { metadata: { port: previousPort, namespace: previousNamespace } })
    }
    if (state.current && state.current.startsWith('previous-')) await writeRouterSettings(root, state)
    if (journal.products) await restoreProducts(root, marker, journal.products, saved)
    else await undoProducts?.(journal.products === undefined ? journal.migration : undefined)
    if (journal.withdrawnProducts) {
      // Do not replay the later edits if interrupted while restoring the earlier ones.
      if (journal.products) await writeJson(marker, { ...journal, phase: 'restoring', products: null })
      await restoreProducts(root, marker, journal.withdrawnProducts, saved)
    } else await undoWithdrawal?.()
    await rm(marker)
    if (restart && state.current && isRouterPort(state.port)) await service?.('start', state.port)
    return state
  }
}
