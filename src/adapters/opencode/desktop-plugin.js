import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// Generate a standalone Desktop entry. Its VM cannot import Node modules.
// Pin both paths at generation time, independent of the workspace and PATH.
export async function writeDesktopPlugin(directory) {
  if (!isAbsolute(directory)) throw new Error('Absolute plugin directory required')
  const template = await readFile(new URL('./desktop-window.cjs', import.meta.url), 'utf8')
  const spec = { program: process.execPath, args: [fileURLToPath(new URL('./desktop-helper.js', import.meta.url))], keepStdin: true }
  const code = template.replace('SESSWIRE_HELPER_SPEC', () => JSON.stringify(spec))
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'init.js'), code, { flag: 'wx' })
  await writeFile(join(directory, 'plugin.toml'), [
    'id = "sesswire-desktop"', 'name = "Sesswire"', 'version = "0.1.0"', 'contract = "1.22"',
    'entry = "init.js"', 'capabilities = ["process", "server-write"]', ''
  ].join('\n'), { flag: 'wx' })
}
