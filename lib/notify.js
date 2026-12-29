/**
 * 通知出站（吸收自 dsh-email-notify，实战事件源照单继承）。
 *
 * 事实源：
 * - session/event 的 turn/start（开表计时）/ turn/end（reason.kind 分完成/出错/中止）
 *   / approval/asked（data.toolName/reason）/ session/title（喂标题表）；
 * - tools/pre-execute 观测 ask_user_question——只看不拦，永远原样 next()。
 * 总闸语义：awayMode 开 = 勾选的事件都发；关 = 一封都不发。
 * 模板与占位符体系见 lib/templates.js（默认即详细档，兼容旧插件迁移模板）。
 */
import { reply } from './outbox.js'
import { effortText } from './models.js'
import { listSessions } from './session-view.js'
import { DEFAULT_SUBJECT, DEFAULT_BODIES, renderTemplate, renderSubject, resolveTemplate, tidyText } from './templates.js'

const excerpt = (text, limit = 200) => {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim()
  return clean.length <= limit ? clean : `${clean.slice(0, limit)}…`
}
const fmtTime = (ms) => new Date(ms ?? Date.now()).toLocaleString('zh-CN', {
  hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Shanghai',
})
const humanDuration = (ms) => {
  if (!Number.isFinite(ms) || ms < 0) return '未知'
  const total = Math.round(ms / 1000)
  if (total < 60) return `${total} 秒`
  const min = Math.floor(total / 60)
  if (min < 60) { const rem = total % 60; return rem ? `${min} 分 ${rem} 秒` : `${min} 分` }
  const h = Math.floor(min / 60)
  return `${h} 时 ${min % 60} 分`
}
const fullPath = (cwd) => String(cwd ?? '') || '未知工作区'
const shortName = (cwd) => String(cwd ?? '').replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean).pop() || '未知'
const blocksToText = (content) => Array.isArray(content)
  ? content.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n').trim()
  : ''

export class Notifier {
  /**
   * @param {object} deps - { ctx, logger, getState, loadConfig, saveState, reply? }
   */
  constructor(deps) {
    this.deps = deps
    this.titles = new Map()
    this.openTurns = new Map()
    this.handled = new Map()
    this.lastByKind = new Map()
    /** 滚动摘录：事件本来就一条条经过这里，turn/end 时直接取——不赌 session.events 的形状。 */
    this.prompts = new Map()
    this.replies = new Map()
    this.snapshot = null // 会话标题快照（list 投影，60s）
  }

  start() {
    const { ctx, logger } = this.deps
    ctx.on('session/event', (session, event) => {
      try { this.onSessionEvent(session, event) } catch (error) {
        logger?.warn?.(`[shaoli] 通知事件处理失败 ${event?.type}：${error?.message}`)
      }
    })
    ctx.on('tools/pre-execute', (exec, next) => {
      try { if (exec?.name === 'ask_user_question') void this.onQuestion(exec).catch((e) => logger?.warn?.(`[shaoli] 提问通知：${e?.message}`)) } catch (error) {
        logger?.warn?.(`[shaoli] 提问通知失败：${error?.message}`)
      }
      // 铁律：观察不拦截，门禁决策原样交给下一环。
      return next()
    })
    logger?.info?.('[shaoli] 通知半侧已挂载（turn-end / 授权 / 提问，受 awayMode 总闸控制）')
  }

  claim(key) {
    const now = Date.now()
    for (const [k, at] of this.handled) if (now - at > 60 * 60_000) this.handled.delete(k)
    if (this.handled.has(key)) return false
    this.handled.set(key, now)
    return true
  }

  /**
   * 标题三级解析：事件流快路径（session/title 刚闪过）→ 内存表 →
   * sessionController.list() 的投影 title（侧栏权威名，60 秒缓存）。
   * 旧版只靠前两级 + session.events 倒扫，生产对象形状不符 → "未命名会话"。
   */
  /** 会话行快照（60 秒）：title + model 共用一次 listSessions。 */
  async snapshotRows() {
    if (!this.snapshot || Date.now() - this.snapshot.at > 60_000) {
      const items = await listSessions(this.deps.ctx, AbortSignal.timeout(10_000))
      const map = new Map()
      for (const s of items) map.set(String(s.sessionId), { title: s.title || '', model: s.model || '' })
      this.snapshot = { at: Date.now(), map }
    }
    return this.snapshot.map
  }

  async resolveTitle(session) {
    const known = this.titles.get(session.id)
    if (known) return known
    const events = Array.isArray(session.events) ? session.events : []
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const e = events[i]
      if (e?.type === 'session/title' && typeof e.data?.title === 'string' && e.data.title.trim()) {
        this.titles.set(session.id, e.data.title.trim())
        return e.data.title.trim()
      }
    }
    try {
      const t = (await this.snapshotRows()).get(String(session.id))?.title
      if (t) { this.titles.set(session.id, t); return t }
    } catch { /* 列表读不到退回无名，不拖垮通知 */ }
    return ''
  }

  /** 当前模型（投影快路径 + 快照兜底）：空串 = 未知（模板里整行消失）。 */
  async resolveModel(session) {
    const sel = session?.projections?.values?.modelSelection
    const pick = sel?.lastUsed || sel?.pending
    if (pick) return `${pick.provider}/${pick.model}`
    try {
      return (await this.snapshotRows()).get(String(session.id))?.model || ''
    } catch { return '' }
  }

  onSessionEvent(session, event) {
    if (!session || !event) return
    switch (event.type) {
      case 'session/title': {
        const t = event.data?.title
        if (typeof t === 'string' && t.trim()) this.titles.set(session.id, t.trim())
        break
      }
      case 'turn/start':
        this.openTurns.set(session.id, { turn: event.data?.turn, at: event.time })
        this.replies.delete(session.id) // 上一轮的回复不该串进这一轮
        break
      case 'user/message': {
        const text = blocksToText(event.data?.content ?? event.data?.message?.content)
        if (text && event.data?.source?.kind === 'user') this.prompts.set(session.id, text)
        break
      }
      case 'assistant/message': {
        const text = blocksToText(event.data?.message?.content ?? event.data?.content)
        if (text) this.replies.set(session.id, { turn: event.data?.turn, text })
        break
      }
      case 'turn/end':
        void this.onTurnEnd(session, event).catch((e) => this.deps.logger?.warn?.(`[shaoli] turn-end 通知：${e?.message}`))
        break
      case 'approval/asked':
        void this.onApproval(session, event).catch((e) => this.deps.logger?.warn?.(`[shaoli] 授权通知：${e?.message}`))
        break
      default:
        break
    }
  }

  isSubagent(session) {
    const h = session.header ?? {}
    return Boolean(h.parentSession) || Number(h.delegationDepth ?? 0) > 0
  }

  /**
   * 本轮提问 / 最后回复：优先取事件流滚动快照（turn/end 前必然经过 handler）；
   * 插件挂载晚于事件时回落到 session.events 倒扫（若该形状存在）。
   * 标签烘焙在值里——值为空时模板行被 tidyText 收掉，不留"本轮提问："残骸。
   */
  excerpts(session, turn, limit) {
    let prompt = this.prompts.get(session.id) ?? ''
    const hit = this.replies.get(session.id)
    let replyText = hit && (hit.turn === turn || hit.turn === undefined || turn === undefined) ? hit.text : ''
    const events = Array.isArray(session.events) ? session.events : []
    if (events.length) {
      const floor = Math.max(0, events.length - 6000)
      for (let i = events.length - 1; i >= floor; i -= 1) {
        const e = events[i]
        if (!replyText && e?.type === 'assistant/message' && (e.data?.turn === turn || turn === undefined)) {
          replyText = blocksToText(e.data?.message?.content ?? e.data?.content)
        }
        if (!prompt && e?.type === 'user/message') prompt = blocksToText(e.data?.content ?? e.data?.message?.content)
        if (replyText && prompt) break
      }
    }
    return {
      prompt: prompt ? `🗣 本轮提问：${excerpt(prompt, limit)}` : '',
      reply: replyText ? `🤖 最后回复：${excerpt(replyText, limit)}` : '',
    }
  }

  baseVars(cfg, session, title) {
    const cwd = session?.header?.cwd ?? ''
    return {
      会话: title || '未命名会话',
      短ID: String(session?.id ?? '').replace(/^session-/, '').slice(0, 8),
      会话ID: String(session?.id ?? ''),
      工作区: fullPath(cwd),
      项目名: shortName(cwd),
      离开模式: cfg.awayMode ? '开' : '关',
      模型行: '',
      地址: cfg.notify?.linkBase || 'http://127.0.0.1:17361',
    }
  }

  async onTurnEnd(session, event) {
    const cfg = this.deps.loadConfig()
    if (!cfg.notify?.events?.turnEnd) return
    if (this.isSubagent(session) && !cfg.notify?.includeSubagents) return
    const turn = event.data?.turn
    const reason = event.data?.reason ?? { kind: 'completed' }
    const kind = String(reason.kind ?? 'completed')
    if (!this.claim(`turn:${session.id}:${turn}`)) return
    const opened = this.openTurns.get(session.id)
    this.openTurns.delete(session.id)
    const durationMs = opened && opened.turn === turn ? event.time - opened.at : Number.NaN
    const outcome = kind === 'completed' ? '已完成' : kind === 'error' ? '出错' : kind === 'stopped' || kind === 'aborted' ? '已中止' : kind === 'blocked' ? '被拒绝' : kind
    const mark = kind === 'completed' ? '✅' : kind === 'error' ? '⚠️' : '⏹️'
    const { prompt, reply } = this.excerpts(session, turn, Number(cfg.limits?.excerptChars) || 700)
    this.prompts.delete(session.id)
    this.replies.delete(session.id)
    const title = await this.resolveTitle(session)
    const model = event.data?.model || await this.resolveModel(session)
    const effort = event.data?.effort
    this.dispatch(cfg, 'turnEnd', {
      ...this.baseVars(cfg, session, title),
      图标: mark, 状态: outcome, 摘要: outcome, 回合: turn ?? '',
      用时: humanDuration(durationMs), 时间: fmtTime(event.time),
      详情: reason.error?.message ? `🚨 错误：${excerpt(reason.error.message, 300)}` : '',
      提问: prompt, 最后回复: reply,
      模型行: model ? `🧠 模型：${model}${effort ? ' · ' + effortText(effort) : ''}` : '',
    }, { followupSessionId: String(session.id), followupTitle: title })
  }

  notifyDesktopTurn(config, session, turn) {
    const status = { completed: '已完成', failed: '出错', interrupted: '已中止' }[turn.status]
    return this.dispatch(config, 'turnEnd', {
      ...this.baseVars(config, session, session.title || '本机 Codex 会话'),
      图标: turn.status === 'completed' ? '✅' : '⚠️',
      状态: status, 摘要: status, 回合: turn.id,
      用时: humanDuration(turn.durationMs), 时间: fmtTime(turn.completedAt * 1000),
      详情: '桌面端发起的回合',
    }, { followupSessionId: session.id })
  }

  async onApproval(session, event) {
    const cfg = this.deps.loadConfig()
    if (!cfg.notify?.events?.approval) return
    if (this.isSubagent(session) && !cfg.notify?.includeSubagents) return
    // 批复中继已就本次授权发出带 yes/no 令牌的信（30s 窗口）→ 不再重复提醒
    if (this.deps.relay?.claimedFor?.(session.id)) return
    const requestId = event.data?.id
    if (requestId && !this.claim(`approval:${session.id}:${requestId}`)) return
    const tool = String(event.data?.toolName ?? '未知工具')
    const reason = String(event.data?.reason ?? '').trim()
    const detail = []
    if (reason) detail.push(`📝 原因：${excerpt(reason, 300)}`)
    detail.push('任务停在授权这步等你决定，回窗口点「允许」或「拒绝」才会继续。')
    const title = await this.resolveTitle(session)
    this.dispatch(cfg, 'approval', {
      ...this.baseVars(cfg, session, title),
      图标: '🔐', 状态: '需要你授权', 摘要: tool, 工具: tool,
      时间: fmtTime(event.time), 详情: detail.join('\n'), 回合: '', 用时: '',
    })
  }

  async onQuestion(exec) {
    const cfg = this.deps.loadConfig()
    if (!cfg.notify?.events?.question) return
    const session = exec.agent?.session
    if (!session) return
    if (this.isSubagent(session) && !cfg.notify?.includeSubagents) return
    if (!this.claim(`question:${session.id}:${exec.callId ?? 'unknown'}`)) return
    const raw = Array.isArray(exec.arguments?.questions) ? exec.arguments.questions : []
    const questions = raw.map((q) => ({
      header: typeof q?.header === 'string' ? q.header.trim() : '',
      text: typeof q?.question === 'string' ? q.question.trim() : '',
      options: Array.isArray(q?.options) ? q.options.map((o) => (typeof o === 'string' ? o : String(o?.label ?? ''))).filter(Boolean) : [],
    })).filter((q) => q.text)
    const detail = []
    for (const [i, q] of questions.entries()) {
      detail.push(`${questions.length > 1 ? `【${i + 1}】` : '❓ '}${q.header ? `${q.header}：` : ''}${q.text}`)
      for (const o of q.options) detail.push(`   🔘 ${o}`)
    }
    detail.push('', '任务停在等你回答这步，回窗口作答才会继续。')
    const first = questions[0]
    const title = await this.resolveTitle(session)
    this.dispatch(cfg, 'question', {
      ...this.baseVars(cfg, session, title),
      图标: '❓', 状态: '等你回答', 摘要: excerpt(first ? first.header || first.text : '', 40) || '需要你回答',
      时间: fmtTime(Date.now()), 详情: detail.join('\n'), 回合: '', 用时: '',
    })
  }

  /** 统一闸：enabled + notify.enabled + awayMode + 单事件开关 + 同类最小间隔。 */
  dispatch(cfg, kind, vars, context) {
    if (!cfg.enabled || cfg.notify?.enabled === false) return
    if (cfg.awayMode !== true) return // 离开模式是总闸
    const gapMs = Number(cfg.limits?.minIntervalSeconds ?? 20) * 1000
    const last = this.lastByKind.get(kind) ?? 0
    if (gapMs > 0 && Date.now() - last < gapMs) return
    const to = cfg.operator.allowFrom?.[0]
    if (!to) return

    const subjectTpl = resolveTemplate(cfg.notify?.subjectTemplate, DEFAULT_SUBJECT)
    const bodyTpl = resolveTemplate(cfg.notify?.bodyTemplate, DEFAULT_BODIES[kind] ?? DEFAULT_BODIES.turnEnd)
    const subject = renderSubject(subjectTpl, vars) || '少鵹通知'
    const body = tidyText(renderTemplate(bodyTpl, vars))

    this.lastByKind.set(kind, Date.now())
    const send = this.deps.reply ?? reply
    return send({
      config: cfg, state: this.deps.getState(), logger: this.deps.logger,
      to, subject, text: body, thread: context ? { context } : {},
    }).then((r) => {
      const state = this.deps.getState()
      state.notify = { ...(state.notify ?? {}), [kind]: { at: new Date().toISOString(), ok: r.ok, subject }, count: (state.notify?.count ?? 0) + (r.ok ? 1 : 0) }
      this.deps.saveState(state)
      return r.ok
    }).catch(() => false)
  }
}
