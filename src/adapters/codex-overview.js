const overviewUri = 'ui://sesswire/codex-overview'

export const codexOverviewResource = {
  uri: overviewUri,
  name: 'Sesswire overview',
  mimeType: 'text/html;profile=mcp-app'
}

export const codexOverviewTool = {
  name: 'sesswire_overview',
  description: 'Show this thread’s cached Sesswire identity and connection state without connecting or receiving messages. An unobserved thread reports unknown.',
  inputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false },
  _meta: { ui: { resourceUri: overviewUri } }
}

const labels = {
  online: '在线', offline: '已断开', conflict: '其他窗口占用', waiting: '等待会话活动',
  left: '已退出', 'not-joined': '未加入', unknown: '状态未知'
}

const booleanOrNull = value => typeof value === 'boolean' ? value : null

export function overviewData({ session, conflict, disconnected, waiting }) {
  const joined = booleanOrNull(session?.joined)
  const left = booleanOrNull(session?.left)
  const online = conflict || disconnected ? false : booleanOrNull(session?.online)
  let connectionState = 'unknown'
  if (conflict) connectionState = 'conflict'
  else if (disconnected) connectionState = 'offline'
  else if (left) connectionState = 'left'
  else if (waiting) connectionState = 'waiting'
  else if (joined === false) connectionState = 'not-joined'
  else if (joined && online !== null) connectionState = online ? 'online' : 'offline'
  return {
    shortcode: typeof session?.shortcode === 'string' ? session.shortcode : null,
    nickname: typeof session?.nickname === 'string' ? session.nickname : null,
    joined,
    left,
    online,
    connectionState
  }
}

export function overviewText(data) {
  const identity = [data.nickname, data.shortcode].filter(Boolean).join(' ')
  return 'Sesswire ' + (identity || '当前会话') + ' · ' + labels[data.connectionState]
}

export const codexOverviewHtml = `<!doctype html>
<html lang="zh-CN">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Sesswire</title>
<style>
:root { color-scheme: light dark; font: 14px system-ui, sans-serif; }
body { margin: 0; padding: 14px; }
main { display: grid; gap: 8px; border: 1px solid #8885; border-radius: 10px; padding: 12px; }
.title { font-weight: 650; }
.muted { opacity: .72; }
.state { font-weight: 600; }
</style>
<main aria-live="polite">
  <div class="title">Sesswire</div>
  <div id="identity" class="muted">等待会话信息</div>
  <div id="state" class="state">连接状态未知</div>
</main>
<script>
const identity = document.getElementById('identity')
const state = document.getElementById('state')
const labels = ${JSON.stringify(labels)}
const initializeId = 1
function render(value) {
  const data = value && typeof value === 'object' ? value : {}
  const identityText = [data.nickname, data.shortcode].filter(item => typeof item === 'string' && item).join(' ')
  identity.textContent = identityText || '当前会话'
  state.textContent = labels[data.connectionState] || labels.unknown
}
function receive(event) {
  if (event.source !== window.parent) return
  const message = event && event.data
  if (!message || message.jsonrpc !== '2.0') return
  if (message.id === initializeId && !message.method) {
    if (message.error) return
    window.parent.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/initialized', params: {} }, '*')
    if (window.openai && Object.prototype.hasOwnProperty.call(window.openai, 'toolOutput')) render(window.openai.toolOutput)
    return
  }
  if (message.method === 'ui/notifications/tool-result') render(message.params && message.params.structuredContent)
}
window.addEventListener('message', receive)
window.parent.postMessage({
  jsonrpc: '2.0', id: initializeId, method: 'ui/initialize', params: {
    appInfo: { name: 'Sesswire', version: '0.1.0' }, appCapabilities: {}, protocolVersion: '2026-01-26'
  }
}, '*')
</script>`
