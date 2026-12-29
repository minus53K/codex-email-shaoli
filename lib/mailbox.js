/**
 * 收信回路：一次 tick 的完整流水线。
 *
 * connect → 锁 INBOX → 读水位快照 → planPoll → 逐封 fetch/parse →
 * 门禁（防回环→白名单→口令→锁定）→ parseCommand → execute → reply。
 *
 * 约定：
 * - 每封处理完立即推进水位并落盘（宁可漏也不重放，见 watermark.js 铁律）；
 * - 任何异常不许逃出 tick；连续失败按 30 分钟节流告警；
 * - 每次 tick 重读配置（config.json 热生效是本插件的既定约定）。
 */
import { ImapFlow } from 'imapflow'
import { parseMail, extractKey } from './mime.js'
import { planPoll, applyBaseline, markProcessed, isProcessed } from './watermark.js'
import { checkGate, recordGateFailure, resetGateFailures, refusalText } from './gate.js'
import { parseCommand } from './parser.js'
import { execute } from './commands.js'
import { reply, sendSplit, resolveThread } from './outbox.js'

/**
 * 正文读取的多形状兼容。
 * 实测（imapflow 2.12 + QQ）：fetchOne(...).source 直接是 **Buffer**；
 * 而 for-await 对 Buffer 会退回同步迭代器逐字节吐 number——
 * 曾经在这里 Buffer.concat([88,…]) 当场爆炸，整条收信循环卡死。
 * 流形状（文档承诺的未来行为）也支持。
 */
export async function readSource(source) {
  if (!source) return null
  if (Buffer.isBuffer(source)) return source
  if (source instanceof Uint8Array) return Buffer.from(source)
  if (typeof source[Symbol.asyncIterator] === 'function') {
    const chunks = []
    for await (const chunk of source) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    return Buffer.concat(chunks)
  }
  throw new Error(`无法识别的 source 形状: ${source?.constructor?.name}`)
}

export class MailboxLoop {
  /**
   * @param {object} deps - { ctx, logger, getState, loadConfigFresh, saveState, startedAt }
   */
  constructor(deps) {
    this.deps = deps
    this.inFlight = false
    this.consecutiveFailures = 0
    this.lastWarnAt = 0
    this.liveClient = null   // 熔断用：当前在飞连接的引用
    this.fuseFired = false   // 熔断生效期间，僵尸轮的失败不覆写 lastTick
    this.quickRetry = false  // 熔断后置真：下一轮不等退避，尽快重试（休眠自愈）
  }

  /**
   * tick 保险丝（实测事故驱动）：整机睡眠/网络半开时，挂死的 Promise 会卡住
   * 整条链式调度——期间所有来信静默。超时后强制关闭在飞连接让它自己醒来，
   * 本轮记 error，水位语义保证已处理的不重放、未处理的下轮续。
   */
  async tick() {
    if (this.inFlight) return { skipped: '上一轮仍在进行' }
    let guardMs = 180_000
    try { guardMs = Math.max(Number(this.deps.loadConfigFresh?.()?.imap?.tickTimeoutSeconds ?? 180) * 1000, 30_000) } catch { /* 配置读不到用默认 */ }
    if (this.deps.tickTimeoutMs) guardMs = Math.max(Number(this.deps.tickTimeoutMs), 1000)
    let fired = false
    let timer = null
    const guard = new Promise((resolve) => { timer = setTimeout(() => { fired = true; resolve() }, guardMs) })
    const work = this.#tickOnce()
    await Promise.race([work, guard])
    clearTimeout(timer)
    if (!fired) return work
    // 熔断生效：僵尸轮稍后落错时不再覆盖熔断面（record 守卫看这个标志）。
    this.fuseFired = true
    void work.finally(() => { this.fuseFired = false })
    try { this.liveClient?.close?.() } catch { /* 关不动就等它自己的 socketTimeout */ }
    this.quickRetry = true
    this.consecutiveFailures += 1
    const s = this.deps.getState()
    s.imap.lastTick = { at: new Date().toISOString(), error: `tick 超过 ${Math.round(guardMs / 1000)}s 被熔断（疑似休眠唤醒僵尸连接/网络半开）`, failures: this.consecutiveFailures }
    try { this.deps.saveState(s) } catch { /* 诊断失败不致命 */ }
    this.warnThrottled(this.deps.logger, `收信熔断：tick 挂死超 ${Math.round(guardMs / 1000)}s，已强制中断（即将重试）`)
    return { error: 'tick-timeout' }
  }

  async #tickOnce() {
    if (this.inFlight) return { skipped: '上一轮仍在进行' }
    this.inFlight = true
    const { logger, getState, loadConfigFresh, saveState, startedAt } = this.deps
    let client = null
    // tick 自诊断：把每轮结果写进 state.imap.lastTick，远程排障不依赖宿主日志（P1 血泪约定）。
    const record = (summary) => {
      const s = getState()
      s.imap.lastTick = { at: new Date().toISOString(), ...summary }
      try { saveState(s) } catch { /* 诊断记录失败不影响主流程 */ }
    }
    try {
      const config = loadConfigFresh()
      const state = getState()
      if (!config.enabled) { record({ skipped: 'enabled=false' }); return { skipped: 'enabled=false' } }
      if (!config.imap.user || !config.imap.pass) {
        this.warnThrottled(logger, 'IMAP 未配置，收信回路待命（编辑 config.json 即生效）')
        record({ skipped: 'imap 未配置' })
        return { skipped: 'imap 未配置' }
      }

      const imapOpts = {
        host: config.imap.host,
        port: config.imap.port ?? 993,
        secure: config.imap.secure !== false,
        tls: { rejectUnauthorized: config.imap.rejectUnauthorized !== false },
        auth: { user: config.imap.user, pass: config.imap.pass },
        logger: false,
        connectionTimeout: 20_000,
        greetingTimeout: 20_000,
        socketTimeout: 60_000,
      }
      // makeClient 是测试注入口（e2e 用假 IMAP 客户端跑整条流水线），生产默认走真 ImapFlow。
      client = this.deps.makeClient ? this.deps.makeClient(imapOpts) : new ImapFlow(imapOpts)
      client.on?.('error', error => this.warnThrottled(logger, 'IMAP: ' + error.message))
      this.liveClient = client
      await client.connect()
      const mailbox = config.imap.mailbox || 'INBOX'
      const lock = await client.getMailboxLock(mailbox)
      try {
        const status = await client.status(mailbox, { uidNext: true, uidValidity: true })
        // imapflow 对 uidValidity/uidNext 可能返回 BigInt（RFC 允许 64 位），JSON 不可序列化。
        // 一切 IMAP 来源的数字在边界处统一 Number 化（本机 QQ 实测 uidValidity≈1.6e9，安全）。
        const num = (value) => (typeof value === 'bigint' ? Number(value) : Number(value ?? 0))
        const uidNext = num(status.uidNext ?? 1)
        const uidValidity = num(status.uidValidity)
        const lo = state.imap.lastUid === null || state.imap.lastUid === undefined
          ? Math.max(uidNext - 1, 0)
          : Number(state.imap.lastUid)
        const uids = []
        if (uidNext > 1) {
          // 已核实 imapflow v2 源码：search() 返回 Promise<number[]>（UID SEARCH 的 UID 数组），
          // 不是异步迭代器；fetch() 才是 generator。别用 for await 消费。
          const found = await client.search({ uid: `${lo + 1}:*` }, { uid: true })
          if (Array.isArray(found)) uids.push(...found.map(num))
        }
        const snap = { uidValidity, uidNext, uids: uids.filter(Number.isFinite) }
        const plan = planPoll(state, snap, config.limits)

        if (plan.action === 'baseline') {
          applyBaseline(state, { lastUid: plan.lastUid, uidValidity: snap.uidValidity, now: Date.now() })
          saveState(state)
          record({ action: 'baseline', lastUid: plan.lastUid })
          logger.info(`[shaoli] 收件基线建立：lastUid=${plan.lastUid}（历史邮件不执行）`)
          return { baseline: plan.lastUid }
        }
        if (plan.action === 'rebuild-baseline') {
          applyBaseline(state, { lastUid: plan.lastUid, uidValidity: snap.uidValidity, now: Date.now(), skipped: plan.skipped })
          saveState(state)
          logger.warn(`[shaoli] 积压 ${plan.skipped} 封超窗口，跳过旧信只处理最新 ${plan.uids.length} 封`)
        }
        if (plan.action === 'skip') { record({ action: 'skip' }); return { processed: 0 } }

        const outcomes = []
        for (const uid of plan.uids) {
          outcomes.push(await this.#handleOne(client, uid, { config, state, saveState, logger, startedAt }))
        }
        this.consecutiveFailures = 0
        record({ action: 'process', outcomes: outcomes.map((o) => ({ uid: o.uid, ...((o.ignored ?? o.refused ?? o.cmd ?? o.error ?? o.dedup ?? o.skipped) !== undefined ? { note: String(o.ignored ?? o.refused ?? o.cmd ?? o.error ?? o.dedup ?? o.skipped) } : {}) })) })
        return { processed: outcomes.length, outcomes }
      } finally {
        lock.release()
      }
    } catch (error) {
      this.consecutiveFailures += 1
      // 错误详情尽量带上下文（imapflow 常把原因藏在 response/code，光 message 可能只有 "Command failed"）。
      const detail = [error?.message ?? error, error?.response, error?.code].filter(Boolean).join(" | ")
      this.warnThrottled(logger, `收信 tick 失败（连续第 ${this.consecutiveFailures} 次）：${detail}`)
      if (!this.fuseFired) record({ error: detail, failures: this.consecutiveFailures })
      return { error: detail }
    } finally {
      try { await client?.logout() } catch { /* 断开即断 */ }
      this.inFlight = false
    }
  }

  warnThrottled(logger, message) {
    const now = Date.now()
    if (now - this.lastWarnAt > 30 * 60_000) {
      this.lastWarnAt = now
      logger.warn(`[shaoli] ${message}`)
    } else {
      logger.info(`[shaoli] ${message}`)
    }
  }

  async #handleOne(client, uid, { config, state, saveState, logger, startedAt }) {
    const { ctx } = this.deps
    let parsed
    try {
      // fetchOne 的 range 解释取决于 options.uid（源码 3516 行按 row.uid 匹配的前提），
      // 不传 { uid: true } 会拿 UID 去对序列号——必须显式声明。
      const message = await client.fetchOne(uid, { uid: true, source: true }, { uid: true })
      const raw = await readSource(message?.source)
      if (!raw) return { uid, skipped: '无正文' }
      parsed = await parseMail(raw)
    } catch (error) {
      logger.warn(`[shaoli] uid=${uid} 拉取/解析失败：${error?.message ?? error}`)
      return { uid, error: String(error?.message ?? error) }
    }

    const finish = (extra = {}) => {
      markProcessed(state, { uid, messageId: parsed.messageId, now: Date.now() })
      saveState(state)
      return { uid, from: parsed.from, ...extra }
    }

    if (isProcessed(state, parsed.messageId)) return finish({ dedup: true })

    const keyLine = extractKey(parsed.stripped)
    const gate = checkGate({
      config, state, now: Date.now(),
      from: parsed.headers['x-dsh-shaoli'] ? '' : parsed.from,
      key: keyLine.key,
    })

    if (gate.verdict === 'loop' || gate.verdict === 'unknown-sender') {
      return finish({ ignored: gate.verdict })
    }

    const thread = { messageId: parsed.messageId, references: parsed.references, context: resolveThread(state, parsed) ?? undefined }
    const operator = parsed.from

    if (gate.verdict === 'locked' || gate.verdict === 'no-key' || gate.verdict === 'bad-key') {
      if (gate.verdict !== 'locked') recordGateFailure(state, Date.now(), config.limits)
      const body = refusalText(gate.verdict, gate)
      const result = await reply({ config, state, logger, to: operator, subject: `[shaoli] ✘ 未通过校验`, text: body, thread })
      saveState(state)
      return finish({ refused: gate.verdict, replied: result.ok })
    }

    resetGateFailures(state)
    let command = parseCommand(keyLine.text)
    // 「回复即指令」语义：本线程若绑着 followupSessionId（回合结束通知/任务完成回执），
    // 一段"不像命令"的文字就直接转发为该会话的新指示；已知命令仍按命令优先。
    if (!command.ok && command.reason === 'unknown' && thread.context?.followupSessionId) {
      command = { ok: true, name: 'send', argv: [String(thread.context.followupSessionId)], body: keyLine.text.trim(), raw: keyLine.text, via: 'reply' }
    }
    if (!command.ok) {
      const hint = thread.context?.followupSessionId
        ? ''
          : '\n这封信未关联可续聊的会话。请发 ls 工作区短ID 查找会话，再发 send 会话短ID 你的要求。'
        const body = `✘ ${command.error}\n首行 #k:你的任务口令，第二行可用：help · status · quota · models · ws（任选一条）${hint}`
      const result = await reply({ config, state, logger, to: operator, subject: '[shaoli] ✘ 语法', text: body, thread })
      saveState(state)
      return finish({ syntaxError: true, replied: result.ok })
    }

    try {
      const outcome = await execute({
        ctx, config, state, command,
        threadCtx: thread.context ?? undefined,
        startedAt,
        inbound: { from: parsed.from, messageId: parsed.messageId, references: parsed.references, attachments: parsed.attachments },
        relay: this.deps.relay,
        saveConfig: this.deps.saveConfig,
      })
      if (outcome.task) saveState(state)
      const result = await sendSplit({
        config, state, logger, to: operator,
        subject: outcome.subject,
        text: outcome.body,
        thread: { ...thread, context: outcome.threadContext ?? undefined },
        overflowNote: '（本回较长未发完；回复 more 继续）',
      })
      saveState(state)
      // 执行类命令：ack 已出，异步监视接手（不阻塞收信循环；TaskRunner 内部自带兜底）。
      if (outcome.task && this.deps.tasks) this.deps.tasks.start(outcome.task)
      return finish({ cmd: command.name, replied: result.ok, messageId: result.messageId, task: outcome.task?.taskId })
    } catch (error) {
      logger.warn(`[shaoli] 命令「${command.name}」执行失败：${error?.stack ?? error}`)
      const result = await reply({
        config, state, logger, to: operator,
        subject: `[shaoli] ${command.name} ✘`, text: `内部错误：${error?.message ?? error}\n稍后重试或发送 help。`, thread,
      })
      saveState(state)
      return finish({ cmd: command.name, error: String(error?.message ?? error), replied: result.ok })
    }
  }
}
