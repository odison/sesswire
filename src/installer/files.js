import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

export async function readOptional(path) {
  try { return await readFile(path, 'utf8') }
  catch (error) { if (error.code !== 'ENOENT') throw error }
}

export async function atomicWrite(path, value) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = path + '.' + randomUUID() + '.tmp'
  try {
    await writeFile(temporary, value, { flag: 'wx', mode: 0o600, flush: true })
    await rename(temporary, path)
  } finally { await rm(temporary, { force: true }) }
}

export const writeJson = (path, value) => atomicWrite(path, JSON.stringify(value, null, 2) + '\n')
