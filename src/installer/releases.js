import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { closeSync, openSync } from 'node:fs'
import { copyFile, lstat, mkdir, mkdtemp, readdir, realpath, rename, rm, symlink, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { ensureDataDirectory } from '../runtime/config.js'
import { atomicWrite, readOptional, writeJson } from './files.js'

const windows = process.platform === 'win32'
const versionName = /^(?:previous-(?:[a-f0-9]{40}|[a-f0-9]{64})|[\w.+-]+-[a-f0-9]{12}(?:-[a-f0-9]{8}-dirty)?)$/

async function statEntry(path) {
  try { return await lstat(path) }
  catch (error) { if (error.code !== 'ENOENT') throw error }
}

export async function withInstallation(root, run, recoverData) {
  await ensureDataDirectory(root)
  const app = join(await realpath(root), 'app')
  const versions = join(app, 'versions')
  for (const path of [app, versions]) {
    await mkdir(path, { recursive: true, mode: 0o700 })
    if (!(await lstat(path)).isDirectory()) throw new Error('Expected an installation directory, not a link')
  }
  const db = new DatabaseSync(join(app, 'install.lock.sqlite'))
  try {
    db.exec('BEGIN EXCLUSIVE')
    const paths = { app, versions, current: join(app, 'current'), saved: join(app, 'current.old'),
      next: join(app, 'current.new'), record: join(app, 'release.json') }
    const state = await recover(paths, recoverData)
    return await run(paths, state)
  } finally { db.close() }
}

async function linkedVersion(paths, path) {
  const info = await statEntry(path)
  if (!info) return null
  if (!info.isSymbolicLink()) throw new Error('Unexpected entry in place of a Sesswire link')
  const target = await realpath(path)
  if (dirname(target) !== paths.versions || !versionName.test(basename(target))) throw new Error('Unexpected Sesswire link target')
  return basename(target)
}

// release.json is the commit point. A power loss between either of the Windows
// junction renames is recoverable without guessing which version was tested.
async function recover(paths, recoverData) {
  const savedState = await readOptional(paths.record)
  const state = savedState === undefined ? { current: null, previous: null } : JSON.parse(savedState)
  for (const name of [state.current, state.previous]) {
    if (name !== null && (typeof name !== 'string' || !versionName.test(name) ||
        !(await statEntry(join(paths.versions, name)))?.isDirectory())) throw new Error('Invalid installed version')
  }
  const saved = await linkedVersion(paths, paths.saved)
  const current = await linkedVersion(paths, paths.current)
  const next = await linkedVersion(paths, paths.next)
  const revert = saved && saved === state.current
  const initial = !savedState && current && await readOptional(join(paths.versions, current, '.installed')) === current
  if (!revert && !initial && state.current !== current) {
    throw new Error('Installed version does not match current. Check app/release.json')
  }
  // stop.ps1 authenticates against the live junction. Keep it intact until
  // the uncommitted supervisor releases both locks and its database is restored.
  const finish = await recoverData?.(paths, state, current)
  if (revert) {
    if (current) await unlink(paths.current)
    await rename(paths.saved, paths.current)
  } else if (initial) await unlink(paths.current)
  else if (saved) await unlink(paths.saved)
  if (next) await unlink(paths.next)
  return await finish?.() ?? state
}

function sourceInfo(source, allowDirty) {
  const git = (...args) => execFileSync('git', args, { cwd: source, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  const dirty = Boolean(git('status', '--porcelain'))
  if (dirty && !allowDirty) throw new Error('Uncommitted changes. Commit first or explicitly use --allow-dirty for development.')
  const commit = git('rev-parse', 'HEAD').trim().slice(0, 12)
  const files = git('ls-files', '-z', '--cached', '--others', '--exclude-standard').split('\0').filter(Boolean)
  return { commit, dirty, files }
}

async function npm(cwd, args, env, app) {
  console.log('Running npm ' + args[0] + ' in a separate version directory...')
  const command = windows ? 'cmd.exe' : 'npm'
  const argv = windows ? ['/d', '/c', 'npm', ...args] : args
  const log = join(app, 'npm-' + args[0] + '.log')
  const output = openSync(log, 'w', 0o600)
  try { execFileSync(command, argv, { cwd, env, windowsHide: true, stdio: ['ignore', output, output] }) }
  catch { throw new Error('Installation failed during npm ' + args[0] + '. Check Node.js, npm and the source checkout. Output: ' + log) }
  finally { closeSync(output) }
  await rm(log, { force: true })
}

function buildEnvironment(local) {
  const env = { ...process.env, LOCALAPPDATA: local, CODEX_HOME: join(local, 'codex'),
    COPILOT_HOME: join(local, 'copilot'), CLAUDE_CONFIG_DIR: join(local, 'claude'),
    OPENCODE_CONFIG_DIR: join(local, 'opencode'), APPDATA: join(local, 'roaming'), RUNE_DIRS_ROOT: join(local, 'rune') }
  for (const key of Object.keys(env)) if (/^SESSWIRE_|^NODE_TEST_CONTEXT$|^OPENCODE_CONFIG(?:_CONTENT)?$/i.test(key)) delete env[key]
  return env
}

// A separate Git index exports only the selected commit, including its lockfile.
// Never check out a revision over the user's repository or use the live index.
export async function preparePrevious(paths, source, commit, { runNpm = npm } = {}) {
  if (typeof commit !== 'string' || !/^(?:[\da-f]{40}|[\da-f]{64})$/i.test(commit)) {
    throw new Error('Specify the full previous commit with --previous-commit before migrating a checkout.')
  }
  const local = await mkdtemp(join(tmpdir(), 'sesswire-export-'))
  const staging = await mkdtemp(join(paths.versions, '.previous-'))
  try {
    const git = (...args) => execFileSync('git', ['--no-replace-objects', '-c', 'core.symlinks=false', ...args], {
      cwd: source, env: { ...process.env, GIT_INDEX_FILE: join(local, 'index') },
      windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']
    })
    commit = commit.toLowerCase()
    try {
      if (git('rev-parse', '--verify', commit + '^{commit}').trim() !== commit) throw new Error()
    } catch { throw new Error('Unknown or invalid --previous-commit. Specify an existing full commit ID.') }
    const id = 'previous-' + commit
    const target = join(paths.versions, id)
    const existing = await statEntry(target)
    if (existing) {
      if (existing.isDirectory() && await readOptional(join(target, '.installed')) === id) return id
      throw new Error('Unverified previous release directory')
    }
    git('read-tree', commit)
    git('checkout-index', '--all', '--prefix=' + staging.replaceAll('\\', '/') + '/')
    if (JSON.parse(await readOptional(join(staging, 'package.json')) ?? '{}').name !== 'sesswire' ||
        !(await statEntry(join(staging, 'package-lock.json')))?.isFile()) throw new Error('Expected a locked Sesswire checkout')
    await runNpm(staging, ['ci', '--no-audit', '--no-fund'], buildEnvironment(local), paths.app)
    await atomicWrite(join(staging, '.installed'), id)
    await rename(staging, target)
    return id
  } finally {
    await rm(local, { recursive: true, force: true })
    await rm(staging, { recursive: true, force: true })
  }
}

export async function prepareVersion(paths, source, { allowDirty, runNpm = npm } = {}) {
  source = await realpath(source)
  const { commit, dirty, files } = sourceInfo(source, allowDirty)
  const { name, version } = JSON.parse(await readOptional(join(source, 'package.json')))
  const id = version + '-' + commit + (dirty ? '-' + randomUUID().slice(0, 8) + '-dirty' : '')
  if (name !== 'sesswire' || !versionName.test(id)) throw new Error('Invalid Sesswire package or version')
  const target = join(paths.versions, id)
  if (await statEntry(target)) {
    if ((await lstat(target)).isDirectory() && await readOptional(join(target, '.installed')) === id) return id
    throw new Error('Existing version directory does not belong to this installation')
  }
  const staging = await mkdtemp(join(paths.versions, '.build-'))
  const local = await mkdtemp(join(tmpdir(), 'sesswire-check-'))
  try {
    for (const file of files) {
      if (!/^(?:src\/|scripts\/|tools\/|test\/|\.claude-plugin\/|\.github\/plugin\/|package(?:-lock)?\.json$|install\.(?:ps1|sh)$)/.test(file)) continue
      const input = join(source, file)
      const entry = await statEntry(input)
      if (!entry && dirty) continue
      if (!entry?.isFile() || await realpath(input) !== resolve(source, file)) throw new Error('Unexpected source link')
      const output = join(staging, file)
      await mkdir(dirname(output), { recursive: true })
      await copyFile(input, output)
    }
    const env = buildEnvironment(local)
    await runNpm(staging, ['ci', '--no-audit', '--no-fund'], env, paths.app)
    await runNpm(staging, ['test'], env, paths.app)
    await atomicWrite(join(staging, '.installed'), id)
    await rename(staging, target)
    return id
  } finally {
    await rm(local, { recursive: true, force: true })
    await rm(staging, { recursive: true, force: true })
  }
}

export async function activate(paths, state, id, { check = async () => {}, beforeSwitch, abort, metadata = {}, recoverData } = {}) {
  if (!id || !versionName.test(id) || await readOptional(join(paths.versions, id, '.installed')) !== id) {
    throw new Error('No verified release available')
  }
  if (id === state.current) {
    try { await check(); return state }
    catch (error) { await abort?.(); await recover(paths, recoverData); throw error }
  }
  const next = { ...metadata, current: id, previous: state.current }
  try {
    await symlink(join(paths.versions, id), paths.next, windows ? 'junction' : 'dir')
    await beforeSwitch?.()
    if (state.current) await rename(paths.current, paths.saved)
    await rename(paths.next, paths.current)
    await check()
    await writeJson(paths.record, next)
  } catch (error) {
    await abort?.()
    await recover(paths, recoverData)
    throw error
  }
  if (state.current) await unlink(paths.saved).catch(() => {}) // Also handled on the next run.
  return next
}

function processList() {
  const [command, ...args] = windows
    ? ['powershell.exe', '-NoProfile', '-Command', '$ErrorActionPreference="Stop"; [Console]::OutputEncoding=[Text.Encoding]::UTF8; (Get-CimInstance Win32_Process).CommandLine']
    : ['ps', '-axww', '-o', 'command=']
  return execFileSync(command, args, { encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] })
}

export async function prune(paths, state, list = processList) {
  const old = (await readdir(paths.versions, { withFileTypes: true })).filter(entry => entry.isDirectory() &&
    versionName.test(entry.name) && ![state.current, state.previous].includes(entry.name))
  if (!old.length) return
  // A live plugin may only identify its host or the stable link. In that case
  // the loaded version is ambiguous, so defer collection until the next run.
  const normalize = value => value.replaceAll('\\', '/').toLowerCase()
  const commands = normalize(list())
  if (commands.includes(normalize(paths.current)) || /\b(?:claude|copilot|qodercli|opencode)\b/.test(commands)) return
  for (const { name } of old) {
    const target = join(paths.versions, name)
    if (!commands.includes(normalize(target)) && await readOptional(join(target, '.installed')) === name) {
      await rm(target, { recursive: true })
    }
  }
}
