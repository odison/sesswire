// This module is also loaded by Claude's standalone hook runtime, without Node.
export const SHORTCODE = /^@[A-HJ-NP-Z2-9]{5}$/i

export function addressLine(id, current, plain) {
  if (current?.waiting) return '◌ SW 发送第一条消息后上线'
  const session = id && current?.session?.nativeId === id ? current.session : null
  const code = typeof session?.shortcode === 'string' && SHORTCODE.test(session.shortcode) ? session.shortcode : ''
  const nickname = plain(session?.nickname).trim().slice(0, 256).replace(/[\uD800-\uDFFF]/gu, '\uFFFD')
  const label = ['SW', nickname, code].filter(Boolean).join(' ')
  if (current?.conflict) return '◌ ' + label + ' 连接中'
  if (!id || current?.disconnected || current?.retrying) return '○ ' + label + ' 已断开'
  if (!session) return '◌ SW 连接中'
  if (session.left) return '– ' + label + ' 已退出'
  if (session.joined === false) return '– SW 未加入'
  return session.joined === true && session.online === true ? '● ' + label : '○ ' + label + ' 已断开'
}
