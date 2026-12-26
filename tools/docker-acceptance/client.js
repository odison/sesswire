// Executed only inside a test container. The host sends JSON on stdin so even
// fully escaped message bodies fit on Windows. Credentials stay on this node.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { localPaths } from '../../src/runtime/config.js'

const { path, body } = JSON.parse(readFileSync(0, 'utf8'))
const { tokenPath, adminTokenPath, observerTokenPath } = localPaths()
const credential = file => readFileSync(file, 'utf8').trim()
const file = path.startsWith('admin/') ? adminTokenPath : path === 'observe' ? observerTokenPath : tokenPath
const deadline = Date.now() + 10_000
for (;;) {
  try {
    const response = await fetch('http://127.0.0.1:' + process.env.SESSWIRE_PORT + '/v1/' + path, {
      method: 'POST', signal: AbortSignal.timeout(6000), body: JSON.stringify(body),
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + credential(file) }
    })
    const result = await response.json()
    if (path === 'health') {
      result.uid = process.getuid()
      result.credentials = [tokenPath, adminTokenPath, observerTokenPath].map(file =>
        createHash('sha256').update(credential(file)).digest('hex'))
    }
    console.log(JSON.stringify({ status: response.status, result }))
    break
  } catch (error) {
    if (path !== 'health' || Date.now() >= deadline ||
        !['ENOENT', 'ECONNREFUSED', 'ECONNRESET'].includes(error.cause?.code ?? error.code)) throw error
    await delay(100)
  }
}
