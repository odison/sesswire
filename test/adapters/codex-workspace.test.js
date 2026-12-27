import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import test from 'node:test'
import { readCodexWorkspace } from '../../src/adapters/codex-workspace.js'

async function workspace(t) {
  const root = await mkdtemp(join(tmpdir(), 'sesswire project & '))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
  const cwd = join(root, 'sub')
  await mkdir(cwd)
  return { root, cwd }
}

test('hostname is normalized independently of the workspace and unrequested items stay absent', async () => {
  assert.deepEqual(await readCodexWorkspace(null, ['hostname']), { hostname: hostname().trim().replace(/\.+$/, '').toLowerCase() })
  assert.deepEqual(await readCodexWorkspace('.', ['project-name', 'git-branch', 'branch-changes']), {})
  assert.deepEqual(await readCodexWorkspace(process.cwd(), ['pull-request-number']), {})
})

test('project-name accepts a project config outside Git and prefers a parent worktree', async t => {
  const { root, cwd } = await workspace(t)
  await mkdir(join(cwd, '.codex'))
  await writeFile(join(cwd, '.codex', 'config.toml'), '')
  assert.deepEqual(await readCodexWorkspace(cwd, ['project-name']), { 'project-name': 'sub' })
  await writeFile(join(root, '.git'), 'gitdir: ../unavailable')
  assert.deepEqual(await readCodexWorkspace(cwd, ['project-name']), { 'project-name': basename(root) })
})

async function repository(t) {
  const { root, cwd } = await workspace(t)
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: root, GIT_CONFIG_NOSYSTEM: '1' }
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args],
    { cwd: root, env, windowsHide: true, stdio: 'ignore' })
  git('init', '-b', 'main')
  async function commit(contents) {
    await writeFile(join(root, 'sample'), contents)
    git('add', 'sample')
    git('commit', '-m', 'sample')
  }
  await commit('first\nsecond\n')
  return { root, cwd, git, commit }
}

test('branch data ignores dirty files and compares only committed changes against the merge base', async t => {
  const { cwd, root, git, commit } = await repository(t)
  assert.deepEqual(await readCodexWorkspace(cwd, ['branch-changes']), { 'branch-changes': 'No changes' })
  git('checkout', '-b', 'topic/demo')
  await commit('first\nnew\nlast\n')
  await writeFile(join(root, 'sample'), 'uncommitted\n')
  git('config', 'diff.external', 'do-not-run-an-external-diff')
  const items = ['project-name', 'git-branch', 'branch-changes']
  assert.deepEqual(await readCodexWorkspace(cwd, items), {
    'project-name': basename(root), 'git-branch': 'topic/demo', 'branch-changes': '+2 -1'
  })
  git('checkout', '--detach')
  assert.deepEqual(await readCodexWorkspace(cwd, ['git-branch']), {})
})

test('the locally recorded origin default takes precedence over local main', async t => {
  const { root, cwd, git, commit } = await repository(t)
  git('remote', 'add', 'origin', root)
  git('update-ref', 'refs/remotes/origin/trunk', 'HEAD')
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk')
  await commit('new\n')
  assert.deepEqual(await readCodexWorkspace(cwd, ['branch-changes']), { 'branch-changes': '+1 -2' })
})
