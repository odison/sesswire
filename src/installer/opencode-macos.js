import { statSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

// OpenCode 2.7.0, apps/desktop/src/workspace/system/dirs.rs. The stable
// build keeps both data and config under the same Application Support root.
export function macDesktopRoot(home) {
  if (!home || !isAbsolute(home)) throw new Error('OpenCode Desktop requires an absolute HOME or RUNE_DIRS_ROOT.')
  return join(home, 'Library', 'Application Support')
}

export function macDesktopApp(home, applications = '/Applications') {
  const folders = home && isAbsolute(home) ? [join(home, 'Applications'), applications] : [applications]
  for (const folder of folders) {
    const app = join(folder, 'OpenCode.app')
    try {
      if (statSync(join(app, 'Contents', 'Info.plist'), { throwIfNoEntry: false })?.isFile()) return app
    } catch { /* Optional discovery must not block other applications or products. */ }
  }
}
