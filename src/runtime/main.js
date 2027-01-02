import { NetworkService } from '../network/service.js'
import { Router } from '../core/router.js'
import { Store } from '../core/store.js'
import { createRouterServer } from '../transport/server.js'
import { ensureDataDirectory, ensureNodeId, loadLocalConfig, localPaths, readNodeId, readOrCreateToken } from './config.js'
import { isRouterPort } from './port.js'
import { acquireInstanceLock } from './instance-lock.js'
import { isMain } from './is-main.js'
import { createConsoleAuth } from './console-auth.js'

export const SHUTDOWN_MESSAGE = Object.freeze({ type: 'sesswire:shutdown' })
export const READY_MESSAGE = Object.freeze({ type: 'sesswire:ready' })

export async function startSesswire({ env = process.env, port = Number(env.SESSWIRE_PORT || 43129) } = {}) {
  if (port !== 0 && !isRouterPort(port)) throw new TypeError('SESSWIRE_PORT must be a usable local HTTP port')
  const { root, tokenPath, observerTokenPath, adminTokenPath, databasePath, token, observerToken, adminToken, nodeIdPath } = await loadLocalConfig(env)
  const lock = acquireInstanceLock(databasePath)
  let store, network
  try {
    store = new Store(databasePath, { nodeId: await readNodeId(nodeIdPath) })
    const { nodeId } = store
    await ensureNodeId(nodeIdPath, nodeId)
    const router = new Router(store)
    network = new NetworkService(root, nodeId)
    network.attachStore(store)
    const consoleAuth = createConsoleAuth({ root })
    await consoleAuth.initialize()
    const server = createRouterServer({ router, store, token, observerToken, adminToken, network, consoleAuth })
    // A saved LAN binding must never displace the loopback management API.
    const address = await server.listen(port)
    await network.restore()
    let closing
    return {
      endpoint: `http://127.0.0.1:${address.port}`,
      databasePath, tokenPath, observerTokenPath, adminTokenPath, lockPath: lock.path, nodeId, consoleUrl: `http://127.0.0.1:${address.port}/console/`,
      close() { return closing ??= (async () => {
        try { await Promise.all([server.close(), network.close()]) } finally { try { store.close() } finally { lock.close() } }
      })() }
    }
  } catch (error) {
    await network?.close()
    try { store?.close() } finally { lock.close() }
    throw error
  }
}

if (isMain(import.meta)) {
  const args = process.argv.slice(2)
  const printToken = args.includes('--print-token')
  if (args.some(arg => arg !== '--print-token') || args.filter(arg => arg === '--print-token').length > 1) {
    process.stderr.write('Usage: node src/runtime/main.js [--print-token]\n')
    process.exitCode = 2
  } else {
    let application
    try {
      // The token is shown only on an explicit local request so adapters can be configured
      // without editing or reusing any provider credential.
      if (printToken) {
        const paths = localPaths(process.env)
        await ensureDataDirectory(paths.root)
        const token = await readOrCreateToken(paths.tokenPath)
        process.stdout.write(token + '\n')
      } else {
        let stopping = false
        let closing
        const removeHandlers = () => {
          process.off('SIGINT', onSignal)
          process.off('SIGTERM', onSignal)
          process.off('message', onMessage)
          process.off('disconnect', onSignal)
        }
        const stop = () => {
          stopping = true
          if (!application) return Promise.resolve()
          return closing ??= (async () => {
            try { await application.close() }
            finally { removeHandlers(); if (process.connected) process.disconnect() }
          })()
        }
        const onSignal = () => { void stop().catch(() => { process.exitCode = 1 }) }
        const onMessage = message => {
          if (message && typeof message === 'object' && Object.keys(message).length === 1 && message.type === SHUTDOWN_MESSAGE.type) onSignal()
        }
        process.on('SIGINT', onSignal)
        process.on('SIGTERM', onSignal)
        if (process.send) {
          process.on('message', onMessage)
          process.on('disconnect', onSignal)
          if (!process.connected) stopping = true
        }
        try {
          application = await startSesswire()
          if (stopping || (process.send && !process.connected)) await stop()
          else {
            process.stdout.write(`Sesswire listening at ${application.endpoint}\n`)
            process.stdout.write(`Local database: ${application.databasePath}\n`)
            process.stdout.write(`Console: ${application.consoleUrl} (open with node src/cli/index.js console)\n`)
            if (process.send) {
              try { process.send(READY_MESSAGE, error => { if (error) onSignal() }) }
              catch { await stop() }
            }
          }
        } catch (error) {
          removeHandlers()
          if (process.connected) process.disconnect()
          throw error
        }
      }
    } catch (error) {
      process.stderr.write(`Sesswire startup failed: ${error.message}\n`)
      process.exitCode = 1
      await application?.close().catch(() => {})
    }
  }
}
