/**
 * P6 邮件批复授权（approval relay）。
 *
 * 原理：dsh-user-approval 把审批做成 `approval/request` 答案者 waterfall——
 * 返回 outcome 即认领请求，调用 next() 委托链上的下一位（界面答案者）；
 * 服务契约保证"请求已决后，仍挂着的迟到答案被丢弃"（源码注释原文）。
 * 于是本中继与界面构成安全的"谁先答谁赢"竞赛：
 *   - 邮件先回 yes/no → 返回裁决，界面的等待自然作废；
 *   - 界面先点 → 我们的令牌即时失效，后续 `yes <令牌>` 回"已处理"。
 * 令牌一次性、限时（默认 15 分）、仅发给白名单操作者；
 * 开关 exec.approvals.enabled，关掉则完全透传（next()），等于此功能不存在。
 */
import { randomBytes } from 'node:crypto'
import { reply } from './outbox.js'

const shortId = (id) => String(id).replace(/^session-/, '').slice(0, 8)

export class ApprovalRelay {
  /**
   * @param {object} deps - { ctx, logger, getState, loadConfig, saveState, reply? }
   */
  constructor(deps) {
    this.deps = deps
    this.pending = new Map() // token → { sessionId, toolName, reason, resolve, timer, expiresAt }
    this.claims = new Map()  // sessionId → 最近认领时间（notify 抑制重复提醒）
    this.log = []            // 审计环形账本（≤50，落 state 供 status/排障）
  }

  start() {
    const { ctx, logger } = this.deps
    ctx.on('approval/request', async (req, next) => {
      try {
        const outcome = await this.route(req, next)
        return outcome
      } catch (error) {
        logger?.warn?.(`[shaoli] 批复中继异常（透传界面）：${error?.message ?? error}`)
        return next()
      }
    })
    logger?.info?.('[shaoli] 批复中继已挂载（approval/request，受 exec.approvals 开关控制）')
  }

  stop() {
    for (const [, entry] of this.pending) { if (entry.timer) clearTimeout(entry.timer); entry.resolve(null) }
    this.pending.clear()
  }

  enabled() {
    const cfg = this.deps.loadConfig()
    return cfg.enabled === true && cfg.exec?.approvals?.enabled !== false
  }

  /** 单请求路由：不启用→透传；启用→邮件与界面赛跑。 */
  async route(req, next) {
    if (!this.enabled()) return next()
    const session = req.agent?.session
    const sessionId = session ? String(session.id) : ''
    if (!sessionId) return next()
    // 工作区白名单同样约束批复权（与 exec 口径一致）
    const cfg = this.deps.loadConfig()
    const allow = cfg.exec?.allowWorkspaces ?? []
    if (allow.length) {
      const cwd = String(session.header?.cwd ?? '')
      const hit = session.workspaceAllowed || allow.some((a) => cwd === a || cwd.toLowerCase().endsWith(String(a).toLowerCase()))
      if (!hit) return next()
    }

    const token = randomBytes(8).toString('hex')
    const minutes = Number(cfg.exec?.approvals?.tokenMinutes ?? 15)
    const expiresAt = Date.now() + minutes * 60_000
    this.claims.set(sessionId, Date.now())

    // 并发赛跑：next() 立即放行（界面弹窗照常出现），邮件令牌同时挂起——
    // 谁先答谁赢；服务契约保证另一方的迟到答案被丢弃、弹窗随 decided 事件关闭。
    const uiP = Promise.resolve().then(() => next())
    let releaseEmail
    const emailP = new Promise((res) => { releaseEmail = res })
    const timer = setTimeout(() => releaseEmail(undefined), minutes * 60_000) // 令牌过期：退出竞赛，让位界面
    if (typeof timer.unref === 'function') timer.unref()
    req.signal?.addEventListener?.('abort', () => releaseEmail(undefined), { once: true })
    this.pending.set(token, {
      sessionId,
      toolName: String(req.toolName ?? '未知工具'),
      reason: String(req.reason ?? ''),
      expiresAt,
      timer,
      resolve: (decision) => { releaseEmail(decision ?? false) },
    })
    void this.notify(req, token, minutes).catch(() => { /* outbox 自带日志 */ })

    try {
      const winner = await Promise.race([
        emailP.then((d) => ({ via: 'email', d })),
        uiP.then((o) => ({ via: 'ui', o })),
      ])
      if (winner.via === 'ui') return winner.o // 界面先答：令牌作废（decide 查无此 key）
      if (winner.d === undefined) return uiP   // 令牌过期/请求撤回：交还界面裁决
      const outcome = winner.d ? 'allowed-once' : 'rejected'
      this.audit(sessionId, req, outcome)
      return outcome
    } finally {
      clearTimeout(timer)
      this.pending.delete(token)
    }
  }

  /** yes/no 命令的入口：命中即裁决。返回描述信息或 null（无此令牌）。 */
  decide(token, approve) {
    const entry = this.pending.get(String(token).toLowerCase())
    if (!entry || entry.expiresAt <= Date.now()) return null
    entry.resolve(approve)
    this.pending.delete(String(token).toLowerCase())
    return { sessionId: entry.sessionId, toolName: entry.toolName }
  }

  pendingCount() { return this.pending.size }

  /** notify.js 询问：这个会话的授权是否由邮件通道认领了（30s 窗口），避免双发提醒。 */
  claimedFor(sessionId) {
    const at = this.claims.get(String(sessionId))
    return at !== undefined && Date.now() - at < 30_000
  }

  async notify(req, token, minutes) {
    const cfg = this.deps.loadConfig()
    const to = cfg.operator.allowFrom?.[0]
    if (!to) return
    const session = req.agent.session
    const send = this.deps.reply ?? reply
    const sid = shortId(session.id)
    const detail = req.reason ? `📝 原因：${String(req.reason).slice(0, 2800)}\n` : ''
    await send({
      config: cfg, state: this.deps.getState(), logger: this.deps.logger, to,
      subject: `🔐 等你批复 · ${req.toolName ?? '工具'}（${sid}）`,
      text: [
        `🔐 工具授权等待批复（会话 ${sid}）`,
        `🔧 工具：${req.toolName ?? '未知工具'}`,
        `${detail}⏳ 令牌 ${minutes} 分钟有效，过期自动拒绝`,
        '',
        `▶ 速用（回复本邮件两行：首行 #k:<你的口令>，次行二选一）`,
        `  yes ${token}   仅这一次允许`,
        `  no ${token}    仅这一次拒绝`,
      ].join('\n'),
      thread: {},
    })
  }

  audit(sessionId, req, outcome) {
    this.log.push({ at: new Date().toISOString(), sessionId, tool: String(req.toolName ?? ''), outcome })
    if (this.log.length > 50) this.log.splice(0, this.log.length - 50)
    const state = this.deps.getState()
    state.approvals = this.log
    this.deps.saveState(state)
  }
}
