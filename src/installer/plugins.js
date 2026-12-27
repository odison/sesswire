import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { addKey, readJson } from './json.js'
import { productCommand } from './selection.js'

const market = 'sesswire-local'
const plugin = 'sesswire@' + market
export const known = 'plugins/known_marketplaces.json'
export const installed = 'plugins/installed_plugins.json'

export async function isolated(run) {
  const home = await mkdtemp(join(tmpdir(), 'sesswire-product-'))
  try { return await run(home) }
  finally { await rm(home, { recursive: true, force: true, maxRetries: 3 }) }
}

// The CLI may print the complete configuration, including unrelated secrets.
// Give it a private profile and never forward diagnostics, stdout or stderr.
export function runProduct(command, args, home) {
  const env = { HOME: home, USERPROFILE: home, LOCALAPPDATA: home, APPDATA: home,
    CODEX_HOME: home, COPILOT_HOME: home, CLAUDE_CONFIG_DIR: home, XDG_CONFIG_HOME: home,
    XDG_CACHE_HOME: home, XDG_DATA_HOME: home, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_AUTOUPDATER: '1', TMP: home, TEMP: home, TMPDIR: home }
  if (command === 'opencode') Object.assign(env, {
    OPENCODE_CONFIG_DIR: join(home, 'config'), XDG_STATE_HOME: join(home, 'state'),
    OPENCODE_DISABLE_AUTOUPDATE: '1', OPENCODE_DISABLE_MODELS_FETCH: '1',
    OPENCODE_DISABLE_DEFAULT_PLUGINS: '1', OPENCODE_DISABLE_LSP_DOWNLOAD: '1'
  })
  for (const key of ['PATH', 'PATHEXT', 'SystemRoot', 'ComSpec', 'WINDIR', 'LANG']) {
    if (process.env[key]) env[key] = process.env[key]
  }
  try {
    const file = productCommand(command)
    if (!file) throw Object.assign(new Error('CLI not found'), { code: 'ENOENT' })
    const options = { env, cwd: home, encoding: 'utf8', windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'], timeout: 45000, maxBuffer: 8 * 1024 * 1024 }
    if (process.platform !== 'win32' || !/\.(cmd|bat)$/i.test(file)) return execFileSync(file, args, options)

    // Expand each quoted argument exactly once, so literal %VAR%, ! and & in
    // paths survive cmd.exe. Neither filenames nor our CLI flags need quotes inside.
    const line = [file, ...args].map((value, i) => {
      if (/["\r\n\0]/.test(value)) throw new Error('Invalid batch argument')
      const key = 'SESSWIRE_ARG_' + i
      env[key] = value
      return '"%' + key + '%"'
    }).join(' ')
    return execFileSync(join(env.SystemRoot, 'System32', 'cmd.exe'), ['/d', '/v:off', '/s', '/c', '"' + line + '"'],
      { ...options, windowsVerbatimArguments: true })
  } catch (error) {
    const failure = new Error('Could not run the ' + command + ' CLI in an isolated profile.')
    if (command === 'codex') {
      // Codex includes the offending line (possibly a secret) in stderr. Keep
      // only a source location or a known settings path from its diagnostic.
      const stderr = String(error.stderr ?? '')
      if (error.status && /failed to load .*config|TOML parse error/i.test(stderr)) {
        failure.code = 'CODEX_CONFIG'
        failure.location = /config\.toml:(\d+:\d+)/i.exec(stderr)?.[1] ??
          /\bin \x60(tui\.status_line(?:_provider)?|features\.tui_extensions_statusline)\x60/.exec(stderr)?.[1]
      } else failure.code = error.code ?? 'CODEX_CLI'
    }
    throw failure
  }
}

function edit(file, keys, value, options) {
  const { text, change } = addKey(file.text, keys, value, options)
  file.text = text
  file.edits.push(change)
}

export async function addPlugin({ product, files, directory, current, run, experimental }) {
  const settings = files['settings.json']
  const original = readJson(settings.text)
  const enable = product === 'copilot' && original.experimental !== true
  if (enable && !experimental) throw new Error('Copilot requires consent to enable experiments. Use --accept-experimental to opt in.')
  for (const key of Object.keys(original.enabledPlugins ?? {})) {
    if (key.split('@')[0] === 'sesswire') throw new Error(product + ' already has a Sesswire plugin')
  }
  await isolated(async home => {
    if (enable) await run(product, ['config', 'experimental', 'on'], home)
    await run(product, ['plugin', 'marketplace', 'add', current], home)
    await run(product, ['plugin', 'install', plugin], home)
    const read = async name => readJson(await readFile(join(home, name), 'utf8'))
    const result = await read('settings.json')
    const source = result.extraKnownMarketplaces?.[market]?.source
    if (source?.source !== 'directory' || source.path !== current || result.enabledPlugins?.[plugin] !== true ||
        (enable && result.experimental !== true)) throw new Error('Unexpected local marketplace configuration')
    edit(settings, ['extraKnownMarketplaces', market], { source: { source: 'directory', path: current } })
    edit(settings, ['enabledPlugins', plugin], true)
    if (enable) edit(settings, ['experimental'], true, { replace: true })
    if (product === 'claude') {
      const location = (await read(known))[market]
      const registry = await read(installed)
      const entry = registry.plugins?.[plugin]?.[0]
      if (location?.installLocation !== current || registry.version !== 2 || entry?.scope !== 'user' ||
          !/^[\w.+-]+$/.test(entry.version)) throw new Error('Unexpected Claude plugin registry')
      const originalRegistry = readJson(files[installed].text)
      if (originalRegistry.version === undefined) edit(files[installed], ['version'], registry.version)
      else if (originalRegistry.version !== registry.version) throw new Error('Unsupported Claude plugin registry version')
      edit(files[known], [market], { source: { source: 'directory', path: current }, installLocation: current, lastUpdated: location.lastUpdated })
      edit(files[installed], ['plugins', plugin], [{ scope: 'user', version: entry.version, installedAt: entry.installedAt,
        lastUpdated: entry.lastUpdated, installPath: join(directory, 'plugins', 'cache', market, 'sesswire', entry.version) }])
    }
  })
}

export async function validatePlugin({ product, files, current, run, removing }) {
  await isolated(async home => {
    for (const [name, file] of Object.entries(files)) {
      const path = join(home, name)
      if (file.text === undefined) continue
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, file.text, { mode: 0o600 })
    }
    try {
      const list = JSON.parse(await run(product, ['plugin', 'list', '--json'], home))
      const item = list.find(item => product === 'claude' ? item.id === plugin : item.name === 'sesswire' && item.marketplace === market)
      if (removing && (!item?.enabled || Object.hasOwn(readJson(files['settings.json'].text ?? '').enabledPlugins ?? {}, plugin))) return
      if (!removing && item?.enabled && (product === 'claude'
        ? item.readFromFolder === join(current, 'src', 'adapters', 'claude-code')
        : item.source === 'live' && item.rootPath === join(current, 'src', 'adapters', 'copilot'))) return
    } catch { /* Malformed CLI diagnostics are not safe to display. */ }
    throw new Error('The ' + product + ' CLI could not validate the local Sesswire plugin.')
  })
}
