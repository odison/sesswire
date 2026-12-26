import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { activate, prepareVersion, prune, withInstallation } from '../../src/installer/releases.js'

async function fixture(t) {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'sesswire releases ')))
  t.after(() => rm(temp, { recursive: true, force: true, maxRetries: 3 }))
  const root = join(temp, 'Sesswire')
  const source = join(temp, 'source')
  await mkdir(join(source, 'src'), { recursive: true })
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com',
    '-c', 'commit.gpgsign=false', ...args], { cwd: source, stdio: 'ignore' })
  git('init')
  await writeFile(join(source, 'package.json'), '{"name":"sesswire","version":"0.1.0"}')
  const commit = async text => {
    await writeFile(join(source, 'src', 'fixture'), text)
    git('add', '.')
    git('commit', '-m', text)
  }
  await commit('one')
  const runNpm = async (cwd, args, env) => {
    assert.ok(cwd.startsWith(root))
    assert.notEqual(env.LOCALAPPDATA, process.env.LOCALAPPDATA)
    assert.equal(env.SESSWIRE_TOKEN, undefined)
    assert.equal(env.SESSWIRE_URL, undefined)
    if (args[0] === 'ci') await writeFile(join(cwd, 'dependencies'), 'ready')
    else assert.equal(await readFile(join(cwd, 'dependencies'), 'utf8'), 'ready')
  }
  return { root, source, commit, runNpm }
}

const active = paths => readFile(join(paths.current, 'src', 'fixture'), 'utf8')

test('prepare is isolated, rejects dirty sources and keeps a running, current and previous version', async t => {
  const { root, source, commit, runNpm } = await fixture(t)
  await withInstallation(root, async (paths, state) => {
    const build = () => prepareVersion(paths, source, { runNpm })
    const one = await build()
    assert.equal(await build(), one)
    state = await activate(paths, state, one)
    await writeFile(join(source, 'src', 'fixture'), 'dirty')
    await assert.rejects(build(), /Uncommitted/)
    assert.match(await prepareVersion(paths, source, { runNpm, allowDirty: true }), /-dirty$/)
    assert.equal(await active(paths), 'one')
    await commit('two')
    const two = await build()
    state = await activate(paths, state, two)
    assert.equal(await active(paths), 'two')
    await commit('three')
    const three = await build()
    state = await activate(paths, state, three)
    const old = join(paths.versions, one)
    await prune(paths, state, () => 'node ' + old)
    assert.equal(await realpath(old), old)
    await prune(paths, state, () => '')
    await assert.rejects(realpath(old), { code: 'ENOENT' })
    state = await activate(paths, state, state.previous)
    assert.equal(state.previous, three)
    assert.equal(await active(paths), 'two')
  })
})

test('dependency, self-check and activation failures preserve the working release', async t => {
  const { root, source, commit, runNpm } = await fixture(t)
  await withInstallation(root, async (paths, state) => {
    state = await activate(paths, state, await prepareVersion(paths, source, { runNpm }))
    await commit('two')
    for (const fail of ['ci', 'test']) {
      await assert.rejects(prepareVersion(paths, source, { runNpm: (cwd, [step]) => {
        if (fail === step) throw new Error('failed ' + step)
      } }), new RegExp('failed ' + fail))
      assert.equal(await active(paths), 'one')
    }
    const two = await prepareVersion(paths, source, { runNpm })
    await assert.rejects(activate(paths, state, two, { check: () => { throw new Error('health') } }), /health/)
    assert.equal(await active(paths), 'one')
    await assert.rejects(withInstallation(root, () => {}), /locked/)
    // Simulate abrupt exit on either side of the second junction rename.
    await symlink(join(paths.versions, two), paths.next, process.platform === 'win32' ? 'junction' : 'dir')
    await rename(paths.current, paths.saved)
  })
  await withInstallation(root, async (paths, state) => {
    assert.equal(await active(paths), 'one')
    const two = await prepareVersion(paths, source, { runNpm })
    await rename(paths.current, paths.saved)
    await symlink(join(paths.versions, two), paths.current, process.platform === 'win32' ? 'junction' : 'dir')
  })
  await withInstallation(root, async paths => assert.equal(await active(paths), 'one'))
})
