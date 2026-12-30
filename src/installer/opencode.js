import { lstat, mkdir, readdir, rmdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { readOptional } from './files.js'
import { readJson } from './json.js'
import { isolated } from './plugins.js'

export const entries = ['server.ts', 'tui.ts']

export function openCodeDirectory(env) {
  const config = env.OPENCODE_CONFIG_DIR || join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'opencode')
  return resolve(config, 'plugins', 'sesswire')
}

function conflict(reason) {
  throw new Error('OpenCode plugin conflict: ' + reason + '. Check the existing sesswire plugin before retrying.')
}

async function stat(path) {
  try { return await lstat(path) }
  catch (error) { if (error.code !== 'ENOENT') throw error }
}

// A junction replacing either plugin directory must not redirect a later
// uninstall or interrupted write into another profile.
export async function checkPluginPath(directory, desktop = false) {
  const paths = [dirname(directory), directory]
  if (desktop) {
    const profile = dirname(dirname(directory))
    // A rooted Drive profile has an additional data/ segment beneath the supplied root.
    paths.unshift(dirname(profile), profile)
    // The macOS stable profile has one more ancestor below HOME.
    if (basename(dirname(profile)) === 'Application Support') paths.unshift(dirname(dirname(profile)))
  }
  for (const path of paths) {
    const entry = await stat(path)
    if (entry && !entry.isDirectory()) conflict('expected a directory, not a file or link, at ' + path)
  }
}

export async function removeEmptyPlugin(directory) {
  try { await rmdir(directory) }
  catch (error) { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error }
}

function checkSettings(text, source) {
  if (!text) return
  let settings
  try { settings = readJson(text) } catch { conflict('cannot check plugin registrations in ' + source) }
  const plugins = settings.plugin ?? []
  const values = Array.isArray(plugins) ? plugins : typeof plugins === 'string' ? [plugins] : Object.keys(plugins)
  for (const value of values) {
    const specifier = Array.isArray(value) ? value[0] : value
    if (typeof specifier === 'string' && /(?:^|[\\/])sesswire(?:$|[@\\/.])/i.test(specifier)) {
      conflict('sesswire is already registered in ' + source)
    }
  }
}

async function checkRegistrations(directory, env, owned) {
  const config = dirname(dirname(directory))
  const paths = ['opencode.json', 'opencode.jsonc', 'tui.json', 'tui.jsonc', 'config.json'].map(name => join(config, name))
  if (env.OPENCODE_CONFIG) paths.push(resolve(env.OPENCODE_CONFIG))
  checkSettings(env.OPENCODE_CONFIG_CONTENT, 'OPENCODE_CONFIG_CONTENT')
  for (const path of paths) checkSettings(await readOptional(path), path)
  for (const folder of ['plugins', 'plugin']) {
    const path = join(config, folder)
    let names
    try { names = await readdir(path) }
    catch (error) {
      if (error.code === 'ENOENT') continue
      throw error
    }
    for (const name of names) {
      if (owned && folder === 'plugins' && name === 'sesswire') continue
      if (/^sesswire(?:\.[cm]?[jt]sx?)?$/i.test(name)) conflict('existing ' + join(path, name))
    }
  }
}

export async function hasOpenCodeAdapter(current) {
  return !!await stat(join(current, 'src', 'adapters', 'opencode'))
}

// The host supplies @opencode/plugin and solid-js in this directory. The
// implementation must continue to resolve through the stable current link.
export async function openCodeEntries({ directory, current, files, changes, env, run }) {
  await checkRegistrations(directory, env, changes.length > 0)
  const adapter = current && join(current, 'src', 'adapters', 'opencode')
  for (const file of Object.values(files)) {
    const prior = changes.find(item => item.file === file.name)
    if (prior && prior.path !== file.path) conflict('use the original OpenCode configuration directory')
    if (changes.length && (!prior || file.original === undefined || file.original !== prior.edits[0]?.after)) {
      conflict('the installed ' + file.name + ' was changed or removed')
    }
    if (!prior && file.original !== undefined) conflict('existing ' + file.name)
    // A rollback can verify existing entries without a replacement adapter.
    if (!adapter) continue
    const source = await readOptional(join(adapter, file.name))
    if (!source) throw new Error('OpenCode adapter is missing ' + file.name + ' in the selected release.')
    file.text = source.replace(/(\bfrom\s+)["'](\.\.?\/[^"']+)["']/g,
      (_, from, path) => from + JSON.stringify(pathToFileURL(join(adapter, path)).href))
    file.edits.push({ after: file.text })
  }
  await validateOpenCode(files, run)
}

export async function validateOpenCode(files, run) {
  await isolated(async home => {
    const plugin = join(home, 'config', 'plugins', 'sesswire')
    await mkdir(plugin, { recursive: true })
    for (const file of Object.values(files)) await writeFile(join(plugin, file.name), file.text)
    const output = await run('opencode', ['plugin', 'list', '--standalone'], home)
    if (!output.split('\n').some(line => line.trimEnd().endsWith(plugin))) {
      throw new Error('OpenCode could not validate the local sesswire plugin in an isolated profile.')
    }
  })
}
