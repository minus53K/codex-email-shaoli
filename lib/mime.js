/**
 * 来信解析：mailparser 包一层，产出命令链路需要的干净字段。
 *
 * 纯函数部分（stripQuoted / firstKeyLine）可离线单测；parseMail 只做 IO → 结构映射。
 * QQ/163/Outlook 的引用块样式差异都收敛在 stripQuoted 的模式表里。
 */
import { simpleParser } from 'mailparser'

/** 引用块/签名/来源行的截断模式（命中即丢弃该行及之后内容）。 */
const CUT_PATTERNS = [
  /^-{2,}\s*(原始邮件|Original Message|original message)\s*-{2,}/,
  /^_{3,}$/,
  /^在 .{4,80}(写道|wrote)\s*[:：]$/,
  /^On .{4,120}\bwrote:$/i,
  /^-{3,}\s*(Forwarded message|签名|Signature)\s*-{3,}/i,
  /^发件人\s*[:：].*\n\s*(收件人|日期|主题)\s*[:：]/,
]

/** 判断引用/签名噪声行的启发式。 */
function isNoiseLine(line) {
  const t = line.trim()
  if (/^>+/.test(t)) return true                    // '>' 引用的续行
  if (/^W\s*>/.test(t)) return true                 // QQ 客户端引用前缀「W >」
  if (/^于.{1,30}(写道|wrote)\s*[:：]$/i.test(t)) return true
  return false
}

/**
 * 剥掉引用历史与签名，返回去掉口令行后的"净指令文本"。
 * @param {string} text - 邮件纯文本正文。
 * @returns {string} 净化后的文本（保留内部空行结构，去首尾空白）。
 */
export function stripQuoted(text) {
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n')
  const kept = []
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    if (CUT_PATTERNS.some((re) => re.test(line.trim()))) break
    if (isNoiseLine(line)) {
      // 连续引用块整体视为回复尾部（中段引用少见，误伤概率低，宁可保守截断）。
      break
    }
    kept.push(line)
  }
  return kept.join('\n').trim()
}

/** 提取正文首行的任务口令 `#k:<口令>`；返回 { key, text }，key 为 null 表示未带。 */
export function extractKey(text) {
  const lines = String(text ?? '').split('\n')
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim()
    if (!trimmed) continue
    const match = /^#k\s*[:：]\s*(\S+)/i.exec(trimmed)
    if (!match) return { key: null, text: lines.join('\n').trim() }
    return { key: match[1], text: [...lines.slice(0, i), ...lines.slice(i + 1)].join('\n').trim() }
  }
  return { key: null, text: '' }
}

const addr = (list) => (Array.isArray(list) && list[0]?.address ? String(list[0].address).toLowerCase() : '')

/**
 * 富文本来信补救层（0.15.0 实测事故）：QQ 可视化编辑器的 HTML 信经 mailparser 转文本后
 * 可能残留未解码实体（`log&nbsp;0a4f322f`）——实体不是空白字符，split(/\s+/) 切不开，
 * 整串被当成命令名。此处只做稳妥可逆的净化：
 * - 真实隐形空白字符（NBSP/窄空格/全角空格）→ 普通空格；零宽族删除；
 * - 空白类与排版类实体 → 对应字符（&amp;/&lt; 不动，防止二次篡改正文语义）；
 * - 仅当检出 HTML 标签特征时剥离标签（<br> 与块级闭合 → 换行）。
 */
export function normalizeRichText(text) {
  let t = String(text ?? '')
  t = t.replace(/[\u00A0\u2007\u202F\u3000]/g, ' ').replace(/[\u200B-\u200D\uFEFF]/g, '')
  t = t.replace(/&(?:nbsp|ensp|emsp|thinsp|#0*(?:160|819[2-9]|820[0-2]|8201|8202|12288));?/gi, ' ')
  t = t.replace(/&ldquo;/gi, '“').replace(/&rdquo;/gi, '”').replace(/&lsquo;/gi, '‘').replace(/&rsquo;/gi, '’')
  t = t.replace(/&(?:mdash|#0*8212;?)/gi, '—').replace(/&(?:ndash|#0*8211;?)/gi, '–').replace(/&(?:hellip|#0*8230;?)/gi, '…')
  if (/<\/?(?:div|p|br|span|font|html|body|td|th|li|ul|ol|tr|table|blockquote|strong|em|u|a)\b[\s>]/i.test(t)) {
    t = t.replace(/<br\s*\/?>/gi, '\n').replace(/<\/(?:div|p|li|ul|ol|tr|table|blockquote|body)>/gi, '\n')
      .replace(/<!--[\s\S]*?-->/g, '').replace(/<[^>]*>/g, '')
  }
  return t.replace(/[ \t]+\n/g, '\n').replace(/[ \t]{2,}/g, ' ')
}

/**
 * 解析一封 RFC822 原文。
 * @param {Buffer} rawBuffer
 * @returns {Promise<object>} { from, to, subject, date, messageId, inReplyTo, references[], text, stripped, attachments[] }
 */
export async function parseMail(rawBuffer) {
  const parsed = await simpleParser(rawBuffer)
  const text = normalizeRichText(String(parsed.text ?? '')).trim()
  const stripped = stripQuoted(text)
  return {
    from: addr(parsed.from?.value),
    fromName: parsed.from?.value?.[0]?.name ?? '',
    // mailparser 的 to/cc 是显示串（不是结构化数组），P1/P2 不需要收件人判定。
    to: String(parsed.to ?? ''),
    subject: String(parsed.subject ?? '(无主题)'),
    date: parsed.date instanceof Date ? parsed.date.toISOString() : null,
    messageId: String(parsed.messageId ?? '').replace(/^<|>$/g, ''),
    inReplyTo: String(parsed.inReplyTo ?? '').replace(/^<|>$/g, ''),
    references: Array.isArray(parsed.references) ? parsed.references.map((r) => String(r).replace(/^<|>$/g, '')) : [],
    headers: Object.fromEntries(
      (parsed.headerLines ?? []).map((h) => {
        const line = String(h.line ?? '')
        const colon = line.indexOf(':')
        const key = (colon >= 0 ? line.slice(0, colon) : String(h.key ?? '')).toLowerCase()
        const value = colon >= 0 ? line.slice(colon + 1).trim() : ''
        return [key, value]
      }),
    ),
    text,
    stripped,
    attachments: (parsed.attachments ?? []).map((a) => ({
      filename: a.filename ?? '(未命名)',
      contentType: a.contentType ?? 'application/octet-stream',
      size: a.content?.length ?? 0,
      // P4：content 随信带出（mailparser 本就整体缓冲），超限/拦截由 attachments.js 判定。
      content: a.content instanceof Buffer ? a.content : (a.content ? Buffer.from(a.content) : null),
      inline: a.contentDisposition === 'inline',
    })),
  }
}
