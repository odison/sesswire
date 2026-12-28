import { execFile } from 'node:child_process'
import { stat } from 'node:fs/promises'
import { homedir, hostname } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
const devNull = process.platform === 'win32' ? 'NUL' : '/dev/null'

// Resolve the executable outside the workspace, especially on Windows. Pass
// only what Git needs, without inheriting credentials or a different GIT_DIR.
async function git(cwd, ...args) {
  try {
    const { stdout } = await run('git', ['--no-pager', '-C', cwd,
      '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=' + devNull, ...args], {
      cwd: dirname(process.execPath), shell: false, windowsHide: true, timeout: 2000, maxBuffer: 256 * 1024,
      env: {
        PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
        GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0',
        GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: ''
      }
    })
    return stdout.trim()
  } catch { return null }
}

async function defaultRef(cwd) {
  const names = await git(cwd, 'remote')
  if (names === null) return
  if (names) {
    const remotes = names.split(/\r?\n/)
    const remote = remotes.includes('origin') ? 'origin' : remotes[0]
    // Only use a verified local tracking ref. Never ask a remote for its HEAD.
    const prefix = 'refs/remotes/' + remote + '/'
    const ref = await git(cwd, 'symbolic-ref', '--quiet', prefix + 'HEAD')
    if (ref?.startsWith(prefix) && await git(cwd, 'rev-parse', '--verify', '--quiet', ref)) return ref
    return
  }
  for (const ref of ['refs/heads/main', 'refs/heads/master']) {
    if (await git(cwd, 'rev-parse', '--verify', '--quiet', ref)) return ref
  }
}

async function branchChanges(cwd) {
  const ref = await defaultRef(cwd)
  if (!ref) return
  const base = await git(cwd, 'merge-base', 'HEAD', ref)
  if (!base || !/^(?:[\da-f]{40}|[\da-f]{64})$/.test(base)) return
  const stats = await git(cwd, 'diff', '--no-ext-diff', '--no-textconv', '--numstat', base + '..HEAD', '--')
  if (stats === null) return
  let added = 0
  let removed = 0
  // Binary entries have dashes instead of counts.
  for (const [, plus, minus] of stats.matchAll(/^(\d+)\t(\d+)\t/gm)) {
    added += Number(plus)
    removed += Number(minus)
  }
  return added || removed ? '+' + added + ' -' + removed : 'No changes'
}

const metadata = path => stat(path).catch(() => null)

async function projectName(cwd) {
  let project
  for (let dir = cwd; ; dir = dirname(dir)) {
    const entry = await metadata(join(dir, '.git'))
    if (entry && (!entry.isDirectory() || await metadata(join(dir, '.git', 'HEAD')))) return basename(dir) || dir
    if (!project && dir !== homedir() && (await metadata(join(dir, '.codex', 'config.toml')))?.isFile()) project = basename(dir)
    if (dir === dirname(dir)) return project
  }
}

export async function readCodexWorkspace(cwd, items) {
  const result = {}
  const local = typeof cwd === 'string' && !cwd.includes('\0') &&
    (process.platform === 'win32' ? /^[a-z]:[\\/]/i.test(cwd) : cwd.startsWith('/'))
  async function load(item, lookup) {
    if (!items.includes(item) || (!local && item !== 'hostname')) return
    try {
      const value = await lookup(cwd)
      if (value) result[item] = value
    } catch { /* Other fields still have useful values. */ }
  }
  await Promise.all([
    load('hostname', () => hostname().trim().replace(/\.+$/, '').toLowerCase()),
    load('project-name', projectName),
    load('git-branch', cwd => git(cwd, 'branch', '--show-current')),
    load('branch-changes', branchChanges)
  ])
  return result
}
