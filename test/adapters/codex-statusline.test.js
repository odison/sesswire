import assert from 'node:assert/strict'
import { join } from 'node:path'
import { userInfo } from 'node:os'
import test from 'node:test'
import { checkCodexStatusline, createCodexStatusline } from '../../src/adapters/codex/statusline.js'

const id = '11111111-1111-4111-8111-111111111111'
const session = { nativeId: id, nickname: '始皇', shortcode: '@UATWK', online: true, joined: true }
const state = {
  app: { cli_version: '0.177.4', display_mode: 'standard' },
  thread: { id, name: '本地测试', model: { display_name: 'gpt-5.4', provider: 'lab' },
    agent: { state: 'ready' }, workspace: { cwd: join('D:/demo', 'repo') }, usage: { context: {} },
    permissions: { display_name: 'Read Only' }, approval: { policy: 'never' } }
}
const content = node => typeof node === 'string' ? node : node.children.map(content).join('')
const lines = tree => tree.children.map(content)
const tick = () => new Promise(resolve => setImmediate(resolve))
function example(items, override = {}) {
  return { ...state, config: { statusline_items: items.split(' '), profile: 'localdemo' }, ...override }
}

test('installer can check the original TUI settings without replacing foreign providers or unsupported items', () => {
  const settings = { status_line: ['model-name', 'project', 'project-root', 'session-id', 'model-provider', 'approval', 'context-usage', 'status'] }
  assert.deepEqual(checkCodexStatusline(settings), { supported: true, missing: [], reason: null })
  assert.ok(checkCodexStatusline().supported)
  assert.ok(checkCodexStatusline({ status_line: [], status_line_provider: 'default' }).supported)
  assert.ok(checkCodexStatusline({ status_line_provider: { server: 'sesswire', tool: 'sesswire_statusline' } }).supported)
  for (const provider of ['custom', {}, { server: 'other', tool: 'sesswire_statusline' }, { server: 'sesswire', tool: 'other' }]) {
    assert.deepEqual(checkCodexStatusline({ status_line_provider: provider }), { supported: false, missing: [], reason: 'existing-provider' })
  }
  assert.equal(checkCodexStatusline({ status_line: 'model' }).supported, false)
  const status_line = ['model', 'task-progress', 'pull-request-number', 'future', 'future', 'constructor']
  assert.deepEqual(checkCodexStatusline({ status_line }), { supported: false, missing: status_line.slice(1, 4).concat('constructor'), reason: 'unsupported-items' })
})

test('the original text comes first, with the same default order and home-relative directory', () => {
  const render = createCodexStatusline({ home: 'D:/demo' })
  const tree = render(state, { session })
  assert.equal(tree.type, 'col')
  assert.equal(tree.props.gap, 0)
  assert.deepEqual(lines(tree), ['gpt-5.4 default · ' + join('~', 'repo') + ' · 本地测试', '● SW 始皇 @UATWK'])
  assert.deepEqual(lines(render({ ...state, config: { statusline_items: [] } }, { session })), ['● SW 始皇 @UATWK'])
  const anonymous = example('thread-name thread-title thread-id', { thread: { ...state.thread, name: null } })
  assert.equal(lines(render(anonymous))[0], id + ' · ' + id)
})

test('Windows uses the system profile directory even if an isolated host overrides USERPROFILE', { skip: process.platform !== 'win32' }, t => {
  const home = userInfo().homedir
  const original = process.env.USERPROFILE
  t.after(() => { process.env.USERPROFILE = original })
  process.env.USERPROFILE = join(home, 'temporary-profile')
  const input = example('current-dir', { thread: { id, workspace: { cwd: join(home, 'repo') } } })
  assert.equal(lines(createCodexStatusline()(input))[0], join('~', 'repo'))
})

test('Codex model, permission, profile and runtime fields use native labels in requested order', () => {
  const render = createCodexStatusline()
  const input = example('model model-with-reasoning reasoning fast-mode daybreak raw-output run-state permissions approval-mode provider profile codex-version')
  input.thread = { ...state.thread, model: { ...state.thread.model, reasoning_level: 'high' } }
  assert.equal(lines(render(input))[0], 'gpt-5.4 · gpt-5.4 high · high · Standard · Daybreak off · Ready · Read Only · never · provider: lab · profile: localdemo · 0.177.4')
  input.thread.model.service_tier_display_name = 'Fast'
  input.thread.model.access_program = 'daybreak_blue'
  input.thread.approval = { policy: 'on-request', reviewer: 'auto-review' }
  input.app = { ...state.app, display_mode: 'raw' }
  assert.match(lines(render(input))[0], /high fast · high · Fast · Daybreak on · raw output · Ready · Read Only · Approve for me/)
})

test('context, noncached input and totals match the native footer before and after the first turn', () => {
  const input = example('context-remaining context-used five-hour-limit weekly-limit context-window-size used-tokens total-input-tokens total-output-tokens thread-credits estimated-thread-cost workspace-headline')
  const render = createCodexStatusline()
  assert.equal(lines(render(input))[0], 'Context 100% left · Context 0% used · 0 in · 0 out')
  input.thread = { ...state.thread, usage: { context: { context_window_size: 258400, used_percentage: 1 },
    total: { total_input_tokens: 12345, output_tokens: 2000, cache_read_input_tokens: 1200 } } }
  assert.equal(lines(render(input))[0], 'Context 99% left · Context 1% used · 258K window · 13.1K used · 12.3K in · 2K out')
  input.thread.usage.cost = { total_credits: 25.36, total_cost_usd: 0.000008 }
  input.account = { rate_limits: [{ limit_id: 'codex', primary_limit: { window_minutes: 10080, used_percent: 36 },
    secondary_limit: { window_minutes: 300, used_percent: 125 } }], workspace: { headline: 'Hello' } }
  assert.match(lines(render(input))[0], /5h 0% left · weekly 64% left .*25.4 credits · ~\$0.000008 · Hello$/)
})

test('SW uses per-thread addresses, strips terminal escapes and never copies unrelated fields', () => {
  const render = createCodexStatusline()
  const last = current => lines(render(state, current)).at(-1)
  assert.equal(last({ session: { ...session, nickname: '\x1b[31m始\n皇\x1b[0m\x1b]0;SECRET\x07\u202e' }, token: 'SECRET' }), '● SW 始皇 @UATWK')
  assert.equal(last({ session: { ...session, nickname: null } }), '● SW @UATWK')
  assert.equal(last({ session, retrying: true, conflict: true }), '◌ SW 始皇 @UATWK 连接中')
  assert.equal(last({ session, retrying: true }), '○ SW 始皇 @UATWK 已断开')
  assert.equal(last({ session: { ...session, online: false } }), '○ SW 始皇 @UATWK 已断开')
  assert.equal(last({ session: { ...session, joined: false, left: true } }), '– SW 始皇 @UATWK 已退出')
  assert.equal(last({ session: { ...session, joined: false } }), '– SW 未加入')
  assert.equal(last({ waiting: true }), '◌ SW 发送第一条消息后上线')
  assert.equal(last({ session: { ...session, nativeId: 'other' } }), '◌ SW 连接中')
  assert.equal(last({ disconnected: true }), '○ SW 已断开')
  assert.ok(Buffer.byteLength(last({ session: { ...session, nickname: '汉'.repeat(5000) } })) < 1024)
  assert.equal(last({ session: { ...session, nickname: null, online: null } }), '○ SW @UATWK 已断开')
})

test('workspace lookup is deferred, coalesced and scoped to this thread and directory', async () => {
  const jobs = []
  const render = createCodexStatusline({ readWorkspace(cwd, items) {
    const job = Promise.withResolvers()
    jobs.push({ cwd, items, ...job })
    return job.promise
  } })
  const a = example('model git-branch project-name')
  const b = { ...a, thread: { ...a.thread, id: 'other' } }
  assert.equal(lines(render(a))[0], 'gpt-5.4')
  assert.equal(jobs.length, 0)
  render(a)
  await tick()
  assert.equal(jobs.length, 1)
  assert.deepEqual(jobs[0].items, ['git-branch', 'project-name'])
  render(b)
  await tick()
  jobs[1].resolve({ 'git-branch': 'new', 'project-name': 'folder' })
  jobs[0].resolve({ 'git-branch': 'old' })
  await tick()
  assert.equal(lines(render(b))[0], 'gpt-5.4 · new · folder')
  b.thread.workspace = { cwd: 'elsewhere' }
  assert.equal(lines(render(b))[0], 'gpt-5.4')
  await tick()
  jobs[2].reject(new Error('secret'))
  await tick()
  assert.equal(lines(render(b))[0], 'gpt-5.4')
})

test('unsupported or malformed snapshots stay bounded and do not render a false online identity', () => {
  const render = createCodexStatusline()
  const warning = lines(render(example('model task-progress unknown'), { session }))
  assert.equal(warning[0], 'gpt-5.4')
  assert.match(warning[1], /task-progress.*unknown/)
  assert.doesNotMatch(warning[1], /始皇|@UATWK/)
  for (const input of [null, {}, { config: { statusline_items: 1 } }, { ...state, thread: { id, name: '文'.repeat(50000) } },
    { ...state, config: { statusline_items: Array(5000).fill('thread-name') } }]) {
    const tree = render(input)
    assert.equal(tree.type, 'col')
    assert.ok(tree.children.length)
    assert.ok(Buffer.byteLength(JSON.stringify(tree)) <= 65536)
    assert.ok(Buffer.byteLength(content(tree)) <= 16384)
  }
})
