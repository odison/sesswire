import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { isolated, runProduct } from '../../src/installer/plugins.js'
import { selectProducts } from '../../src/installer/selection.js'

test('Windows detection and execution agree on npm shims in a quoted PATH', { skip: process.platform !== 'win32' }, async () => {
  await isolated(async home => {
    const bin = join(home, 'npm & tools %TEMP%!')
    await mkdir(bin)
    await writeFile(join(bin, 'args.cjs'), 'process.stdout.write(JSON.stringify(process.argv.slice(2)))')
    const shim = '@"' + process.execPath + '" "%~dp0args.cjs" %*\r\n'
    await writeFile(join(bin, 'claude.cmd'), shim)
    await writeFile(join(bin, 'copilot.bat'), shim)
    const old = process.env.PATH
    try {
      process.env.PATH = '"' + bin + '"'
      const choice = await selectProducts({}, { ask: () => 'y' })
      assert.deepEqual(Object.keys(choice.install), ['claude', 'copilot'])
      const args = ['plugin', 'marketplace', 'add', join(home, 'User & Data (1) %TEMP%!你好', 'app', 'current')]
      for (const name of Object.keys(choice.install)) {
        assert.deepEqual(JSON.parse(runProduct(name, args, home)), args)
      }
      await writeFile(join(bin, 'claude.cmd'), '@echo private-output\r\n@echo private-error 1>&2\r\n@exit /b 1\r\n')
      assert.throws(() => runProduct('claude', args, home), { message: 'Could not run the claude CLI in an isolated profile.' })
    } finally { process.env.PATH = old }
  })
})
