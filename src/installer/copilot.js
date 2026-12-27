import { createHash, randomUUID } from 'node:crypto'
import { lstat, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { privateJsonFiles } from '../runtime/private-json.js'
import { addKey, jsonString, readJson } from './json.js'

export const commandFile = 'copilot-statusline.json'
const commandKeys = ['statusLine', 'command']
const wrapper = current => join(current, 'src', 'adapters', 'copilot', 'statusline.js')
const windows = process.platform === 'win32'
const digest = text => createHash('sha256').update(text).digest('hex')
const encode = literal => '{"command":' + literal + '}'
export const statusEdit = edit => edit.keys?.[0] === 'statusLine'
const isWrapper = command => /(?:^|[\\/])src[\\/]adapters[\\/]copilot[\\/]statusline\.js\b/i.test(command)
export const isCopilotWrapperCommand = isWrapper
const object = value => value && typeof value === 'object' && !Array.isArray(value)

export async function hasCopilotWrapper(current) {
  try { return (await lstat(wrapper(current))).isFile() }
  catch (error) { if (error.code !== 'ENOENT') throw error }
}

function quote(path) {
  // The CLI expands environment references even inside shell quotes.
  if (/[\r\n\0]|\$[A-Za-z_{]/.test(path) || (windows && /["%!]/.test(path))) return
  return windows ? '"' + path + '"' : "'" + path.replaceAll("'", "'\\''") + "'"
}

export function skipCopilot(warn, reason) {
  warn('Skipped Copilot status line: ' + reason + '. Check your settings and use sesswire_identity to see your address.')
}

// Always build a separate candidate. A failed status preflight or CLI check
// must not discard the plugin installation or a changed auto-join preference.
export async function addCopilotLine(root, current, file, warn) {
  const settings = readJson(file.text)
  const { footer, statusLine: line = {} } = settings
  if (footer?.showCustom === false) return skipCopilot(warn, 'footer.showCustom is false')
  if ((footer !== undefined && (!object(footer) || (footer.showCustom !== undefined && typeof footer.showCustom !== 'boolean'))) ||
      !object(line) || (line.type !== undefined && line.type !== 'command') ||
      (line.command !== undefined && (typeof line.command !== 'string' || !line.command.trim() || line.command.includes('\0'))) ||
      (line.padding !== undefined && (!Number.isSafeInteger(line.padding) || line.padding < 0)) ||
      (line.refreshInterval !== undefined && (!Number.isInteger(line.refreshInterval) || line.refreshInterval < 1 || line.refreshInterval > 2147483))) {
    return skipCopilot(warn, 'unrecognized footer or statusLine settings')
  }
  if (isWrapper(line.command)) return skipCopilot(warn, 'a wrapper already exists without a matching registration')
  const path = join(root, commandFile)
  try {
    await lstat(path)
    return skipCopilot(warn, 'an unregistered ' + commandFile + ' already exists')
  } catch (error) { if (error.code !== 'ENOENT') throw error }
  const parts = [process.execPath, wrapper(current)].map(quote)
  if (parts.includes(undefined)) return skipCopilot(warn, 'the installation path cannot be safely quoted')
  const command = parts.join(' ')
  let text = file.text, saved
  const edits = []
  function add(key, value) {
    const result = addKey(text, ['statusLine', key], value)
    text = result.text
    edits.push(result.change)
  }
  if (line.type === undefined) add('type', 'command')
  if (line.command === undefined) add('command', command)
  else {
    const literal = jsonString(text, commandKeys)
    const contents = encode(literal.raw)
    if (Buffer.byteLength(contents) > 128 * 1024) return skipCopilot(warn, 'the original status command is too long')
    saved = { product: 'copilot', name: commandFile, path, text: contents }
    edits.push({ keys: commandKeys, after: command, commandDigest: digest(contents) })
    text = literal.replace(JSON.stringify(command))
  }
  if (line.refreshInterval === undefined) add('refreshInterval', 1)
  return { text, edits, saved, refresh: line.refreshInterval === undefined }
}

export async function savedCopilotCommand(root, edit, file, warn) {
  if (!edit) return
  const currentCommand = jsonString(file.text, commandKeys)?.value
  const path = join(root, commandFile)
  let contents
  try {
    const info = await lstat(path)
    if (info.isFile() && info.nlink === 1 && info.size <= 128 * 1024) contents = await readFile(path, 'utf8')
  } catch (error) { if (error.code !== 'ENOENT') throw error }
  if (contents && digest(contents) === edit.commandDigest) {
    if (currentCommand !== edit.after && isWrapper(currentCommand)) {
      warn('Preserved the changed Copilot wrapper and its original command backup.')
      return
    }
    file.commandLiteral = jsonString(contents, ['command']).raw
    return { product: 'copilot', name: commandFile, path, original: contents, text: undefined }
  }
  warn('Preserved a changed or missing ' + commandFile + '. Check your original Copilot command.')
  if (jsonString(file.text, commandKeys)?.value !== edit.after) return
  // The working copy was changed. Recover only from a verified private backup.
  try {
    if (!/^products-[a-zA-Z0-9]+$/.test(edit.backup) || !Number.isSafeInteger(edit.index) || edit.index < 0) throw new Error()
    const dir = join(root, 'backups', edit.backup)
    const source = join(dir, edit.index + '.bak')
    if (!(await lstat(dirname(dir))).isDirectory() || !(await lstat(dir)).isDirectory() || !(await lstat(source)).isFile()) throw new Error()
    const literal = jsonString(await readFile(source, 'utf8'), commandKeys).raw
    if (digest(encode(literal)) !== edit.commandDigest) throw new Error()
    file.commandLiteral = literal
  } catch { throw new Error('Restore the original Copilot command backup before removing the wrapper.') }
}

export function undoCommand(file, edit) {
  const value = jsonString(file.text, commandKeys)
  if (value?.value !== edit.after) return { modified: true }
  const literal = file.commandLiteral ?? jsonString(file.original, commandKeys)?.raw
  if (!literal || digest(encode(literal)) !== edit.commandDigest) throw new Error('Damaged product backup for Copilot')
  return { text: value.replace(literal) }
}

export function restoreCommand(text, edit, warn) {
  const value = jsonString(text, commandKeys)
  if (value && digest(encode(value.raw)) === edit.commandDigest) return value.replace(JSON.stringify(edit.after))
  warn('Preserved a changed Copilot status command.')
  return text
}

// Windows ignores mode 0600. Stage the file under an owner-only inheritable
// DACL before the atomic rename, so the original command is never public.
export async function writePrivateCommand(path, text) {
  const dir = join(dirname(path), '.copilot-' + randomUUID())
  await privateJsonFiles(dir)
  const temp = join(dir, 'command.tmp')
  try {
    await writeFile(temp, text, { mode: 0o600, flag: 'wx', flush: true })
    await rename(temp, path)
  } finally {
    await rm(temp, { force: true })
    await rm(dir, { recursive: true, force: true })
  }
}
