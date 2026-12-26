import { realpathSync } from 'node:fs'

export function isMain(meta) {
  if (meta.main !== undefined) return meta.main
  // Node 24.0 and 24.1 resolve the module filename but can leave symlinks in argv.
  if (!process.argv[1]) return false
  try { return meta.filename === realpathSync(process.argv[1]) }
  catch { return false } // e.g. an argument to node -e, not a script path
}
