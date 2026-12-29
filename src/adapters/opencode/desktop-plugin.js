import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'

// Generate a standalone Desktop entry. Its VM cannot import Node modules.
// Pin both paths at generation time, independent of the workspace and PATH.
export async function desktopPluginFiles(adapter = import.meta.dirname) {
  if (!isAbsolute(adapter)) throw new Error('Absolute adapter directory required')
  // During rollback the selected release can differ from the running installer.
  const { name, version } = JSON.parse(await readFile(join(adapter, '../../../package.json'), 'utf8'))
  if (name !== 'sesswire' || typeof version !== 'string' || !/^[a-zA-Z0-9.+-]+$/.test(version)) {
    throw new Error('Invalid Sesswire release for OpenCode Desktop')
  }
  const template = await readFile(join(adapter, 'desktop-window.cjs'), 'utf8')
  if (template.split('SESSWIRE_HELPER_SPEC').length !== 2) throw new Error('Invalid OpenCode Desktop template')
  const spec = { program: process.execPath, args: [join(adapter, 'desktop-helper.js')], keepStdin: true }
  const code = template.replace('SESSWIRE_HELPER_SPEC', () => JSON.stringify(spec))
  const manifest = [
    'id = "sesswire-desktop"', 'name = "Sesswire"', 'version = "' + version + '"', 'contract = "1.22"',
    'entry = "init.js"', 'capabilities = ["process", "server-write"]', ''
  ].join('\n')
  return { 'init.js': code, 'plugin.toml': manifest }
}

export async function writeDesktopPlugin(directory) {
  if (!isAbsolute(directory)) throw new Error('Absolute plugin directory required')
  const files = await desktopPluginFiles()
  await mkdir(directory, { recursive: true })
  for (const [name, text] of Object.entries(files)) await writeFile(join(directory, name), text, { flag: 'wx' })
}
