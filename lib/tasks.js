/**
 * 异步任务跟踪：ack 之后的正文回信（P3 核心）。
 *
 * 原语选 sessionController.wait（源码已核）：
 * - reason: 'idle' | 'input-required' | 'timeout'，不激活也不中断 Agent 执行；
 * - 'input-required' 直接给出 pendingInput（approval/question/other）——等你的信号免费拿到；
 * - output 只含 afterSeq 之后的 assistant 消息，newest-first，取 [0] 即最终回复；
 * - 防假完成：Agent 冷掉时 state 报 active:false 会被 wait 判 'idle'，
 *   所以 idle 出口必须再 state() 复核一次 running/queue。
 * 幂等：requestId 由入站 messageId 哈希而来（控制器对同 requestId 的重复 prompt 直接返回原受理）；
 * 重启：watching 任务一律转 needs-review 通知操作者，不自动重放（避免重复烧模型）。
 */
import { reply, sendSplit } from './outbox.js'
import { createHash } from 'node:crypto'
import { effortText, followupHint, modelHints } from './models.js'

const short = (id) => String(id).replace(/^session-/, '').slice(0, 8)
const hhmm = (ms) => new Date(ms).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Shanghai' })
const blocksText = (content) => Array.isArray(content)
  ? content.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n\n').trim()
  : ''
const oneLine = (t, n) => {
  const s = String(t ?? '').replace(/\s+/g, ' ').trim()
  return s.length <= n ? s : `${s.slice(0, n)}…`
}

export const taskIdFor = (messageId, name) => createHash('sha256').update(`${messageId}:${name}`).digest('hex').slice(0, 8)
/** 由入站邮件派生的确定性会话 ID（同信重放不会双开新会话）。 */
export const deriveSessionId = (messageId, wsId) => `session-${createHash('sha256').update(`${messageId}:${wsId}`).digest('hex').replace(/-/g, '').slice(0, 32)}`
/** 幂等 prompt 身份。 */
export const deriveRequestId = (messageId, name) => `shaoli-${createHash('sha256').update(`${messageId}:${name}`).digest('hex').slice(0, 16)}`

export class TaskRunner {
  /**
   * @param {object} deps - { ctx, getState, loadConfig, saveState, logger }
   *        测试注入口：deps.wait / deps.state / deps.reply（默认取真实实现）。
   */
  constructor(deps) {
    this.deps = deps
    this.pending = new Set()
  }

  /** 等待全部在途监视循环结束（测试/排空用）。 */
  async drain() {
    while (this.pending.size) await Promise.allSettled([...this.pending])
  }

  start(task) {
    const p = this.#loop(task.taskId).catch((error) => {
      this.deps.logger?.warn?.(`[shaoli] 任务 ${task.taskId} 监视异常退出：${error?.message ?? error}`)
      this.#setTask(task.taskId, { status: 'error', note: String(error?.message ?? error).slice(0, 120) })
    }).finally(() => this.pending.delete(p))
    this.pending.add(p)
    return p
  }

  #task(id) { return this.deps.getState().tasks?.[id] }
  #setTask(id, patch) {
    const state = this.deps.getState()
    if (!state.tasks?.[id]) return null
    Object.assign(state.tasks[id], patch)
    this.deps.saveState(state)
    return state.tasks[id]
  }
  #config() { return this.deps.loadConfig() }
  #slice() { return this.#config().exec?.watchSliceSeconds ?? 30 }

  async #send(task, subject, body) {
    // sendSplit/reply 可注入（离线测试不碰网络）；长正文自动分封全量送达。
    const send = this.deps.reply ?? sendSplit
    return send({
      config: this.#config(), state: this.deps.getState(), logger: this.deps.logger,
      to: task.operator, subject, text: body,
      // 完成/提醒信也带上 follow-up：回复它 = 给同一会话继续下指令
      thread: { messageId: task.inboundMessageId, references: task.references ?? [], context: { followupSessionId: task.sessionId } },
      overflowNote: `（受长度与预算限制未发完；继续查看：log ${short(task.sessionId)}）`,
    })
  }

  async #waitOnce(task, timeoutMs) {
    const wait = this.deps.wait ?? ((req, signal) => this.deps.ctx.sessionController.wait(req, signal))
    return wait({ sessionId: task.sessionId, timeoutMs, afterSeq: task.afterSeq, maxMessages: 3 }, AbortSignal.timeout(timeoutMs + 15_000))
  }

  async #freshState(task) {
    const readState = this.deps.state ?? ((req, signal) => this.deps.ctx.sessionController.state(req, signal))
    return readState({ sessionId: task.sessionId }, AbortSignal.timeout(15_000))
  }

  async #loop(taskId) {
    const task0 = this.#task(taskId)
    if (!task0) return
    const startedAt = task0.startedAt
    const budgetMs = Math.max(this.#config().exec?.taskTimeoutMinutes ?? 30, 1) * 60_000
    let lastInputNoteAt = 0

    while (this.#task(taskId)?.status === 'watching') {
      const remaining = startedAt + budgetMs - Date.now()
      if (remaining <= 0) break
      let w
      try {
        w = await this.#waitOnce(task0, Math.min(remaining, this.#slice() * 1000))
      } catch {
        // wait-timeout（无状态到达）/ observation-ended / 会话暂时不可达：核对任务还活着就续。
        if (this.#task(taskId)?.status !== 'watching') return
        await new Promise((r) => setTimeout(r, 3_000))
        continue
      }
      const task = this.#task(taskId)
      if (!task || task.status !== 'watching') return // 外部改状态（重启/手工）即停

      if (w.reason === 'input-required') {
        const kinds = w.state?.pendingInput ?? []
        if (kinds.length && Date.now() - lastInputNoteAt > 10 * 60_000) {
          lastInputNoteAt = Date.now()
          await this.#send(task, `[shaoli] ${short(task.sessionId)} 等你`,
            `会话 ${short(task.sessionId)} 正在等你：${kinds.includes('approval') ? '工具授权' : ''}${kinds.includes('approval') && kinds.includes('question') ? ' + ' : ''}${kinds.includes('question') ? '回答提问' : (kinds.includes('approval') ? '' : '待输入')}。\n按批复邮件处理后，本监视会自动继续并最终回信。`)
        }
        continue
      }

      if (w.reason === 'failed' || w.reason === 'interrupted') {
        const label = w.reason === 'interrupted' ? '已中止' : '执行失败'
        await this.#send(task, '[shaoli] ' + short(task.sessionId) + ' ' + label,
          (w.detail || label) + '\n\n请先发 log ' + short(task.sessionId) + ' 核对已完成的步骤，避免重复执行。额度问题可发 quota 查询。')
        this.#setTask(taskId, { status: w.reason, completedAt: new Date().toISOString() })
        return
      }
      if (w.reason === 'idle') {
        // 防假完成：冷 Agent 的 active:false 也会被报 idle——复核后要么真完、要么继续等。
        let fresh = null
        try { fresh = await this.#freshState(task) } catch { /* 读不到当作仍在看 */ }
        if (fresh && (typeof task.afterSeq !== 'string' || fresh.cursor === task.afterSeq) && (fresh.running || (fresh.active && (fresh.queue?.length ?? 0) > 0))) continue
        const latest = (w.output?.records ?? [])[0]?.event
        const text = blocksText(latest?.data?.message?.content ?? latest?.data?.content)
        const seconds = Math.max(1, Math.round((Date.now() - startedAt) / 1000))
        const elapsed = seconds < 60 ? seconds + ' 秒' : Math.floor(seconds / 60) + ' 分 ' + seconds % 60 + ' 秒'
        const head = `${oneLine(task.title || '任务', 40)}（${short(task.sessionId)}）· ${task.wsTitle || task.cwd || ''}`
        // 当前模型（投影）：读不到就不占行，绝不放假信息。
        let model = task.model
        if (!model && !task.queued) try {
          const rows = await (this.deps.listSessionsImpl ?? (async () => {
            const { listSessions } = await import('./session-view.js')
            return listSessions(this.deps.ctx, AbortSignal.timeout(8000))
          })())
          model = rows.find((s) => String(s.sessionId) === String(task.sessionId))?.model ?? ''
        } catch { /* 模型缺席可接受 */ }
        const catalog = await this.deps.ctx?.sessionController?.modelCatalog?.().catch(() => null)
        const choices = catalog ? '\n\n' + modelHints(catalog) : ''
        const modelLine = task.queued ? '本轮由桌面队列执行，模型与思考强度跟随桌面。\n'
          : model ? `🧠 模型：${model}${task.effort ? ' · ' + effortText(task.effort) : ''}\n` : ''
        const body = text
          ? `${head}\n完成，用时 ${elapsed}\n\n${text}\n\n${modelLine}${followupHint(short(task.sessionId))}\n▶ 速用：log ${short(task.sessionId)} 看记录 · model ${short(task.sessionId)} <名> [强度] 换模型 · perm ${short(task.sessionId)} <档位> 调权限`
          : `${head}\n回合已结束，但没有新的助手回复。详情：log ${short(task.sessionId)}`
        const delivery = await this.#send(task, `[shaoli] ${task.kind} ✔ ${short(task.sessionId)} 完成`, `${body}${choices}${w.output?.truncated ? '\n（更长内容请 log 查看）' : ''}`)
        this.#setTask(taskId, { status: delivery?.ok === false ? 'delivery-failed' : 'done', completedAt: new Date().toISOString() })
        return
      }
      // reason === 'timeout'：任务还在跑，回到循环按预算续等
    }

    const task = this.#task(taskId)
    if (!task || task.status !== 'watching') return
    let fresh = null
    try { fresh = await this.#freshState(task) } catch { /* 拿不到就算了 */ }
    const note = fresh?.running
      ? `已超 ${this.#config().exec?.taskTimeoutMinutes ?? 30} 分钟仍在跑${fresh.pendingInput?.length ? `，且在等你（${fresh.pendingInput.join('/')}）` : ''}。`
      : '监视超时结束。'
    await this.#send(task, `[shaoli] ${task.kind} ⏱ ${short(task.sessionId)}`,
      `${oneLine(task.title || '任务', 40)}（${short(task.sessionId)}）超时未等完成。\n${note}\n少鵹已停止等待，未取消任务，也不会重复发起。请发 log ${short(task.sessionId)} 核对进度。`)
    this.#setTask(taskId, { status: 'timeout', completedAt: new Date().toISOString() })
  }

  /** 重启恢复：watching → needs-review，通知一次，不自动重放。 */
  async recoverOnBoot() {
    const state = this.deps.getState()
    const stale = Object.values(state.tasks ?? {}).filter((t) => t.status === 'watching')
    for (const task of stale.filter(t => t.queued)) this.start(task)
    for (const t of stale.filter(t => !t.queued).slice(0, 5)) {
      this.#setTask(t.taskId, { status: 'needs-review' })
      await this.#send(t, `[shaoli] ${t.kind} ⚠ ${short(t.sessionId)} 需查看`,
        `少鵹曾重启，我对任务「${oneLine(t.title || '任务', 30)}」的监视中断（未重放）。\n发送 log ${short(t.sessionId)} 查看结果。`)
    }
    return stale.length
  }
}
