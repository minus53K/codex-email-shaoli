/**
 * 出站回信（节流 + 线程关联 + 防回环标识）。
 *
 * 每封出站邮件都带 X-Dsh-Shaoli 头（入站据此自认，永不互回）；
 * 回复原信时挂 In-Reply-To/References，让操作者的邮箱里是一条可续聊的线程。
 * ★ 线程主键是自家埋的 [sha-ref:xxxxxx] 令牌（主题尾+正文尾各一份）：
 *   QQ 会把送达邮件的 Message-ID 重写成 tencent_* 形式，回复引用的 In-Reply-To
 *   与我们记录的发送 id 对不上（实测事故）——头字段不可信，文本指纹才可靠。
 */
import { randomBytes } from 'node:crypto'
import { sendMail } from './smtp.js'

const THREAD_CAP = 120
export const REF_PATTERN = /\[sha-ref:([0-9a-f]{6})\]/i

/** 全局出站节流（设计稿 §5：一分钟内 N 封 + 同类最小间隔，计数在 state.outbox）。 */
export function throttled(state, now, limits) {
  const box = state.outbox
  if (!Number.isFinite(limits.maxPerMinute) || limits.maxPerMinute <= 0) return null
  if (!box.minuteSince || now - box.minuteSince > 60_000) {
    box.minuteSince = now
    box.minuteCount = 0
  }
  if (box.minuteCount >= limits.maxPerMinute) return '本分钟回信已达上限，稍后重试'
  return null
}

/**
 * 回一封信。to 为操作者地址；thread 为原来信的线程信息。
 * @returns {Promise<{ok: boolean, messageId?: string, error?: string, skipped?: string}>}
 */
export async function reply({ config, state, logger, to, subject, text, thread, taskId, attachments }) {
  const now = Date.now()
  const skip = throttled(state, now, config.limits)
  if (skip) {
    logger?.info?.(`[shaoli] 跳过回信（${skip}）：${subject}`)
    return { ok: false, skipped: skip }
  }
  const headers = { 'X-Dsh-Shaoli': '1' }
  const references = [...(thread?.references ?? [])]
  if (thread?.messageId) {
    headers['In-Reply-To'] = `<${thread.messageId}>`
    references.push(thread.messageId)
  }
  if (references.length) headers.References = references.map((r) => `<${r}>`).join(' ')

  // 线程令牌：主题尾与正文尾各埋一份，回复/引用都会带上，与 QQ 的 id 重写免疫。
  const ref = randomBytes(3).toString('hex')
  const finalSubject = `${subject} [sha-ref:${ref}]`
  const finalText = `${text}\n\n[sha-ref:${ref}]`

  const from = config.smtp.from || config.smtp.user
  try {
    const result = await sendMail({
      host: config.smtp.host,
      port: config.smtp.port,
      secure: config.smtp.secure,
      rejectUnauthorized: config.smtp.rejectUnauthorized !== false,
      allowInsecure: config.smtp.allowInsecure === true,
      user: config.smtp.user,
      pass: config.smtp.pass,
      from,
      fromName: config.smtp.fromName,
      to: [to],
      subject: finalSubject,
      text: finalText,
      headers,
      attachments,
    })
    state.outbox.minuteCount += 1
    state.outbox.lastSentAt = new Date(now).toISOString()
    const entry = {
      from: to,
      subject,
      ref,
      taskId: taskId ?? null,
      ...(thread?.messageId ? { inboundMessageId: thread.messageId } : {}),
      ...(thread?.context ?? {}),
      at: new Date(now).toISOString(),
    }
    // 双键登记：令牌（可靠）+ 我方 messageId（标准客户端的 In-Reply-To 命中）。
    state.threads[ref] = entry
    state.threads[result.messageId] = entry
    const keys = Object.keys(state.threads)
    if (keys.length > THREAD_CAP) for (const old of keys.slice(0, keys.length - THREAD_CAP)) delete state.threads[old]
    logger?.info?.(`[shaoli] 已回信「${subject}」→ ${to}（ref ${ref}）`)
    return { ok: true, messageId: result.messageId, ref }
  } catch (error) {
    logger?.warn?.(`[shaoli] 回信失败「${subject}」：${error?.message ?? error}`)
    return { ok: false, error: String(error?.message ?? error) }
  }
}

/** 按行边界切块（不切断句子/代码行），单块上限 cap（预留头部余量）。 */
export function chunkLines(text, cap) {
  const paras = String(text ?? '').split('\n')
  const parts = []
  let cur = ''
  for (const line of paras) {
    // 单行本身就超限时按 cap 硬切（极长行：base64、压缩 JSON 等）
    const chunks = line.length > cap ? line.match(new RegExp(`[\\s\\S]{1,${cap}}`, 'g')) ?? [line] : [line]
    for (const piece of chunks) {
      if (cur && (cur + '\n' + piece).length > cap) { parts.push(cur); cur = piece }
      else cur = cur ? `${cur}\n${piece}` : piece
    }
  }
  if (cur) parts.push(cur)
  return parts
}

/**
 * 长内容分封发送：首封挂原线程，后续封逐封接龙（In-Reply-To = 前一封），
 * 主题带（i/n）；每封都携带同一份线程上下文——"回复即指令"在任何一封上成立。
 * 三道防线：partsCap 总封数上限、每分钟预算预检（不够就少发几封并在末封标注）、
 * 单封发送失败立即停（已发的算数，如实返回 truncated）。
 */
export async function sendSplit({ config, state, logger, to, subject, text, thread, maxChars, partsCap, overflowNote, reply: replyImpl }) {
  const send = replyImpl ?? reply
  const cap = Math.max(Number(maxChars) || Number(config.limits?.bodyMaxChars) || 4000, 600)
  const limit = Math.max(Number(partsCap ?? config.limits?.maxParts ?? 8), 1)
  const parts = chunkLines(text, cap - 150)
  if (parts.length <= 1) return send({ config, state, logger, to, subject, text, thread })

  const max = Number(config.limits?.maxPerMinute ?? 6)
  let budget = max
  if (state.outbox?.minuteSince && Date.now() - state.outbox.minuteSince <= 60_000) {
    budget = max - (state.outbox.minuteCount ?? 0)
  }
  const willSend = Math.min(parts.length, limit, Math.max(Math.floor(budget), 0))
  if (willSend === 0) return { ok: false, skipped: '本分钟回信预算已用尽', partsTotal: parts.length }

  const refsBase = [...(thread?.references ?? []), ...(thread?.messageId ? [thread.messageId] : [])]
  const results = []
  let stopped = false
  for (let i = 0; i < willSend; i += 1) {
    const lastSent = i === willSend - 1
    const note = lastSent && (stopped || willSend < parts.length) ? `\n\n${overflowNote ?? '（剩余部分未发完）'}` : ''
    // reply() 会把 thread.messageId 追加进 References——这里给"除前一封外"的全部祖先，正好补全成链。
    const sentIds = results.map((r) => r.messageId)
    const partThread = {
      messageId: i === 0 ? (thread?.messageId ?? '') : sentIds[sentIds.length - 1],
      references: [...refsBase, ...sentIds.slice(0, -1)],
      context: thread?.context,
    }
    const r = await send({
      config, state, logger, to,
      subject: `${subject}（${i + 1}/${parts.length}）`,
      text: (i === 0 ? '' : `接上（${i + 1}/${parts.length}）\n\n`) + parts[i] + note,
      thread: partThread,
    })
    if (!r.ok) { stopped = true; if (results.length === 0) return { ok: false, error: r.error ?? r.skipped, partsTotal: parts.length }; break }
    results.push(r)
    if (i < willSend - 1) await new Promise((resolve) => setTimeout(resolve, 1200))
  }
  const truncated = stopped || willSend < parts.length
  if (truncated) logger?.warn?.(`[shaoli] 长文分封截停：已发 ${results.length}/${parts.length} 封`)
  return { ok: true, messageId: results[0]?.messageId, partsSent: results.length, partsTotal: parts.length, truncated }
}

/**
 * 入站线程解析：① In-Reply-To/References 直查（标准客户端）；
 * ② 主题+原文里正则提取 [sha-ref:xxxxxx]（QQ 重写 Message-ID 时的可靠通道）。
 */
export function resolveThread(state, parsed) {
  const ids = [parsed?.inReplyTo, ...(parsed?.references ?? [])].filter(Boolean)
  for (const id of ids) {
    const hit = state.threads?.[id]
    if (hit) return hit
  }
  const hay = `${parsed?.subject ?? ''}\n${parsed?.text ?? ''}`
  const m = hay.match(REF_PATTERN)
  if (m) return state.threads?.[m[1].toLowerCase()] ?? null
  return null
}

/** 截断长文本为邮件正文（尾部给翻页提示位）。 */
export function clampBody(text, maxChars) {
  const body = String(text ?? '')
  if (body.length <= maxChars) return { body, truncated: false }
  return { body: `${body.slice(0, maxChars)}\n…（已截断）`, truncated: true }
}
