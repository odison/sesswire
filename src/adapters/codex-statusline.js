import { homedir, userInfo } from 'node:os'
import { relative, isAbsolute, join, sep } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { SHORTCODE } from '../core/addressing.js'
import { readCodexWorkspace } from './codex-workspace.js'

const defaults = ['model-with-reasoning', 'current-dir', 'thread-name']
const aliases = new Map(Object.entries({
  'model-name': 'model', project: 'project-name', 'project-root': 'project-name', 'session-id': 'thread-id',
  'model-provider': 'provider', approval: 'approval-mode', 'context-usage': 'context-used', status: 'run-state'
}))
const workspaceItems = new Set(['git-branch', 'branch-changes', 'project-name', 'hostname'])
const colors = new Map()
for (const [color, items] of Object.entries({
  model: 'model model-with-reasoning reasoning provider', path: 'current-dir project-name',
  branch: 'git-branch branch-changes', state: 'run-state', metadata: 'profile hostname codex-version thread-id',
  mode: 'permissions approval-mode fast-mode daybreak raw-output', thread: 'thread-title thread-name workspace-headline',
  usage: 'context-remaining context-used context-window-size used-tokens total-input-tokens total-output-tokens thread-credits estimated-thread-cost',
  limit: 'five-hour-limit weekly-limit'
})) for (const item of items.split(' ')) colors.set(item, 'status-' + color)

// Call on the parsed [tui] table before selecting a provider. Codex filters
// unknown items out of the resource snapshot, so a runtime check alone is late.
export function checkCodexStatusline(tui = {}) {
  const provider = tui?.status_line_provider
  const other = provider !== undefined && provider !== 'default' &&
    !(provider?.server === 'sesswire' && provider.tool === 'sesswire_statusline')
  const items = tui?.status_line === undefined ? defaults : tui.status_line
  const invalid = !Array.isArray(items) || items.some(item => typeof item !== 'string')
  const missing = invalid ? [] : [...new Set(items.filter(item => !colors.has(item) && !aliases.has(item)))]
  const reason = other ? 'existing-provider' : invalid ? 'invalid-items' : missing.length ? 'unsupported-items' : null
  return { supported: !reason, missing, reason }
}

function plain(value) {
  if (typeof value !== 'string') return ''
  return stripVTControlCharacters(value.slice(0, 4096)).replace(/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu, '').toWellFormed()
}

function profileHome() {
  // Windows Codex uses the system profile, even under an isolated USERPROFILE.
  try { return process.platform === 'win32' ? userInfo().homedir : homedir() }
  catch { return null }
}

function directory(cwd, home) {
  if (!cwd || !home || typeof cwd !== 'string') return cwd
  const part = relative(home, cwd)
  if (part === '..' || part.startsWith('..' + sep) || isAbsolute(part)) return cwd
  return join('~', part)
}

const units = ['', 'K', 'M', 'B', 'T']
function compact(value, credits = false) {
  let index = 0
  while (index < 4 && value >= (credits || !index ? 1000 : 999.5)) { value /= 1000; index++ }
  const digits = value < 10 ? 2 : value < 100 ? 1 : 0
  const number = credits ? Math.round(value * 10) / 10 : Number(value.toFixed(digits))
  return number + units[index]
}

function costText(value) {
  if (!Number.isFinite(value) || value < 0) return
  const digits = !value || value >= 0.01 ? 2 : value >= 0.0001 ? 4 : 6
  return '~$' + (Math.round(value * 10 ** digits) / 10 ** digits).toFixed(digits)
}

const durations = [[300, '5h'], [1440, 'daily'], [10080, 'weekly'], [43200, 'monthly'], [525600, 'annual']]
function limits(account) {
  const samples = account?.rate_limits
  const data = Array.isArray(samples) && samples.find(x => x?.limit_id === 'codex')
  function window(item, fallback) {
    if (!Number.isFinite(item?.used_percent)) return
    const label = durations.find(([minutes]) => Math.abs(item.window_minutes - minutes) <= minutes * 0.05)?.[1] ?? fallback
    const left = Math.max(0, Math.min(100, 100 - item.used_percent))
    return { label, value: label + ' ' + Math.round(left) + '% left' }
  }
  const primary = window(data?.primary_limit, 'usage')
  const secondary = window(data?.secondary_limit, 'secondary usage')
  const weekly = primary?.label === 'weekly'
  return {
    'weekly-limit': (weekly ? primary : secondary)?.value,
    'five-hour-limit': (weekly ? (secondary?.label !== 'weekly' && secondary) : primary)?.value
  }
}

function nativeValues({ thread, config, account, app }, home) {
  const { model = {}, usage = {}, approval } = thread
  const { context = {}, total = {}, cost = {} } = usage
  const input = total.total_input_tokens ?? 0
  const output = total.output_tokens ?? 0
  const used = input - (total.cache_read_input_tokens ?? 0) + output
  const percentage = context.used_percentage ?? 0
  const tier = plain(model.service_tier_display_name)
  const effort = !model.reasoning_level || model.reasoning_level === 'none' ? 'default' : plain(model.reasoning_level)
  const agent = plain(thread.agent?.state)
  return {
    model: model.display_name,
    'model-with-reasoning': model.display_name && [plain(model.display_name), effort, tier.toLowerCase()].filter(Boolean).join(' '),
    reasoning: effort,
    'fast-mode': tier || 'Standard',
    daybreak: ['daybreak_red', 'daybreak_blue'].includes(model.access_program) ? 'Daybreak on' : 'Daybreak off',
    'raw-output': app?.display_mode === 'raw' && 'raw output',
    'run-state': agent && agent[0].toUpperCase() + agent.slice(1),
    permissions: thread.permissions?.display_name ?? 'Permissions unknown',
    'approval-mode': approval?.policy === 'on-request'
      ? approval.reviewer === 'auto-review' ? 'Approve for me' : 'Ask for approval'
      : approval?.policy ?? 'Approval mode unknown',
    provider: model.provider && 'provider: ' + plain(model.provider),
    profile: config?.profile && 'profile: ' + plain(config.profile),
    'codex-version': app?.cli_version,
    'thread-id': thread.id,
    'thread-name': thread.name,
    'thread-title': thread.name || thread.id,
    'current-dir': directory(thread.workspace?.cwd, home),
    'context-remaining': 'Context ' + (100 - percentage) + '% left',
    'context-used': 'Context ' + percentage + '% used',
    'context-window-size': context.context_window_size && compact(context.context_window_size) + ' window',
    'used-tokens': used > 0 && compact(used) + ' used',
    'total-input-tokens': compact(input) + ' in',
    'total-output-tokens': compact(output) + ' out',
    'estimated-thread-cost': costText(cost.total_cost_usd),
    'thread-credits': Number.isFinite(cost.total_credits) && compact(cost.total_credits, true) + ' credits',
    'workspace-headline': account?.workspace?.headline,
    ...limits(account)
  }
}

function addressLine(id, current) {
  if (current?.waiting) return '◌ SW 发送第一条消息后上线'
  const session = id && current?.session?.nativeId === id ? current.session : null
  const code = typeof session?.shortcode === 'string' && SHORTCODE.test(session.shortcode) ? session.shortcode : ''
  const nickname = plain(session?.nickname).trim().slice(0, 256).toWellFormed()
  const label = ['SW', nickname, code].filter(Boolean).join(' ')
  if (current?.conflict) return '◌ ' + label + ' 连接中'
  if (!id || current?.disconnected || current?.retrying) return '○ ' + label + ' 已断开'
  if (!session) return '◌ SW 连接中'
  if (session.left) return '– ' + label + ' 已退出'
  if (session.joined === false) return '– SW 未加入'
  return session.joined === true && session.online === true ? '● ' + label : '○ ' + label + ' 已断开'
}

const text = (value, color) => ({ type: 'text', props: color ? { color } : {}, children: [value] })
function column(children) {
  return { type: 'col', props: { gap: 0 }, children }
}

// One active display per connection. Discard the previous cache on a switch,
// even when both threads share a directory. A late lookup only updates its own entry.
export function createCodexStatusline({ home = profileHome(), readWorkspace = readCodexWorkspace } = {}) {
  let cache
  function local(thread, items) {
    const requested = items.filter(item => workspaceItems.has(item))
    const cwd = thread.workspace?.cwd
    const key = JSON.stringify([thread.id, cwd, requested])
    if (cache?.key !== key) cache = { key, next: 0, values: {} }
    const entry = cache
    if (requested.length && Date.now() >= entry.next) {
      entry.next = Infinity
      setImmediate(async () => {
        if (cache !== entry) return
        try { entry.values = await readWorkspace(cwd, requested) }
        catch { /* Keep the last successful local values. */ }
        finally { entry.next = Date.now() + 5000 }
      })
    }
    return entry.values
  }

  return function render(state, current) {
    try {
      if (!state?.thread?.id) return column([text('○ SW 已断开')])
      const configured = state.config?.statusline_items ?? defaults
      const { supported, missing } = checkCodexStatusline({ status_line: configured })
      const items = Array.isArray(configured) ? configured.slice(0, 60).map(item => aliases.get(item) ?? item) : []
      const values = { ...nativeValues(state, home), ...local(state.thread, items) }
      const spans = []
      // Stay inside Codex's UI limits (256 nodes, 16 KiB text, 64 KiB JSON).
      let budget = 14000
      for (const item of items) {
        if (!colors.has(item)) continue
        const value = plain(values[item])
        if (!value) continue
        budget -= Buffer.byteLength(value) + 4
        if (budget < 0) break
        if (spans.length) spans.push(' · ')
        spans.push(text(value, colors.get(item)))
      }
      const rows = []
      if (spans.length) rows.push({ type: 'text', props: { maxLines: 1, preserveWhitespace: true }, children: spans })
      const line = supported ? addressLine(state.thread.id, current)
        : 'SW 请使用原生状态栏 ' + plain(missing.join(', ')).slice(0, 180).toWellFormed()
      rows.push({ type: 'text', props: { maxLines: 1 }, children: [line] })
      return column(rows)
    } catch { return column([text('○ SW 已断开')]) }
  }
}
