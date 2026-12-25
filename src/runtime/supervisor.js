import { spawn } from 'node:child_process'
import { request } from 'node:http'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadLocalConfig } from './config.js'
import { isRouterPort } from './port.js'
import { acquireSupervisorLock } from './instance-lock.js'
import { READY_MESSAGE, SHUTDOWN_MESSAGE } from './main.js'

const mainScript = fileURLToPath(new URL('./main.js', import.meta.url))
const positiveInteger = value => Number.isSafeInteger(value) && value > 0

function probeHealth(endpoint, token, timeoutMs) {
  return new Promise(resolve => {
    let finished = false
    let size = 0
    const chunks = []
    const complete = healthy => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      resolve(healthy)
    }
    const req = request(endpoint + '/v1/health', { method: 'POST', agent: false, headers: {
      authorization: 'Bearer ' + token, 'content-type': 'application/json', 'content-length': 2
    } }, res => {
      res.on('data', chunk => {
        size += chunk.length
        if (size > 4096) { complete(false); res.destroy(); return }
        chunks.push(chunk)
      })
      res.on('error', () => complete(false))
      res.on('end', () => {
        try { complete(res.statusCode === 200 && JSON.parse(Buffer.concat(chunks).toString('utf8')).ready === true) }
        catch { complete(false) }
      })
    })
    const timer = setTimeout(() => { complete(false); req.destroy() }, timeoutMs)
    req.on('error', () => complete(false))
    req.end('{}')
  })
}

export async function startSupervisor({
  env = process.env, port = Number(env.SESSWIRE_PORT || 43129),
  probeIntervalMs = 2000, probeTimeoutMs = 1000, failureThreshold = 3, startupGraceMs = 10000,
  shutdownTimeoutMs = 5000, restartBaseMs = 1000, restartMaxMs = 30000, maxRestarts = 10, stableHealthyMs = 60000,
  childScript = mainScript, childArgs = [], onEvent = () => {}
} = {}) {
  if (!isRouterPort(port)) throw new TypeError('SESSWIRE_PORT must be a fixed, usable local HTTP port')
  if (![probeIntervalMs, probeTimeoutMs, failureThreshold, startupGraceMs, shutdownTimeoutMs, restartBaseMs, restartMaxMs, stableHealthyMs].every(positiveInteger) ||
      restartMaxMs < restartBaseMs || !Number.isSafeInteger(maxRestarts) || maxRestarts < 0) throw new TypeError('Invalid supervisor timing or restart limit')
  if (typeof childScript !== 'string' || !childScript || !Array.isArray(childArgs) || childArgs.some(arg => typeof arg !== 'string') || typeof onEvent !== 'function') throw new TypeError('Invalid supervisor child options')
  const childEnv = { ...process.env, ...env, SESSWIRE_PORT: String(port) }
  const { token, databasePath } = await loadLocalConfig(childEnv)
  const supervisorLock = acquireSupervisorLock(databasePath)
  const endpoint = 'http://127.0.0.1:' + port
  const state = { phase: 'starting', childPid: null, starts: 0, restarts: 0, consecutiveFailures: 0, lastError: null }
  let current = null
  let timer
  let closing = false
  let closed
  let settle
  let restartBudgetUsed = 0
  const done = new Promise(resolve => { settle = resolve })
  const snapshot = () => ({ ...state })
  const emit = event => { try { onEvent({ ...event, status: snapshot() }) } catch {} }

  function finish(phase) {
    clearTimeout(timer)
    state.phase = phase
    state.childPid = null
    supervisorLock.close()
    settle(snapshot())
  }
  function restart(reason) {
    if (closing) return
    state.lastError = reason
    if (restartBudgetUsed >= maxRestarts) {
      state.lastError = 'Router restart budget exhausted: ' + reason
      emit({ type: 'restart-exhausted', reason })
      finish('failed')
      return
    }
    const delayMs = Math.min(restartMaxMs, restartBaseMs * 2 ** Math.min(restartBudgetUsed, 30))
    restartBudgetUsed++
    state.restarts++
    state.phase = 'backoff'
    emit({ type: 'restart-scheduled', reason, delayMs })
    timer = setTimeout(launch, delayMs)
  }
  async function stopOwned(record, reason) {
    if (record.stopping) return record.stopping
    record.stopping = (async () => {
      if (record.exited) return
      if (record.child.connected) {
        try { record.child.send(SHUTDOWN_MESSAGE, () => {}) } catch {}
      }
      let deadline
      const graceful = await Promise.race([record.exit.then(() => true), new Promise(resolve => { deadline = setTimeout(() => resolve(false), shutdownTimeoutMs) })])
      clearTimeout(deadline)
      if (graceful) return
      // ChildProcess.kill addresses only this owned process; no PID-file lookup
      // or process-name search can target a preexisting user's router.
      if (!record.exited && record.child.kill('SIGKILL')) emit({ type: 'child-killed', pid: record.child.pid, reason })
      await record.exit
    })()
    return record.stopping
  }
  async function check(record) {
    if (closing || current !== record || record.exited || record.stopping) return
    if (!record.ready) {
      const remaining = startupGraceMs - (Date.now() - record.startedAt)
      if (remaining > 0) {
        timer = setTimeout(() => { void check(record) }, Math.min(probeIntervalMs, remaining))
        return
      }
      state.phase = 'restarting'
      state.lastError = 'Router child did not report ready before its startup deadline'
      emit({ type: 'startup-timeout', pid: record.child.pid })
      await stopOwned(record, 'startup-timeout')
      if (!closing && current === record) { current = null; state.childPid = null; restart('Router child did not report ready before its startup deadline') }
      return
    }
    const healthy = await probeHealth(endpoint, token, probeTimeoutMs)
    if (closing || current !== record || record.exited || record.stopping) return
    if (healthy) {
      record.healthySince ??= Date.now()
      if (restartBudgetUsed > 0 && Date.now() - record.healthySince >= stableHealthyMs) {
        restartBudgetUsed = 0
        emit({ type: 'restart-budget-reset', pid: record.child.pid })
      }
      state.consecutiveFailures = 0
      state.lastError = null
      if (state.phase !== 'healthy') { state.phase = 'healthy'; emit({ type: 'healthy', pid: record.child.pid }) }
    } else {
      record.healthySince = null
      if (state.phase === 'healthy' || Date.now() - record.startedAt >= startupGraceMs) {
        state.consecutiveFailures++
        if (state.consecutiveFailures >= failureThreshold) {
          state.phase = 'restarting'
          state.lastError = 'Authenticated local health probe failed'
          emit({ type: 'health-failed', pid: record.child.pid })
          await stopOwned(record, 'health-failed')
          if (!closing && current === record) { current = null; state.childPid = null; restart('Authenticated local health probe failed') }
          return
        }
      }
    }
    timer = setTimeout(() => { void check(record) }, probeIntervalMs)
  }
  function launch() {
    if (closing) return
    state.phase = 'starting'
    state.consecutiveFailures = 0
    state.starts++
    const child = spawn(process.execPath, [childScript, ...childArgs], {
      env: childEnv, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc']
    })
    const record = { child, startedAt: Date.now(), ready: false, healthySince: null, exited: false, stopping: null, error: false }
    current = record
    state.childPid = child.pid ?? null
    child.stdout.resume()
    child.stderr.resume()
    child.on('error', () => { record.error = true })
    child.on('message', message => {
      if (closing || current !== record || record.exited || record.stopping || record.ready ||
          !message || typeof message !== 'object' || Object.keys(message).length !== 1 || message.type !== READY_MESSAGE.type) return
      record.ready = true
      clearTimeout(timer)
      timer = setTimeout(() => { void check(record) }, 0)
    })
    record.exit = new Promise(resolve => {
      child.once('close', (code, signal) => {
        record.exited = true
        if (current === record) state.childPid = null
        emit({ type: 'child-exit', pid: child.pid ?? null, code, signal })
        resolve({ code, signal })
        if (current !== record || closing || record.stopping) return
        clearTimeout(timer)
        current = null
        restart(record.error ? 'Router child could not start' : 'Router child exited')
      })
    })
    emit({ type: 'child-started', pid: child.pid ?? null })
    timer = setTimeout(() => { void check(record) }, 0)
  }
  try { launch() } catch (error) { supervisorLock.close(); throw error }
  return {
    endpoint, done, get status() { return snapshot() },
    close() {
      return closed ??= (async () => {
        closing = true
        clearTimeout(timer)
        if (state.phase === 'failed') return
        state.phase = 'stopping'
        if (current) await stopOwned(current, 'shutdown')
        current = null
        finish('stopped')
      })()
    }
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url).toLowerCase() === resolve(process.argv[1]).toLowerCase()) {
  if (process.argv.length !== 2) {
    process.stderr.write('Usage: node src/runtime/supervisor.js\n')
    process.exitCode = 2
  } else {
    try {
      const supervisor = await startSupervisor({ onEvent: event => {
        if (event.type === 'healthy') process.stdout.write('Sesswire router healthy at ' + 'http://127.0.0.1:' + Number(process.env.SESSWIRE_PORT || 43129) + '\n')
        else if (event.type === 'restart-scheduled') process.stderr.write('Sesswire router restarting in ' + event.delayMs + ' ms.\n')
      } })
      const stop = () => { void supervisor.close().catch(() => { process.exitCode = 1 }) }
      process.on('SIGINT', stop)
      process.on('SIGTERM', stop)
      const result = await supervisor.done
      process.off('SIGINT', stop)
      process.off('SIGTERM', stop)
      if (result.phase === 'failed') { process.stderr.write('Sesswire supervision stopped after its restart budget was exhausted.\n'); process.exitCode = 1 }
    } catch {
      process.stderr.write('Sesswire supervisor could not start. Check the local configuration and port.\n')
      process.exitCode = 1
    }
  }
}
