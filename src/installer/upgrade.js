import { rm } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { isRouterPort } from '../runtime/port.js'
import { acquireInstanceLock, acquireSupervisorLock } from '../runtime/instance-lock.js'
import { inspect, messageLoss, migrate, rehearse, restore, snapshot, verify } from './database.js'
import { readOptional, writeJson } from './files.js'
import { activate } from './releases.js'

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

async function healthy(root, port) {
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

export async function upgrade({ root, paths, state, id, values, port, namespace, service, apply }) {
  const target = join(paths.versions, id)
  const previousPort = state.port ?? port
  const wasRunning = await running(root)
  if (wasRunning && !service) throw new Error('Stop the foreground supervisor with Ctrl+C first.')
  const before = await inspect(root)
  const changed = id !== state.current || previousPort !== port || state.namespace !== namespace
  if (!changed) {
    const undo = await apply()
    try { service?.('start', port) } catch (error) { await undo(); throw error }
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
  const rollback = values.rollback && state.backup ? join(root, 'backups', state.backup) : undefined
  if (values.rollback && (!rollback || basename(rollback) !== state.backup)) throw new Error('Missing rollback snapshot')
  const candidate = rollback ?? trial
  await rehearse(candidate, target)
  if (rollback) confirmLoss(root, rollback, values['confirm-message-loss'])
  await writeJson(join(trial, 'upgrade.json'), { ...before, pid, healthy: wasRunning, port: previousPort, release: state.current })
  if (wasRunning) service('stop', previousPort)
  let saved, undo, started = false, touched = false
  const marker = join(paths.app, 'restore.json')
  try {
    saved = await offline(root, async () => {
      if (service) await checkPort(previousPort)
      if (rollback) confirmLoss(root, rollback, values['confirm-message-loss'])
      return wasRunning ? snapshot(root) : trial
    })
    const baseline = rollback ?? saved
    const metadata = { port, namespace, backup: basename(saved) }
    const next = await activate(paths, state, id, { metadata, check: async () => {
      undo = await apply()
      await offline(root, async () => {
        await writeJson(marker, { backup: basename(saved), release: id, port, namespace, restart: wasRunning })
        touched = true
        if (rollback) await restore(root, rollback)
        await migrate(root, target)
        await verify(root, baseline)
      })
      if (service) {
        service('start', port)
        started = true
        if (!await healthy(root, port)) throw new Error('Router health check failed')
        await verify(root, baseline)
      }
      if (id === state.current) await writeJson(paths.record, { ...state, port, namespace })
    }, abort: () => {
      if (started) {
        service('stop', port)
        started = false
      }
    } })
    await rm(marker, { force: true }).catch(() => console.warn('Check the installation recovery marker.'))
    return next
  } catch (error) {
    try {
      if (started) throw error // Stop failed. Preserve the link and recovery marker for the next attempt.
      if (touched) {
        await offline(root, () => restore(root, saved))
        await rm(marker, { force: true })
      }
    } finally { await undo?.() }
    if (wasRunning) service('start', previousPort)
    throw error
  }
}

export async function recoverDatabase(root, paths, state, current, service) {
  const marker = join(paths.app, 'restore.json')
  const data = await readOptional(marker)
  if (!data) return
  const { backup, release, port, namespace, restart } = JSON.parse(data)
  const committed = state.current === release && (port === undefined || port === state.port) &&
    (namespace === undefined || namespace === state.namespace)
  if (!committed) {
    if (!/^database-[a-zA-Z0-9]+$/.test(backup) || (current && current !== state.current && current !== release)) {
      throw new Error('Invalid recovery snapshot')
    }
    if (current && current === release && service) {
      if (await readOptional(join(paths.versions, current, '.installed')) !== current) throw new Error('Unverified recovery release')
      await service('stop', port ?? state.port)
    }
    await offline(root, () => restore(root, join(root, 'backups', backup)))
  }
  return async () => {
    await rm(marker)
    if (!committed && restart && state.current && isRouterPort(state.port)) await service?.('start', state.port)
  }
}
