import { accessSync, constants, statSync } from 'node:fs'
import { delimiter, resolve } from 'node:path'

const products = ['codex', 'claude', 'copilot', 'qoder', 'opencode']
const notices = {
  qoder: 'Starting a Qoder SDK session may use one model call.',
  opencode: 'OpenCode requires an explicit sesswire_join in each new interactive session.'
}

export function productCommand(product) {
  const folders = (process.env.PATH ?? '').split(delimiter).filter(Boolean)
  const extensions = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', '.com'] : ['']
  const command = product === 'qoder' ? 'qodercli' : product
  for (const folder of folders) {
    for (const ext of extensions) {
      const file = resolve(folder.replace(/^"(.*)"$/, '$1'), command + ext)
      try {
        if (!statSync(file, { throwIfNoEntry: false })?.isFile()) continue
        accessSync(file, constants.X_OK)
        return file
      } catch { /* Check the next candidate. */ }
    }
  }
}

function list(value, option) {
  const names = value.split(',').map(name => name.trim().toLowerCase())
  if (names.some(name => !products.includes(name)) || new Set(names).size !== names.length) {
    throw new Error('Use each product at most once with --' + option + ' (' + products.join(', ') + ').')
  }
  return names
}

async function confirm(ask, question, defaultYes = false) {
  for (;;) {
    const answer = (await ask(question + (defaultYes ? ' [Y/n] ' : ' [y/N] '))).trim().toLowerCase()
    if (!answer) return defaultYes
    if (answer === 'y' || answer === 'yes') return true
    if (answer === 'n' || answer === 'no') return false
    question = 'Please enter y or n.'
  }
}

function interactiveInstall(values, ask) {
  return !!ask && !values['non-interactive'] && !values.rollback && values.uninstall === undefined &&
    values.products === undefined && values['no-auto-join'] === undefined
}

export async function selectWindowsStartup(values, ask) {
  if (values.startup) return true
  if (values['no-startup']) return false
  if (interactiveInstall(values, ask)) return confirm(ask, 'Start Sesswire automatically when you sign in to Windows?', true)
}

// Keep explicit OpenCode selections even on repeat installs so conflicts remain fatal.
export async function selectProducts(values, { ask, detected, existing = {} } = {}) {
  const result = { install: {}, remove: [], all: false, experimental: false }
  const explicit = values.products !== undefined || values['no-auto-join'] !== undefined
  const accept = !!values['accept-experimental']
  if (values.rollback || values.uninstall !== undefined) {
    if (explicit || accept || (values.rollback && values.uninstall !== undefined)) {
      throw new Error('Do not combine --rollback or --uninstall with another product operation.')
    }
    if (values.rollback) return result
    result.all = values.uninstall.trim().toLowerCase() === 'all'
    result.remove = result.all ? Object.keys(existing) : list(values.uninstall, 'uninstall')
    return result
  }

  const interactive = interactiveInstall(values, ask)
  const disabled = values['no-auto-join'] === undefined ? [] : list(values['no-auto-join'], 'no-auto-join')
  const selected = interactive ? detected ?? products.filter(productCommand)
    : values.products === undefined ? disabled : list(values.products, 'products')
  if (disabled.some(name => !selected.includes(name))) throw new Error('--no-auto-join must be a subset of --products.')
  if (accept && !selected.includes('copilot')) throw new Error('--accept-experimental requires Copilot.')
  for (const name of selected) {
    const prior = existing[name]
    const manualOnly = name === 'opencode'
    let autoJoin = manualOnly ? false : (prior?.autoJoin ?? true)
    if (interactive) {
      const notice = notices[name] ? notices[name] + ' ' : ''
      if (!await confirm(ask, notice + 'Configure ' + name + '?', !!prior)) continue
      if (!manualOnly) autoJoin = await confirm(ask, 'Automatically join ' + name + ' sessions?', autoJoin)
    } else {
      if (notices[name] && (!prior || manualOnly)) console.warn(notices[name])
      if (disabled.includes(name)) autoJoin = false
    }
    if (name === 'copilot' && !prior) {
      result.experimental = accept || (interactive && await confirm(ask, 'Enable Copilot experimental features if needed?'))
    }
    if (manualOnly || autoJoin !== prior?.autoJoin) result.install[name] = { autoJoin }
  }
  return result
}
