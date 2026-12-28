/**
 * 给 LLM 用的发信工具 shaoli_sendmail：agent 在会话里可以主动给**机主**发一封邮件。
 *
 * 安全定位（硬约束，不接受参数协商）：
 * - 收件人**永远**是 operator.allowFrom[0]，工具参数里根本没有收件人字段；
 * - 主题强制加前缀，正文截断到 maxChars，杜绝拿它当外泄通道或刷屏机器；
 * - 每会话限额（state.agentMail 计数）+ 全局每分钟限流（复用 outbox 预算）；
 * - 发出的信绑定 followupSessionId = 发信会话——机主回信即向该会话下达新指令（与 0.7.0 同构）。
 * 形状对齐 dsh-tools 的 ToolDefinition（parameters 为原始 JSON Schema；
 * defineTool 仅是官方校验糖，此处手写以免插件在 DSH 外测试时引入依赖）。
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { basename } from 'node:path'
import { reply } from './outbox.js'
import { guessMime } from './smtp.js'

const shortId = (id) => String(id).replace(/^session-/, '').slice(0, 8)
const OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    to: { type: 'string' },
    subject: { type: 'string' },
    messageId: { type: 'string' },
    attached: { type: 'integer' },
    notes: { type: 'array', items: { type: 'string' } },
    error: { type: 'string' },
  },
  required: ['ok'],
}

export function buildMailTool(deps) {
  return {
    name: 'shaoli_sendmail',
    description: '给机主的邮箱发送一封提醒邮件，可携带本机文件作为附件。用于：长时间任务的关键节点、需要人眼确认的结果、把报告/日志/导出的文件发给机主。收件人固定为机主本人，不可更改；有频率与长度限制。机主直接回复这封邮件会作为新指令送回当前会话。',
    parameters: {
      type: 'object',
      properties: {
        subject: { type: 'string', description: '邮件主题，建议 30 字以内，系统会自动加 [agent] 前缀。' },
        text: { type: 'string', description: '正文纯文本。按手机屏幕阅读优化：先结论后细节，建议 1000 字以内，超长会被截断。' },
        attachments: {
          type: 'array',
          items: { type: 'string' },
          description: '要作为附件发送的文件绝对路径数组（可选）。单文件大小与数量受配置限制，读不到/超限的文件会跳过并在结果 notes 里说明。',
        },
      },
      required: ['subject', 'text'],
    },
    output: {
      schema: OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      const cfg = deps.loadConfig()
      const at = cfg.agentTool ?? {}
      if (!cfg.enabled || at.enabled === false) return { ok: false, error: 'agent 发信未启用（config.agentTool.enabled）' }
      const to = cfg.operator.allowFrom?.[0]
      if (!to) return { ok: false, error: '机主邮箱未配置（operator.allowFrom 为空）' }
      if (exec?.signal?.aborted) return { ok: false, error: '调用已取消' }
      const subject = String(args?.subject ?? '').replace(/\s+/g, ' ').trim().slice(0, 120) || '（无主题）'
      let text = String(args?.text ?? '').replace(/\r\n?/g, '\n').trim()
      if (!text) return { ok: false, error: '正文为空' }
      const maxChars = Number(at.maxChars ?? 8000)
      let truncatedNote = ''
      if (text.length > maxChars) { text = text.slice(0, maxChars); truncatedNote = '\n（正文超长已截断）' }

      // 每会话限额：防循环刷屏（全局每分钟上限由 outbox 节流兜底）
      const session = exec?.agent?.session
      const sid = session ? String(session.id) : ''
      const state = deps.getState()
      const per = state.agentMail ?? { sessionCount: {} }
      const cap = Number(at.maxPerSession ?? 30)
      if (sid && (per.sessionCount[sid] ?? 0) >= cap) {
        return { ok: false, error: `本会话发信已达上限 ${cap} 封` }
      }

      // 附件收集：读不到/超限逐个跳过并留说明，绝不让一个坏路径炸掉整封信
      const notes = []
      const attachments = []
      const maxBytes = Number(cfg.attachments?.maxBytes ?? 20 * 1024 * 1024)
      const maxFiles = Number(cfg.attachments?.maxFiles ?? 5)
      for (const rawPath of Array.isArray(args?.attachments) ? args.attachments : []) {
        const p = String(rawPath ?? '').trim()
        if (!p) continue
        try {
          if (!existsSync(p)) throw new Error('文件不存在')
          const st = statSync(p)
          if (!st.isFile()) throw new Error('不是文件')
          if (st.size === 0) throw new Error('空文件')
          if (st.size > maxBytes) throw new Error(`超过单文件上限 ${Math.round(maxBytes / 1024 / 1024)}MB`)
          if (attachments.length >= maxFiles) { notes.push(`${basename(p)}：超出数量上限 ${maxFiles}`); continue }
          attachments.push({ filename: basename(p), content: readFileSync(p), contentType: guessMime(p) })
        } catch (error) {
          notes.push(`${p.split(/[\\/]/).pop() || p}：${error?.message ?? error}`)
        }
      }

      const fromLine = sid
        ? `——\n来自会话 ${shortId(sid)}${session?.header?.cwd ? `（${String(session.header.cwd).split(/[\\/]/).filter(Boolean).pop()}）` : ''}\n↩️ 回复本邮件＝给该会话发新指令（首行带 #k:口令）`
        : '——\n来自 Codex agent（无会话上下文）'
      const send = deps.reply ?? reply
      const result = await send({
        config: cfg, state, logger: deps.logger, to,
        subject: `${at.subjectPrefix || '[agent]'} ${subject}`,
        text: `${text}${truncatedNote}\n\n${fromLine}`,
        // 机主的回信将路由回发信会话（0.7.0 的回复即指令链路）
        thread: { context: sid ? { followupSessionId: sid } : undefined },
        attachments,
      })
      if (result.ok) {
        per.sessionCount[sid || '_'] = (per.sessionCount[sid || '_'] ?? 0) + 1
        per.total = (per.total ?? 0) + 1
        per.lastAt = new Date().toISOString()
        state.agentMail = per
        deps.saveState(state)
        return { ok: true, to, subject: `${at.subjectPrefix || '[agent]'} ${subject}`, messageId: result.messageId, attached: attachments.length, notes }
      }
      return { ok: false, error: result.error ?? result.skipped ?? '发送失败' }
    },
    // 发信彼此独立，可并行
    isConcurrencySafe: () => true,
  }
}
