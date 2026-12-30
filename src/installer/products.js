import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, mkdtemp, rm, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { privateJsonFiles } from '../runtime/private-json.js'
import { addCopilotLine, commandFile, hasCopilotWrapper, isCopilotWrapperCommand, restoreCommand, savedCopilotCommand, skipCopilot, statusEdit, undoCommand, writePrivateCommand } from './copilot.js'
import { loadCodexToml, prepareCodex, removeCodex, restoreCodex, validCodexToml, validateCodex, warnCodex } from './codex.js'
import { atomicWrite, readOptional } from './files.js'
import { addKey, jsonString, removeKey, readJson } from './json.js'
import { checkPluginPath, entries, hasOpenCodeAdapter, openCodeDirectory, openCodeEntries, removeEmptyPlugin } from './opencode.js'
import { desktop, desktopDirectory, desktopEntries, prepareDesktop, supportsDesktop, verifyDesktop, verifyDesktopProfile } from './opencode-desktop.js'
import { addPlugin, installed, isolated, known, runProduct, validatePlugin } from './plugins.js'

const skippedOpenCode = 'Skipped OpenCode refresh. Existing files and registration were preserved. ' +
  'Check the plugin directory, settings and CLI, then run -Uninstall opencode and reinstall with -Products opencode.'
const desktopOption = platform => platform === 'darwin' ? '--products opencode-desktop' : '-Products opencode-desktop'
const skippedDesktopServer = platform => 'Skipped OpenCode Desktop server plugin refresh. Check the OpenCode CLI, settings and ' +
  'original plugin files, then retry with ' + desktopOption(platform) + ' to keep both integrations.'
const skippedDesktop = platform => 'Skipped OpenCode Desktop refresh. Check the original plugin directory and registration before retrying ' + desktopOption(platform) + '.'
const openCode = product => product === 'opencode' || product === desktop
const refreshable = ['codex', 'opencode', desktop, 'copilot']
const launcher = 'sesswire-qoder.mjs'
const qoderCommand = "import '../app/current/tools/sessions/qoder-sdk.js'\n"
const names = {
  codex: ['config.toml'], claude: ['settings.json', known, installed],
  copilot: ['settings.json'], qoder: [launcher], opencode: entries, [desktop]: desktopEntries
}

function directories(root, env, platform) {
  return {
    codex: resolve(env.CODEX_HOME || join(homedir(), '.codex')),
    claude: resolve(env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')),
    copilot: resolve(env.COPILOT_HOME || join(homedir(), '.copilot')),
    qoder: join(root, 'bin'),
    opencode: openCodeDirectory(env),
    get [desktop]() { return desktopDirectory(env, platform) }
  }
}

async function readFile(path) {
  try {
    if (!(await lstat(path)).isFile()) throw new Error('Expected a regular product configuration file')
    return await readOptional(path)
  } catch (error) { if (error.code !== 'ENOENT') throw error }
}

export async function integrations(root) {
  const path = join(root, 'integrations.json')
  const original = await readFile(path)
  let data
  try {
    data = original === undefined ? { version: 1, products: {}, changes: [] } : JSON.parse(original)
    if (data.version === 1 && Array.isArray(data.changes) && data.products && !Array.isArray(data.products) &&
        typeof data.products === 'object' && Object.entries(data.products).every(([key, value]) =>
          Object.hasOwn(names, key) && typeof value.autoJoin === 'boolean') && data.changes.every(change =>
          Object.hasOwn(data.products, change.product) && names[change.product].includes(change.file) && Array.isArray(change.edits))) {
      return { path, original, data }
    }
  } catch { /* Do not expose configuration data in parse errors. */ }
  throw new Error('Invalid or unsupported integrations.json. No product configuration was changed.')
}

// Only new registrations get this ID. A user can uninstall and reinstall an
// identical entry, so matching the product name and settings alone is unsafe.
export function migrationChanges(record, selection) {
  const plan = { installationId: randomUUID(), added: [], autoJoin: {}, updated: {}, priorIds: {} }
  for (const [product, { autoJoin }] of Object.entries(selection.install)) {
    const prior = record.data.products[product]
    if (!prior) {
      plan.added.push(product)
      plan.autoJoin[product] = autoJoin
    } else if (prior.autoJoin !== autoJoin) {
      plan.updated[product] = { before: prior.autoJoin, after: autoJoin }
      plan.priorIds[product] = record.data.changes.find(item => item.product === product)?.installationId ?? null
    }
  }
  selection.installationId = plan.installationId
  return plan
}

export function reverseMigration(record, plan, warn = console.warn) {
  const selection = { install: {}, remove: [] }
  if (!plan) return selection
  const { products, changes } = record.data
  for (const product of [...plan.added, ...Object.keys(plan.updated)]) {
    if (!Object.hasOwn(products, product)) continue
    const added = plan.added.includes(product)
    const expected = added ? plan.autoJoin[product] : plan.updated[product].after
    const id = added ? plan.installationId : plan.priorIds[product]
    const entries = changes.filter(item => item.product === product)
    if (products[product].autoJoin !== expected || (added && !id) || (id && !entries.length) ||
        (!added && typeof plan.updated[product].before !== 'boolean') ||
        entries.some(item => (item.installationId ?? null) !== id)) {
      warn('Preserved a changed or reinstalled ' + product + ' integration.')
      continue
    }
    if (added) selection.remove.push(product)
    else selection.install[product] = { autoJoin: plan.updated[product].before }
  }
  return selection
}

async function loadFiles(product, directory) {
  const files = {}
  if (openCode(product)) await checkPluginPath(directory, product === desktop)
  for (const name of names[product]) {
    const path = join(directory, name)
    const original = await readFile(path)
    files[name] = { product, name, path, original, text: original ?? '', edits: [] }
  }
  return files
}

function undoFile(product, file, change, warn, statusOnly = false) {
  if (file.path !== change.path) throw new Error('Product profile changed. Use the original ' + product + ' directory to uninstall.')
  for (let index = change.edits.length - 1; index >= 0; index--) {
    const edit = change.edits[index]
    if (statusOnly && (product === 'copilot' ? !statusEdit(edit) : edit.key === 'mcp_servers.sesswire')) continue
    let result
    if (product === 'codex') result = removeCodex(file.text, edit)
    else if (product === 'copilot' && edit.commandDigest) result = undoCommand(file, edit)
    else if (openCode(product)) result = file.text === edit.after ? { text: '' } : { modified: true }
    else if (product === 'qoder') result = file.text === qoderCommand ? { text: '' } : { modified: true }
    else if (change.file === installed && edit.keys[0] === 'version' && Object.keys(readJson(file.text).plugins ?? {}).length) continue
    else result = removeKey(file.text, edit)
    if (result.modified) { warn('Preserved a changed or missing ' + product + ' setting in ' + change.file); continue }
    file.text = result.text
    // Remember only the keys that were actually removed, not ones the user changed.
    file.removed ??= []
    file.removed.unshift(index)
  }
  if (file.original === undefined || (!change.existed && file.text === '' && file.removed)) file.text = undefined
}

async function validate({ product, files, run, current, removing }) {
  if (product === 'codex') {
    await isolated(home => validateCodex({ text: files['config.toml'].text ?? '', home, run }))
  } else if (product !== 'qoder' && !openCode(product)) {
    await validatePlugin({ product, files, run, current, removing })
  }
}

async function replace(file, value, expected, warn = console.warn) {
  if (openCode(file.product)) await checkPluginPath(dirname(file.path), file.product === desktop)
  if (await readFile(file.path) !== expected) throw new Error('Product configuration changed during installation. Please retry.')
  if (value === undefined) {
    // A first install writes init.js before plugin.toml. Undo runs in reverse,
    // so any remaining manifest belongs to an editor. Keep its entry without
    // registering Desktop or its new CLI dependency in the previous release.
    if (file.product === desktop && file.name === 'init.js' && file.original === undefined &&
        await readFile(join(dirname(file.path), 'plugin.toml')) !== undefined) {
      warn('Preserved the custom OpenCode Desktop plugin.toml and init.js. ' +
        'Back up and move the plugin folder outside the plugin directory before retrying ' + desktopOption(process.platform) + '.')
      return
    }
    await rm(file.path, { force: true })
    if (openCode(file.product)) await removeEmptyPlugin(dirname(file.path))
  } else if (file.name === commandFile) await writePrivateCommand(file.path, value)
  else await atomicWrite(file.path, value)
}

function digest(text) {
  return text === undefined ? null : createHash('sha256').update(text).digest('hex')
}

// Include registration IDs so an identical-looking later installation belongs
// to the user. Do not copy unrelated product settings into the recovery plan.
function registration(data, product) {
  return digest(JSON.stringify([data.products[product], data.changes.filter(item => item.product === product)]))
}

async function saveProducts(root, pending, before, after) {
  const parent = join(root, 'backups')
  await mkdir(parent, { recursive: true, mode: 0o700 })
  if (!(await lstat(parent)).isDirectory()) throw new Error('Invalid backup directory')
  const protect = pending.some(file => file.product === 'copilot' && file.original !== undefined)
  const backup = protect ? join(parent, 'products-' + randomUUID().replaceAll('-', '')) : await mkdtemp(join(parent, 'products-'))
  if (protect) await privateJsonFiles(backup)
  const files = []
  for (const [index, file] of pending.entries()) {
    if (file.original !== undefined) await atomicWrite(join(backup, String(index) + '.bak'), file.original)
    const { product, name, path, edits, removed } = file
    if (product === 'copilot' && name === 'settings.json') {
      const command = edits.find(edit => edit.commandDigest)
      if (command) {
        command.backup = basename(backup)
        command.index = index
        pending.at(-1).text = JSON.stringify(after, null, 2) + '\n'
      }
    }
    files.push({ product, name, path, edits, removed, before: digest(file.original), after: digest(file.text) })
  }
  const products = {}
  for (const product of Object.keys(names)) {
    const expected = registration(after, product)
    if (registration(before, product) !== expected) products[product] = expected
  }
  const manifest = JSON.stringify({ files, products })
  await atomicWrite(join(backup, 'files.json'), manifest)
  await atomicWrite(join(backup, 'writing'), '-1')
  return { backup: basename(backup), digest: digest(manifest) }
}

// A user can edit unrelated settings after an interrupted uninstall. Re-add
// only missing keys, using the original registration from the private backup.
function restoreRemoved(file, text, before, warn) {
  const change = before.changes.find(item => item.product === file.product && item.file === file.name)
  if (file.product === 'codex') return restoreCodex(text, change.edits, file.removed.map(i => change.edits[i]), warn)
  for (const index of file.removed) {
    const edit = change.edits[index]
    if (file.product === 'copilot' && edit.commandDigest) {
      text = restoreCommand(text, edit, warn)
      continue
    }
    try {
      text = addKey(text, edit.keys, edit.after, { replace: edit.before === false }).text
    } catch (error) {
      if (!/conflict/i.test(error.message)) throw error
      warn('Preserved a changed ' + file.product + ' setting in ' + file.name)
    }
  }
  return text
}

async function configureCodex({ directory, current, previous, legacy, run, warn }) {
  if (previous && previous.path !== join(directory, 'config.toml')) {
    return warnCodex(warn, 'use the original CODEX_HOME and retry installation')
  }
  const files = await loadFiles('codex', directory)
  const file = files['config.toml']
  if (previous && file.original === undefined) return warnCodex(warn, 'the registered config.toml was removed')
  if (legacy) {
    // The previous adapter still serves MCP, but has no status resource.
    undoFile('codex', file, previous, warn, true)
    if (file.text !== file.original) await validate({ product: 'codex', files, run })
    // A deleted provider must not look like a pre-status install on re-upgrade.
    if (previous.edits.length > 1 + (file.removed?.length ?? 0)) previous.statusLineChanged = true
    previous.edits = previous.edits.filter(edit => edit.key === 'mcp_servers.sesswire')
  } else {
    await prepareCodex(file, current, previous, run, warn)
    if (previous) previous.edits.push(...file.edits)
  }
  return file
}

async function configureCopilot({ root, directory, current, selection, data, changes, pending, removing, rollback, withdrawCopilot, run, warn }) {
  const previous = changes[0]
  const owned = previous?.edits.some(statusEdit)
  const legacy = withdrawCopilot || (rollback && !await hasCopilotWrapper(current))
  if (legacy && !removing && !owned) return
  const product = 'copilot'
  const required = removing || legacy || !data.products.copilot
  let files
  try {
    if (data.products.copilot && (changes.length !== 1 || previous.path !== join(directory, 'settings.json'))) {
      throw new Error('Check the Copilot registration and use the original COPILOT_HOME profile.')
    }
    files = await loadFiles(product, directory)
    if (previous && !removing && !legacy && files['settings.json'].original === undefined) throw new Error()
  } catch (error) {
    if (required) throw error
    return skipCopilot(warn, 'check the registration and original COPILOT_HOME profile')
  }
  const file = files['settings.json']
  if (removing || legacy) {
    const commandEdit = previous.edits.find(edit => edit.commandDigest)
    let currentCommand
    try { currentCommand = jsonString(file.text, ['statusLine', 'command'])?.value }
    catch { throw new Error('Check Copilot settings.json before removing its status line.') }
    if ((rollback || withdrawCopilot) && commandEdit && currentCommand !== commandEdit.after &&
        isCopilotWrapperCommand(currentCommand)) {
      throw new Error('Check Copilot settings.json before rolling back its status line.')
    }
    const command = await savedCopilotCommand(root, commandEdit, file, warn)
    try { undoFile(product, file, previous, warn, !removing) }
    catch { throw new Error('Check Copilot settings.json before removing its status line.') }
    if (removing) {
      delete data.products.copilot
      data.changes = data.changes.filter(item => item.product !== product)
    } else {
      if (previous.edits.some((edit, i) => statusEdit(edit) && !file.removed?.includes(i))) previous.statusLineChanged = true
      previous.edits = previous.edits.filter(edit => !statusEdit(edit))
    }
    if (file.text !== file.original) {
      if (removing) await validate({ product, files, current, run, removing })
      pending.push(file)
    }
    if (command) pending.push(command)
    return
  }
  if (!previous) await addPlugin({ product, files, directory, current, run, experimental: selection.experimental })
  if (owned || previous?.statusLineChanged) return
  let candidate
  try {
    if (await hasCopilotWrapper(current)) candidate = await addCopilotLine(root, current, file, warn)
    if (candidate) await validate({ product, files: { 'settings.json': { ...file, text: candidate.text } }, current, run })
  } catch {
    candidate = undefined
    skipCopilot(warn, 'could not validate the settings or CLI')
  }
  if (candidate) {
    if (candidate.refresh) warn('Copilot status line refresh is set to 1 second. The original command, if present, runs every second.')
    if (candidate.saved) pending.push(candidate.saved)
    file.text = candidate.text
    file.edits.push(...candidate.edits)
  } else if (!previous) await validate({ product, files, current, run })
  if (previous) previous.edits.push(...file.edits)
  else {
    data.products.copilot = selection.install.copilot
    data.changes.push({ product, installationId: selection.installationId ?? randomUUID(), file: file.name,
      path: file.path, existed: file.original !== undefined, edits: file.edits })
  }
  if (file.original !== file.text) pending.push(file)
}

async function hasStatusResource(current) {
  try { return (await stat(join(current, 'src', 'adapters', 'codex-statusline.js'))).isFile() }
  catch (error) { if (error.code !== 'ENOENT') throw error }
}

async function readProductBackup(root, plan, env, record, platform) {
  if (!/^products-[a-zA-Z0-9]+$/.test(plan?.backup)) throw new Error('Invalid product backup')
  const parent = join(root, 'backups')
  const dir = join(parent, plan.backup)
  for (const path of [parent, dir]) {
    let entry
    try { entry = await lstat(path) }
    catch (error) { if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error }
    if (!entry?.isDirectory()) throw new Error('Invalid product backup directory')
  }
  const manifest = await readFile(join(dir, 'files.json'))
  if (!manifest || digest(manifest) !== plan.digest) throw new Error('Damaged product backup manifest')
  const { files, products } = JSON.parse(manifest)
  const writing = await readFile(join(dir, 'writing'))
  const last = Number(writing)
  if (String(last) !== writing || !Number.isSafeInteger(last) || last < -1 || last >= files.length) {
    throw new Error('Invalid product backup progress')
  }
  if (last === -1) return
  const homes = directories(root, env, platform)
  // Check every path and backup before reverting any file. Never take a
  // destination path directly from a journal or follow a profile change.
  for (const [index, file] of files.entries()) {
    const { product, name } = file
    const path = index === files.length - 1 ? record.path
      : products.copilot && product === 'copilot' && name === commandFile ? join(root, commandFile)
      : Object.hasOwn(products, product) && names[product]?.includes(name) && join(homes[product], name)
    if (file.path !== path) throw new Error('Product profile changed. Retry with the original configuration directories.')
    file.original = await readFile(join(dir, String(index) + '.bak'))
    if (digest(file.original) !== file.before) throw new Error('Damaged product backup')
  }
  const registry = files.pop()
  return { registry, products, attempted: files.slice(0, last + 1), registryAttempted: last === files.length }
}

function restoreRegistrations(registry, products, before, record, warn, keep) {
  const actual = digest(record.original)
  let restored = registry.original
  if (keep.size || (actual !== registry.before && actual !== registry.after)) {
    // Resolve ownership for the whole transaction before touching dependencies.
    for (const [product, expected] of Object.entries(products)) {
      const registered = registration(record.data, product)
      if (keep.has(product) || registered === expected || registered === registration(before, product)) continue
      warn('Preserved a changed or reinstalled ' + product + ' integration.')
      keep.add(product)
    }
    if (products.opencode && !before.products.opencode && record.data.products[desktop] &&
        (!products[desktop] || keep.has(desktop))) {
      keep.add('opencode')
      warn('Preserved the OpenCode server required by the current Desktop installation.')
    }
    // Merge only registrations that still match what this transaction wrote.
    const data = structuredClone(record.data)
    for (const product of Object.keys(products)) {
      if (keep.has(product)) continue
      if (registration(data, product) === registration(before, product)) continue
      if (before.products[product] && data.products[product]) {
        // An upgrade may also have replaced the owned OpenCode entry points.
        data.products[product] = before.products[product]
        const prior = before.changes.filter(item => item.product === product)
        data.changes = data.changes.map(item => item.product === product
          ? prior.find(change => change.file === item.file) : item)
      } else if (before.products[product]) {
        data.products[product] = before.products[product]
        data.changes.push(...before.changes.filter(item => item.product === product))
      } else {
        delete data.products[product]
        data.changes = data.changes.filter(item => item.product !== product)
      }
    }
    restored = JSON.stringify(data) === JSON.stringify(record.data) ? record.original : JSON.stringify(data, null, 2) + '\n'
  }
  return restored
}

// A partially written refresh may contain either revision of each entry. Check
// both as a pair before reverting either one or its registration.
async function checkOpenCodeRecovery(product, directory, before, attempted, env, run) {
  await checkPluginPath(directory, product === desktop)
  const written = attempted.filter(file => file.product === product)
  if (!before.products[product] || !written.some(file => !file.removed)) return
  const files = await loadFiles(product, directory)
  for (const entry of written) {
    const file = files[entry.name]
    if (digest(file.original) === entry.after) {
      file.original = entry.original
      file.text = entry.original
    }
  }
  const changes = before.changes.filter(item => item.product === product)
  if (product === desktop) return verifyDesktop(files, changes, true)
  await openCodeEntries({ directory, files, changes, env, run })
}

// The integration record is always written last. An interrupted install may
// have changed any prefix of the files, with no new registration visible yet.
export async function recoverProducts(root, plan, { env = process.env, warn = console.warn, run = runProduct, platform = process.platform } = {}) {
  const record = await integrations(root)
  const backup = await readProductBackup(root, plan, env, record, platform)
  if (!backup) return
  const { registry, products, attempted, registryAttempted } = backup
  const before = registry.original === undefined ? { products: {}, changes: [] } : JSON.parse(registry.original)
  const keep = new Set()
  for (const product of ['opencode', desktop]) {
    if (!products[product]) continue
    try { await checkOpenCodeRecovery(product, directories(root, env, platform)[product], before, attempted, env, run) }
    catch { keep.add(product) }
  }
  if (keep.has('opencode')) {
    warn(record.data.products[desktop] || before.products[desktop] ? skippedDesktopServer(platform) : skippedOpenCode)
  }
  if (keep.has(desktop)) warn(skippedDesktop(platform))
  const restored = restoreRegistrations(registry, products, before, record, warn, keep)
  for (const file of attempted.toReversed()) {
    if (keep.has(file.product)) continue
    const current = await readFile(file.path)
    if (current === file.original) continue
    let text = file.original
    if (digest(current) !== file.after) {
      if (!current || file.product === 'qoder' || openCode(file.product) || file.name === commandFile) {
        warn('Preserved a changed or missing ' + file.product + ' file.')
        continue
      }
      if (file.product === 'codex' && !validCodexToml(current)) {
        warn('Preserved the edited config.toml. Check its syntax before reinstalling Codex integration.')
        continue
      }
      if (file.removed) text = restoreRemoved(file, current, before, warn)
      else {
        const edited = { path: file.path, original: current, text: current }
        if (file.product === 'copilot' && file.original) edited.commandLiteral = jsonString(file.original, ['statusLine', 'command'])?.raw
        undoFile(file.product, edited, { ...file, file: file.name, existed: file.original !== undefined }, warn)
        text = edited.text
      }
    }
    if (text !== current) await replace(file, text, current, warn)
  }
  if (registryAttempted && restored !== record.original) await replace(record, restored, record.original)
}

// Use a single pre-switch journal for both release-specific integrations.
export async function withdrawIncompatible({ root, current, target, record, prepare, env, platform = process.platform }) {
  const withdrawCopilot = !!record.data.products.copilot && !await hasCopilotWrapper(target)
  const remove = record.data.products[desktop] && !await supportsDesktop(target, platform) ? [desktop] : []
  if (!withdrawCopilot && !remove.length) return
  return configure({ root, current, record, prepare, env, platform, selection: { install: {}, remove }, withdrawCopilot, rollbackWithdrawal: true })
}

// Validate all proposed files before the first replacement. Keep the rollback
// function available until the router health check and release commit finish.
export async function configure({ root, current, selection, record, prepare, rollback = false, withdrawCopilot = false, rollbackWithdrawal = false, env = process.env, run = runProduct, warn = console.warn, platform = process.platform }) {
  const { install, remove, experimental } = selection
  const data = structuredClone(record.data)
  const homes = directories(root, env, platform)
  const pending = []
  const products = new Set([...remove, ...Object.keys(install)])
  let serverSkipped = false
  // Rebuild owned entry points when a release changes, even with no new selections.
  if (withdrawCopilot) products.add('copilot')
  else if (rollback || (!remove.length && !selection.all)) {
    for (const name of refreshable) if (data.products[name]) products.add(name)
  }
  for (const product of products) {
    let removing = remove.includes(product)
    if (product === 'opencode' && removing && data.products[desktop] && !remove.includes(desktop)) {
      // The user may have installed Desktop after a migration added only the CLI.
      warn('Preserved the OpenCode server required by the current Desktop installation.')
      removing = false
    }
    if (removing && !data.products[product]) continue
    if (product === 'codex') loadCodexToml(current)
    if (!removing && data.products[product] && !refreshable.includes(product)) { data.products[product].autoJoin = install[product].autoJoin; continue }
    const directory = product === desktop ? undefined : homes[product]
    const changes = data.changes.filter(item => item.product === product)
    if (product === 'copilot') {
      if (data.products.copilot && install.copilot) data.products.copilot.autoJoin = install.copilot.autoJoin
      await configureCopilot({ root, directory, current, selection, data, changes, pending, removing, rollback, withdrawCopilot, run, warn })
      continue
    }
    let files
    if (product === 'codex' && !removing) {
      // An explicit auto-join choice still applies when status line refresh is skipped.
      if (data.products.codex && install.codex) data.products.codex.autoJoin = install.codex.autoJoin
      if (data.products.codex && changes.length !== 1) {
        warnCodex(warn, 'check the existing Codex registration')
        continue
      }
      const legacy = rollback && changes[0] && !await hasStatusResource(current)
      let file
      try {
        file = await configureCodex({ directory, current, previous: changes[0], legacy, run, warn })
      } catch (error) {
        // Never commit a downgrade that would strand our provider on an MCP
        // without its resource. Automatic upgrades can skip this integration.
        if (!data.products.codex || legacy) throw error
        const reason = /^Codex (?:CLI |rejected |could not validate )/.test(error.message) ? error.message : 'check config.toml and retry installation'
        warnCodex(warn, reason)
        continue
      }
      if (!file) continue
      if (!data.products.codex) {
        data.products.codex = install.codex
        data.changes.push({ product, installationId: selection.installationId ?? randomUUID(),
          file: file.name, path: file.path, existed: file.original !== undefined, edits: file.edits })
      }
      if (file.original !== file.text) pending.push(file)
      continue
    } else if (product === desktop) {
      if (!removing && serverSkipped) continue
      try {
        const directory = homes[desktop]
        files = await loadFiles(product, directory)
        if (rollbackWithdrawal) verifyDesktop(files, changes, true)
        else if (removing) verifyDesktopProfile(files, changes)
        if (!removing) {
          if (!data.products.opencode) throw new Error('OpenCode Desktop requires the OpenCode server plugin.')
          await prepareDesktop({ directory, current, files, changes, env, platform, owned: !!data.products[product] })
        }
      } catch (error) {
        if (removing || install[desktop]) throw error
        warn(skippedDesktop(platform))
        continue
      }
    } else if (product === 'opencode') {
      const automatic = rollback || (!removing && !install.opencode)
      // Stage and validate both entries before touching the shared install plan.
      try {
        const legacy = rollback && !removing && !await hasOpenCodeAdapter(current)
        files = await loadFiles(product, directory)
        if (!removing || automatic) {
          await openCodeEntries({ directory, current: removing || legacy ? undefined : current, files, changes, env, run })
        }
        if (legacy) {
          warn('This release predates OpenCode support. Removing unchanged Sesswire plugin entries.')
          removing = true
        }
      } catch (error) {
        if (!automatic) throw error
        serverSkipped = true
        warn(data.products[desktop] ? skippedDesktopServer(platform) : skippedOpenCode)
        continue
      }
    } else files = await loadFiles(product, directory)
    if (removing) {
      const manifest = product === desktop && files['plugin.toml']
      const custom = manifest && manifest.original !== undefined &&
        manifest.original !== changes.find(change => change.file === manifest.name)?.edits[0]?.after
      if (custom) {
        warn('Preserved the OpenCode Desktop plugin and its entry because its manifest was edited.')
      } else {
        for (const change of changes) undoFile(product, files[change.file], change, warn)
      }
      delete data.products[product]
      data.changes = data.changes.filter(item => item.product !== product)
    } else {
      if (product === 'qoder') {
        const file = files[launcher]
        if (file.original !== undefined) throw new Error('Qoder launcher conflict')
        file.text = qoderCommand
        file.edits.push({ key: launcher, before: null, after: qoderCommand })
      } else if (!openCode(product)) await addPlugin({ product, files, directory, current, run, experimental })
      data.products[product] = openCode(product) ? { autoJoin: false } : install[product]
      const installationId = selection.installationId ?? randomUUID()
      for (const [name, file] of Object.entries(files)) {
        const previous = changes.find(item => item.file === name)
        if (previous) previous.edits = file.edits
        else data.changes.push({ product, installationId, file: name, path: file.path, existed: file.original !== undefined, edits: file.edits })
      }
    }
    const changed = Object.values(files).filter(file => file.original !== file.text)
    if (product === desktop && removing) changed.reverse() // Withdraw the manifest before its entry.
    if (changed.length) await validate({ product, files, current, run, removing })
    pending.push(...changed)
  }
  if (JSON.stringify(data) !== JSON.stringify(record.data)) {
    pending.push({ ...record, text: JSON.stringify(data, null, 2) + '\n' })
  }
  const done = []
  const undo = async () => {
    for (const file of done.toReversed()) await replace(file, file.original, file.text, warn)
  }
  if (pending.length) {
    const saved = await saveProducts(root, pending, record.data, data)
    await prepare?.(saved)
    const progress = join(root, 'backups', saved.backup, 'writing')
    try {
      for (const [index, file] of pending.entries()) {
        // Bound recovery to attempted files, including a crash during atomic rename.
        await atomicWrite(progress, String(index))
        await replace(file, file.text, file.original)
        done.push(file)
      }
    } catch (error) {
      // A failed compare-and-replace did not write the concurrent editor's file.
      await atomicWrite(progress, String(done.length - 1))
      await undo()
      throw error
    }
  }
  return undo
}
