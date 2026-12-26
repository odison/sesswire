import { randomUUID } from 'node:crypto'
import { lstat, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { addCodex, removeCodex, validateCodex } from './codex.js'
import { atomicWrite, readOptional } from './files.js'
import { removeKey, readJson } from './json.js'
import { addPlugin, installed, isolated, known, runProduct, validatePlugin } from './plugins.js'

const launcher = 'sesswire-qoder.mjs'
const qoderCommand = "import '../app/current/tools/sessions/qoder-sdk.js'\n"
const names = {
  codex: ['config.toml'], claude: ['settings.json', known, installed],
  copilot: ['settings.json'], qoder: [launcher]
}

function directories(root, env) {
  return {
    codex: resolve(env.CODEX_HOME || join(homedir(), '.codex')),
    claude: resolve(env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')),
    copilot: resolve(env.COPILOT_HOME || join(homedir(), '.copilot')),
    qoder: join(root, 'bin')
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
  for (const name of names[product]) {
    const path = join(directory, name)
    const original = await readFile(path)
    files[name] = { path, original, text: original ?? '', edits: [] }
  }
  return files
}

function undoFile(product, file, change, warn) {
  if (file.path !== change.path) throw new Error('Product profile changed. Use the original ' + product + ' directory to uninstall.')
  for (const edit of change.edits.toReversed()) {
    let result
    if (product === 'codex') result = removeCodex(file.text, edit)
    else if (product === 'qoder') result = file.text === qoderCommand ? { text: '' } : { modified: true }
    else if (change.file === installed && edit.keys[0] === 'version' && Object.keys(readJson(file.text).plugins ?? {}).length) continue
    else result = removeKey(file.text, edit)
    if (result.modified) { warn('Preserved a changed or missing ' + product + ' setting in ' + change.file); continue }
    file.text = result.text
  }
  if (file.original === undefined || (!change.existed && file.text === '')) file.text = undefined
}

async function validate({ product, files, run, current, removing }) {
  if (product === 'codex') {
    await isolated(home => validateCodex({ text: files['config.toml'].text ?? '', home, run }))
  } else if (product !== 'qoder') {
    await validatePlugin({ product, files, run, current, removing })
  }
}

async function replace(file, value, expected) {
  if (await readFile(file.path) !== expected) throw new Error('Product configuration changed during installation. Please retry.')
  if (value === undefined) await rm(file.path, { force: true })
  else await atomicWrite(file.path, value)
}

// Validate all proposed files before the first replacement. Keep the rollback
// function available until the router health check and release commit finish.
export async function configure({ root, current, selection, record, env = process.env, run = runProduct, warn = console.warn }) {
  const { install, remove, experimental } = selection
  const data = structuredClone(record.data)
  const homes = directories(root, env)
  const pending = []
  for (const product of [...remove, ...Object.keys(install)]) {
    const removing = remove.includes(product)
    if (removing && !data.products[product]) continue
    if (!removing && data.products[product]) { data.products[product].autoJoin = install[product].autoJoin; continue }
    const directory = homes[product]
    const files = await loadFiles(product, directory)
    if (removing) {
      for (const change of data.changes.filter(item => item.product === product)) {
        undoFile(product, files[change.file], change, warn)
      }
      delete data.products[product]
      data.changes = data.changes.filter(item => item.product !== product)
    } else {
      if (product === 'codex') {
        const file = files['config.toml']
        const added = addCodex(file.text, current)
        file.text = added.text
        file.edits.push(added.change)
      } else if (product === 'qoder') {
        const file = files[launcher]
        if (file.original !== undefined) throw new Error('Qoder launcher conflict')
        file.text = qoderCommand
        file.edits.push({ key: launcher, before: null, after: qoderCommand })
      } else await addPlugin({ product, files, directory, current, run, experimental })
      data.products[product] = install[product]
      const installationId = selection.installationId ?? randomUUID()
      for (const [name, file] of Object.entries(files)) {
        data.changes.push({ product, installationId, file: name, path: file.path, existed: file.original !== undefined, edits: file.edits })
      }
    }
    const changed = Object.values(files).filter(file => file.original !== file.text)
    if (changed.length) await validate({ product, files, current, run, removing })
    pending.push(...changed)
  }
  if (JSON.stringify(data) !== JSON.stringify(record.data)) {
    pending.push({ ...record, text: JSON.stringify(data, null, 2) + '\n' })
  }
  const done = []
  const undo = async () => {
    for (const file of done.toReversed()) await replace(file, file.original, file.text)
  }
  if (pending.length) {
    const parent = join(root, 'backups')
    await mkdir(parent, { recursive: true, mode: 0o700 })
    if (!(await lstat(parent)).isDirectory()) throw new Error('Invalid backup directory')
    const backup = await mkdtemp(join(parent, 'products-'))
    for (const [index, file] of pending.entries()) {
      if (file.original !== undefined) await atomicWrite(join(backup, String(index) + '.bak'), file.original)
    }
    await atomicWrite(join(backup, 'files.json'), JSON.stringify(pending.map(file => file.path)))
    try {
      for (const file of pending) { await replace(file, file.text, file.original); done.push(file) }
    } catch (error) { await undo(); throw error }
  }
  return undo
}
