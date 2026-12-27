// Installed in bin/ so a rollback can target a release predating this launcher.
import { readFile, realpath } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { readOptional } from './src/installer/files.js'
import { routerSettings } from './src/installer/router-settings.js'

try {
  // Node resolves symlinks in import.meta.dirname. Preserve the launch path so
  // localPaths() still opens the original Sesswire folder after a data move.
  const root = dirname(dirname(process.argv[1]))
  const physical = dirname(import.meta.dirname)
  if (basename(root) !== 'Sesswire' || await realpath(root) !== physical) throw new Error()
  const app = join(physical, 'app')
  if (await readOptional(join(app, 'restore.json')) !== undefined) throw new Error()
  const state = JSON.parse(await readFile(join(app, 'release.json'), 'utf8'))
  const current = await realpath(join(app, 'current'))
  if (dirname(current) !== join(app, 'versions') || basename(current) !== state.current ||
      await readOptional(join(current, '.installed')) !== state.current) throw new Error()
  const { port } = await routerSettings(root, {})
  if (state.port !== undefined && state.port !== port) throw new Error()
  const { startSupervisor } = await import(pathToFileURL(join(current, 'src/runtime/supervisor.js')).href)
  const supervisor = await startSupervisor({ port, env: { ...process.env, LOCALAPPDATA: dirname(root) }, onEvent(event) {
    if (event.type === 'healthy') console.log('Sesswire router healthy at http://127.0.0.1:' + port)
    if (event.type === 'restart-scheduled') console.error('Sesswire router restarting in ' + event.delayMs + ' ms.')
  } })
  const stop = () => { void supervisor.close().catch(() => { process.exitCode = 1 }) }
  process.on('SIGTERM', stop)
  process.on('SIGINT', stop)
  if ((await supervisor.done).phase === 'failed') throw new Error()
} catch {
  console.error('Sesswire could not start. Check router.json, the port and app/current. Run the installer to recover an interrupted switch.')
  process.exitCode = 1
}
