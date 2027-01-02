import { lstat, readdir, readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { desktopPluginFiles } from '../adapters/opencode/desktop-plugin.js'
import { macDesktopRoot } from './opencode-macos.js'

export const desktop = 'opencode-desktop'
export const desktopEntries = ['init.js', 'plugin.toml']
const id = 'sesswire-desktop'

function profile(env, kind, platform) {
  const root = env.RUNE_DIRS_ROOT || (platform === 'darwin' ? macDesktopRoot(env.HOME) : env.APPDATA)
  if (!root || !isAbsolute(root)) throw new Error('OpenCode Desktop requires an absolute APPDATA or RUNE_DIRS_ROOT.')
  return env.RUNE_DIRS_ROOT ? join(root, kind, 'rune-opencode') : join(root, 'rune-opencode.stable')
}

export function desktopDirectory(env, platform = process.platform) {
  return join(profile(env, 'data', platform), 'plugins', id)
}

async function stat(path) {
  try { return await lstat(path) }
  catch (error) { if (error.code !== 'ENOENT') throw error }
}

// Earlier builds already shipped a helper for Drive tests. Their installers
// still reject the new registration, so check the installer as well.
export async function supportsDesktop(target, platform = process.platform) {
  const required = ['installer/opencode-desktop.js', 'adapters/opencode/desktop-window.cjs', 'adapters/opencode/desktop-helper.js']
  // 0.4.0 shipped the window runtime but could only manage Windows profiles.
  if (platform === 'darwin') required.push('installer/opencode-macos.js')
  for (const file of required) {
    if (!(await stat(join(target, 'src', file)))?.isFile()) return false
  }
  return true
}

function conflict(detail) {
  throw new Error('OpenCode Desktop plugin conflict: ' + detail + '. Check the sesswire-desktop plugin before retrying.')
}

// Desktop selects plugins by manifest ID, including higher-priority overrides.
// Load the parser only after preparing the release. A fresh checkout has no dependencies.
async function checkRegistrations(directory, env, current, owned, platform) {
  const require = createRequire(import.meta.url)
  const config = profile(env, 'config', platform)
  for (const path of [dirname(config), config]) {
    const entry = await stat(path)
    if (entry && !entry.isDirectory()) conflict('expected a configuration directory without links')
  }
  // Mirror Desktop 2.6.7 scan_roots. Its CLI fallback ignores XDG_CONFIG_HOME.
  const roots = new Set([dirname(directory), join(config, 'plugins-override'),
    join(dirname(profile(env, 'data', platform)), 'rune-opencode', 'plugins')])
  const home = platform === 'darwin' ? env.HOME : env.USERPROFILE
  if (env.OPENCODE_CONFIG_DIR) roots.add(resolve(env.OPENCODE_CONFIG_DIR, 'plugins'))
  else if (home && isAbsolute(home)) roots.add(join(home, '.config/opencode/plugins'))
  for (const parent of roots) {
    const folder = await stat(parent)
    if (!folder) continue
    if (!folder.isDirectory()) conflict('expected a directory without links')
    for (const entry of await readdir(parent, { withFileTypes: true })) {
      const path = join(parent, entry.name)
      if (path === directory && owned) continue
      if (parent === dirname(directory) && entry.name.toLowerCase() === id) conflict('existing directory')
      if (!entry.isDirectory()) continue
      const manifest = join(path, 'plugin.toml')
      if (!(await stat(manifest))?.isFile()) continue
      const source = await readFile(manifest, 'utf8')
      const toml = require(require.resolve('toml', { paths: [current, import.meta.dirname] }))
      let plugin
      try { plugin = toml.parse(source) } catch { continue }
      if (plugin.id === id) conflict('duplicate manifest ID')
    }
  }
}

export function verifyDesktopProfile(files, changes) {
  if (changes.length !== desktopEntries.length || new Set(changes.map(change => change.file)).size !== desktopEntries.length) {
    conflict('incomplete registration')
  }
  if (changes.some(change => change.path !== files[change.file].path)) conflict('profile changed')
}

export function verifyDesktop(files, changes, owned) {
  if (owned) verifyDesktopProfile(files, changes)
  for (const file of Object.values(files)) {
    const prior = changes.find(item => item.file === file.name)
    if (owned && (!prior || file.original === undefined || prior.edits.length !== 1 || file.original !== prior.edits[0].after)) {
      conflict('installed ' + file.name + ' changed or missing')
    }
    if (!owned && file.original !== undefined) conflict('existing ' + file.name)
  }
}

export async function prepareDesktop({ directory, current, files, changes, env, owned, platform = process.platform }) {
  verifyDesktop(files, changes, owned)
  await checkRegistrations(directory, env, current, owned, platform)
  const adapter = join(current, 'src/adapters/opencode')
  for (const name of ['desktop-helper.js', 'desktop-window.cjs']) {
    if (!(await stat(join(adapter, name)))?.isFile()) throw new Error('OpenCode Desktop release is missing ' + name)
  }
  // Read the candidate through the stable link. The helper must survive pruning.
  const output = await desktopPluginFiles(adapter)
  for (const file of Object.values(files)) {
    file.text = output[file.name]
    file.edits.push({ after: file.text })
  }
}
