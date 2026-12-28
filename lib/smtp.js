/**
 * SMTP 客户端（移植自 dsh-email-notify lib/smtp.js，MIT © Vergil-long）。
 *
 * 零依赖最小协议子集：EHLO → (STARTTLS) → AUTH LOGIN/PLAIN → MAIL FROM →
 * RCPT TO → DATA → QUIT。D2 决策"混合路线"的发信半边：email-notify 已在
 * 真机验证数月，原样继承，仅两处适配：
 *   1) EHLO 回落名与默认显示名改为 shaoli；
 *   2) 出站统一由 outbox.js 追加 In-Reply-To/References/X-Dsh-Shaoli 头。
 */
import net from 'node:net'
import tls from 'node:tls'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { hostname } from 'node:os'

const CRLF = '\r\n'

/** 服务端返回码 != 预期时抛出的错误，带上原始应答便于排查。 */
export class SmtpError extends Error {
  constructor(message, code, response) {
    super(message)
    this.name = 'SmtpError'
    this.code = code
    this.response = response
  }
}

/** 把 SMTP 数字应答翻译成中文提示，方便直接看懂失败原因。 */
function explain(code, response) {
  const text = String(response || '').trim()
  if (code === 535 || code === 534 || code === 530) {
    return `认证失败（${code}）：账号或授权码不对。QQ 邮箱要用「设置 → 账户 → IMAP/SMTP 服务」里生成的授权码，不是登录密码。\n服务器应答：${text}`
  }
  if (code === 550 || code === 553 || code === 554) {
    return `发件人/收件人被拒绝（${code}）：检查 from 必须是登录的邮箱本身，收件人地址是否有效。\n服务器应答：${text}`
  }
  if (code === 421 || code === 450 || code === 451 || code === 452) {
    return `服务器暂时拒绝（${code}）：通常是发信过于频繁被限流，稍后再试。\n服务器应答：${text}`
  }
  return `SMTP 服务器返回 ${code}。\n服务器应答：${text}`
}

/** 从缓冲区里切出一条完整应答；不完整返回 null。 */
function takeReply(buffer) {
  let cursor = 0
  let code = null
  const lines = []
  for (;;) {
    const end = buffer.indexOf(CRLF, cursor)
    if (end < 0) return null
    const line = buffer.slice(cursor, end)
    cursor = end + 2
    const match = /^(\d{3})([ -])/.exec(line)
    if (!match) {
      if (code === null) continue
      lines.push(line)
      continue
    }
    if (code === null) code = Number(match[1])
    lines.push(line)
    if (match[2] === ' ') return { code, lines, rest: buffer.slice(cursor) }
  }
}

class SmtpConnection {
  constructor(socket, { timeoutMs, onTrace }) {
    this.socket = socket
    this.timeoutMs = timeoutMs
    this.onTrace = typeof onTrace === 'function' ? onTrace : null
    this.buffer = ''
    this.waiter = null
    this.failure = null
    this.closed = false
    this.onData = (chunk) => { this.buffer += chunk.toString('latin1'); this.pump() }
    this.onError = (error) => this.fail(error)
    this.onClose = () => this.fail(new Error('SMTP 连接被服务器关闭'))
    socket.setTimeout(timeoutMs, () => this.fail(new Error(`SMTP 操作超时（${timeoutMs}ms）`)))
    socket.on('data', this.onData)
    socket.on('error', this.onError)
    socket.on('close', this.onClose)
  }

  detach() {
    const socket = this.socket
    socket.off('data', this.onData)
    socket.off('error', this.onError)
    socket.off('close', this.onClose)
    try { socket.setTimeout(0) } catch { /* 已销毁 */ }
  }

  fail(error) {
    if (this.failure || this.closed) return
    this.failure = error
    const waiter = this.waiter
    this.waiter = null
    if (waiter) waiter.reject(error)
  }

  pump() {
    if (!this.waiter) return
    const taken = takeReply(this.buffer)
    if (!taken) return
    this.buffer = taken.rest
    const waiter = this.waiter
    this.waiter = null
    if (this.onTrace) this.onTrace(`S: ${taken.lines.join(' / ')}`)
    waiter.resolve({ code: taken.code, lines: taken.lines, text: taken.lines.join('\n') })
  }

  read() {
    if (this.failure) return Promise.reject(this.failure)
    return new Promise((resolve, reject) => {
      this.waiter = { resolve, reject }
      this.pump()
    })
  }

  writeRaw(text) {
    return new Promise((resolve, reject) => {
      if (this.failure) return reject(this.failure)
      this.socket.write(text, (error) => (error ? reject(error) : resolve()))
    })
  }

  async command(line, expected, redact = false) {
    if (this.onTrace) this.onTrace(`C: ${redact ? '<已隐藏>' : line}`)
    await this.writeRaw(line + CRLF)
    const reply = await this.read()
    if (expected && !expected.includes(reply.code)) {
      throw new SmtpError(explain(reply.code, reply.text), reply.code, reply.text)
    }
    return reply
  }

  close() {
    if (this.closed) return
    this.closed = true
    this.detach()
    try { this.socket.destroy() } catch { /* 已关闭 */ }
  }
}

async function connect({ host, port, secure, rejectUnauthorized, timeoutMs }) {
  const socket = secure
    ? tls.connect({ host, port, servername: host, rejectUnauthorized })
    : net.connect({ host, port })
  socket.setNoDelay(true)
  const event = secure ? 'secureConnect' : 'connect'
  const timer = setTimeout(() => socket.destroy(new Error(`连接 ${host}:${port} 超时（${timeoutMs}ms）`)), timeoutMs)
  try {
    await once(socket, event)
  } catch (error) {
    clearTimeout(timer)
    socket.destroy()
    throw new Error(`无法连接 ${host}:${port}：${error.message}`)
  }
  clearTimeout(timer)
  return socket
}

function parseCapabilities(lines) {
  const caps = new Map()
  for (const line of lines ?? []) {
    const body = line.slice(4).trim()
    if (!body) continue
    const space = body.indexOf(' ')
    const key = (space < 0 ? body : body.slice(0, space)).toUpperCase()
    const value = space < 0 ? '' : body.slice(space + 1).trim()
    caps.set(key, caps.has(key) ? `${caps.get(key)} ${value}` : value)
  }
  return caps
}

/** 非 ASCII 头字段按 RFC 2047 编码，防止中文主题变问号。 */
export function encodeHeaderValue(value) {
  const text = String(value ?? '')
  // eslint-disable-next-line no-control-regex
  if (/^[\x20-\x7E]*$/.test(text)) return text
  return `=?UTF-8?B?${Buffer.from(text, 'utf8').toString('base64')}?=`
}

function formatAddress(name, address) {
  const clean = String(address ?? '').trim()
  const label = String(name ?? '').trim()
  return label ? `${encodeHeaderValue(label)} <${clean}>` : `<${clean}>`
}

function wrapBase64(base64) {
  const out = []
  for (let i = 0; i < base64.length; i += 76) out.push(base64.slice(i, i + 76))
  return out
}

/** 附件名的 ASCII 兜底（参数值只准 ASCII，原名走 RFC 5987 filename*）。 */
function asciiName(name) {
  return String(name ?? 'file').replace(/[^\x20-\x7E]/g, '_').replace(/"/g, "'").slice(0, 120) || 'file'
}
function rfc5987(name) {
  return encodeURIComponent(String(name ?? 'file')).replace(/%20/g, '+')
}

const MIME_BY_EXT = {
  '.txt': 'text/plain; charset=UTF-8', '.md': 'text/markdown; charset=UTF-8', '.csv': 'text/csv; charset=UTF-8',
  '.json': 'application/json', '.log': 'text/plain; charset=UTF-8', '.xml': 'application/xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.svg': 'image/svg+xml', '.pdf': 'application/pdf', '.zip': 'application/zip', '.html': 'text/html; charset=UTF-8',
}
export function guessMime(filename) {
  const dot = String(filename ?? '').lastIndexOf('.')
  return MIME_BY_EXT[String(filename).slice(dot).toLowerCase()] ?? 'application/octet-stream'
}

/**
 * 组 MIME 报文。attachments 传入 [{filename, content(Buffer), contentType?}]
 * 时以 multipart/mixed 封装（文本部分 + 各附件 base64 部分）；否则保持纯文本单段。
 */
function buildMessage({ from, fromName, to, subject, text, messageId, date, headers, attachments }) {
  const lines = [
    `From: ${formatAddress(fromName, from)}`,
    `To: ${to.join(', ')}`,
    `Subject: ${encodeHeaderValue(subject)}`,
    `Date: ${date.toUTCString()}`,
    `Message-ID: <${messageId}>`,
    'MIME-Version: 1.0',
    'Auto-Submitted: auto-generated',
  ]
  for (const [key, value] of Object.entries(headers ?? {})) {
    if (value === undefined || value === null) continue
    lines.push(`${key}: ${encodeHeaderValue(value)}`)
  }
  const bodyB64 = Buffer.from(text, 'utf8').toString('base64')
  if (!attachments?.length) {
    lines.push('Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', ...wrapBase64(bodyB64))
    return lines.join(CRLF)
  }
  const boundary = `----=_Shaoli_${randomUUID().replaceAll('-', '')}`
  lines.push(`Content-Type: multipart/mixed; boundary="${boundary}"`, '',
    `--${boundary}`, 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', ...wrapBase64(bodyB64))
  for (const a of attachments) {
    const name = a.filename ?? 'file'
    lines.push(`--${boundary}`, `Content-Type: ${a.contentType ?? guessMime(name)}`, 'Content-Transfer-Encoding: base64',
      `Content-Disposition: attachment; filename="${asciiName(name)}"; filename*=UTF-8''${rfc5987(name)}`, '',
      ...wrapBase64(Buffer.from(a.content).toString('base64')))
  }
  lines.push(`--${boundary}--`)
  return lines.join(CRLF)
}

/**
 * 发一封邮件（协议同上；options.headers 传线程与标识头）。
 * @returns {Promise<{messageId: string, accepted: string[], response: string}>}
 */
export async function sendMail(options) {
  const {
    host, port = 465, secure = port === 465, rejectUnauthorized = true, allowInsecure = false,
    user, pass, from, fromName, to, subject, text,
    timeoutMs = 20_000, headers, onTrace, attachments,
  } = options ?? {}

  const recipients = (Array.isArray(to) ? to : [to]).map((v) => String(v ?? '').trim()).filter(Boolean)
  if (!host) throw new Error('缺少 SMTP 主机（smtp.host）')
  if (!from) throw new Error('缺少发件人地址（smtp.from）')
  if (recipients.length === 0) throw new Error('缺少收件人地址（to）')

  const clientName = hostname() || 'codex-email-shaoli'
  let connection = new SmtpConnection(
    await connect({ host, port, secure, rejectUnauthorized, timeoutMs }),
    { timeoutMs, onTrace },
  )

  try {
    const greeting = await connection.read()
    if (greeting.code !== 220) throw new SmtpError(explain(greeting.code, greeting.text), greeting.code, greeting.text)

    let ehlo = await connection.command(`EHLO ${clientName}`, [250])
    let caps = parseCapabilities(ehlo.lines)

    if (!secure && caps.has('STARTTLS')) {
      await connection.command('STARTTLS', [220])
      connection.detach()
      const upgraded = tls.connect({ socket: connection.socket, servername: host, rejectUnauthorized })
      upgraded.setNoDelay(true)
      const timer = setTimeout(() => upgraded.destroy(new Error('STARTTLS 握手超时')), timeoutMs)
      try {
        await once(upgraded, 'secureConnect')
      } finally {
        clearTimeout(timer)
      }
      connection = new SmtpConnection(upgraded, { timeoutMs, onTrace })
      ehlo = await connection.command(`EHLO ${clientName}`, [250])
      caps = parseCapabilities(ehlo.lines)
    } else if (!secure && !caps.has('STARTTLS') && !allowInsecure) {
      throw new Error(`服务器 ${host}:${port} 不支持 STARTTLS，拒绝在明文连接上发送账号信息（确实要发就设 smtp.allowInsecure=true）`)
    }

    if (user) {
      const advertised = String(caps.get('AUTH') ?? '')
      if (/LOGIN/i.test(advertised) || advertised === '') {
        await connection.command('AUTH LOGIN', [334])
        await connection.command(Buffer.from(user, 'utf8').toString('base64'), [334], true)
        await connection.command(Buffer.from(String(pass ?? ''), 'utf8').toString('base64'), [235], true)
      } else {
        const token = Buffer.from(`\u0000${user}\u0000${pass ?? ''}`, 'utf8').toString('base64')
        await connection.command(`AUTH PLAIN ${token}`, [235], true)
      }
    }

    await connection.command(`MAIL FROM:<${from}>`, [250])
    for (const recipient of recipients) await connection.command(`RCPT TO:<${recipient}>`, [250, 251])
    await connection.command('DATA', [354])

    const messageId = `${randomUUID()}@${host}`
    const message = buildMessage({ from, fromName, to: recipients, subject, text, messageId, date: new Date(), headers, attachments })
    await connection.writeRaw(`${message}${CRLF}.${CRLF}`)
    const accepted = await connection.read()
    if (accepted.code !== 250) throw new SmtpError(explain(accepted.code, accepted.text), accepted.code, accepted.text)

    try {
      await connection.command('QUIT', [221])
    } catch {
      // 投递已成功，QUIT 失败不影响结果。
    }
    return { messageId, accepted: recipients, response: accepted.text }
  } finally {
    connection.close()
  }
}
