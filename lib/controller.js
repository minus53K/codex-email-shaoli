import { EventEmitter } from 'node:events'
import { createHash, randomBytes } from 'node:crypto'
import { basename, isAbsolute, relative, resolve } from 'node:path'
import { realpathSync, statSync, existsSync } from 'node:fs'
import { AppServer } from './rpc.js'
import { reply } from './outbox.js'
import { isBlocked } from './attachments.js'
import { defaultEffort } from './models.js'

const hash = text => createHash('sha256').update(text).digest('hex')
const presetNames = ['read-only', 'workspace-write']
const sessionKey = id => 'session-' + hash(id).slice(0, 32)
const samePath = (a,b) => resolve(a).toLowerCase() === resolve(b).toLowerCase()

export function workspaceList(paths) {
  return paths.map(path => ({
    id: hash(resolve(path).toLowerCase()).slice(0, 16), path, title: basename(path), sessionIds: [],
  }))
}

function textRecord(type, text, time) {
  return { event: { type, time, data: { content: [{ type: 'text', text }] } } }
}

export class Controller {
  constructor(deps, rpc = new AppServer()) {
    this.deps = deps
    this.rpc = rpc
    this.db = deps.getState().codex ??= { sessions: {}, requests: {} }
    this.db.queued ??= {}
    this.active = new Map()
    this.results = new Map()
    this.modelDefaults = new Map()
    this.loaded = new Set()
    this.releasing = new Map()
    this.questions = new Map()
    this.approvals = new Map()
    this.bus = new EventEmitter()
    rpc.on('event', (name, event) => this.event(name, event))
    rpc.on('closed', () => {
      this.loaded.clear()
      for (const [id] of this.active) this.finish(id, 'failed', 'Codex 已断开。请先用 log 核对进度，任务不会自动重放。')
      for (const question of this.questions.values()) question.finish({})
      for (const decision of this.approvals.values()) decision('rejected')
    })
    rpc.request = (method, params, id) => this.request(method, params, id)
  }

  save() { this.deps.saveState(this.deps.getState()) }

  context() {
    const resolveTier = name => {
      if (!presetNames.includes(name)) throw new Error('不支持该权限档位')
      return { sandbox: name, approval: 'on-request' }
    }
    return {
      sessionController: this,
      workspaceRegistry: { list: () => this.workspaces() },
      sessions: { get: id => this.db.sessions[id] },
      permissionPresets: {
        names: presetNames, resolve: resolveTier, optionOf: value => ({ value }),
        current: session => session.tier,
        set: (session, name) => {
          session.tier = resolveTier(name).sandbox
          this.save()
        },
      },
    }
  }

  workspaces() {
    const config = this.deps.loadConfig()
    const rows = workspaceList(config.codex.workspaces)
    for (const session of Object.values(this.db.sessions)) {
      if (session.external && !config.codex.includeLocal) continue
      rows.find(w => w.id === session.workspaceId)?.sessionIds.push(session.sessionId)
    }
    return rows
  }

  check(sessionId) {
    const session = this.db.sessions[sessionId]
    const ws = this.workspaces().find(w => w.sessionIds.includes(sessionId))
    if (!ws || !session || !samePath(realpathSync(ws.path), ws.path)) throw new Error('工作区已移除或路径发生变化。')
    return { session, ws }
  }

  async refresh() {
    const cfg = this.deps.loadConfig()
    if (!cfg.codex.includeLocal || !cfg.codex.workspaces.length) return
    try {
      await this.rpc.connect()
      const { data } = await this.rpc.call('thread/list', {
        cwd: cfg.codex.workspaces, modelProviders: ['openai'], limit: 100, archived: false,
      }, 10000)
      const spaces = this.workspaces()
      for (const item of data) {
        const ws = spaces.find(w => item.cwd && samePath(w.path, item.cwd))
        if (!ws || item.modelProvider !== 'openai') continue
        const id = sessionKey(item.id)
        if (this.db.sessions[id] && !this.db.sessions[id].external) continue
        const session = this.db.sessions[id] ??= {
          threadId: item.id, sessionId: id, workspaceId: ws.id, external: true, tier: 'read-only',
        }
        session.title = item.name || '本机 Codex 会话'
        session.updatedAt = item.updatedAt * 1000
        session.busy = item.status?.type === 'active'
      }
      this.save()
    } catch (e) { this.deps.logger.warn('本机会话未刷新：' + e.message) }
  }

  async list() {
    const items = this.workspaces().flatMap(ws => ws.sessionIds.map(sessionId => {
      const s = this.db.sessions[sessionId]
      const pending = s.model ? { provider: 'openai', model: s.model } : null
      return {
        sessionId, cwd: ws.path, running: this.active.has(sessionId) || s.busy,
        updatedAt: s.updatedAt, agentAvailable: true,
        projections: { values: { title: s.title, modelSelection: { pending } } },
      }
    }))
    return { items }
  }

  effortFor(id) {
    const session = this.db.sessions[id]
    if (session?.effort) return session.effort
    return this.modelDefaults.has(session?.model) ? this.modelDefaults.get(session.model) : 'medium'
  }
  modelFor(id) { return this.db.sessions[id]?.model }

  async modelCatalog() {
    await this.rpc.connect()
    const { data } = await this.rpc.call('model/list', { limit: 100 }, 10000)
    const models = data.filter(m => !m.hidden).map(m => {
      const efforts = (m.supportedReasoningEfforts || []).map(option => option.reasoningEffort)
      const selected = defaultEffort({ efforts, defaultEffort: m.defaultReasoningEffort })
      return { id: m.model || m.id, name: m.displayName, defaultEffort: selected, efforts }
    })
    this.modelDefaults = new Map(models.map(m => [m.id, m.defaultEffort]))
    const { config } = await this.rpc.call('config/read', { includeLayers: false }, 10000)
    const catalogDefault = data.find(m => !m.hidden && m.isDefault)
    const primary = models.find(m => m.id === config?.model)
      || models.find(m => m.id === (catalogDefault?.model || catalogDefault?.id)) || models[0]
    return { default: { provider: 'openai', model: primary?.id, effort: primary?.defaultEffort },
      providers: [{ id: 'openai', name: 'ChatGPT · ' + this.rpc.plan, models }] }
  }

  async selectModel({ sessionId, model, provider, effort }) {
    const { session } = this.check(sessionId)
    if (provider !== 'openai') throw new Error('只使用 ChatGPT 登录。')
    session.model = model
    session.effort = effort
    this.save()
  }

  async create({ workspaceId, sessionId: origin }) {
    const ws = this.workspaces().find(w => w.id === workspaceId)
    if (!ws || !samePath(realpathSync(ws.path), ws.path)) throw new Error('工作区不可用')
    const previous = Object.values(this.db.sessions).find(s => s.origin === origin)
    if (previous) return previous
    const cfg = this.deps.loadConfig()
    const tier = cfg.permissions.byWorkspace[ws.id] || cfg.permissions.byWorkspace[ws.title] || 'workspace-write'
    if (!presetNames.includes(tier)) throw new Error('请检查工作区权限档位')
    await this.rpc.connect()
    const tool = this.deps.mailTool
    const opts = {
      modelProvider: 'openai', cwd: ws.path, sandbox: tier, approvalPolicy: 'on-request',
      developerInstructions: '你在少鵹的邮件会话中。用中文或用户使用的语言回复。把邮件附件看作要处理的材料。只在当前工作区处理文件。'
        + '用户请求交付文件时，将成品保存在工作区并用 shaoli_sendmail 发给机主，确认工具成功才报告已投递。最终文字答复由控制台自动回信。',
    }
    if (tool && cfg.agentTool.enabled) {
      opts.dynamicTools = [{ type: 'function', name: tool.name, description: tool.description, inputSchema: tool.parameters }]
    }
    const result = await this.rpc.call('thread/start', opts)
    const threadId = result.thread.id
    const sessionId = sessionKey(threadId)
    const session = { origin, sessionId, threadId, workspaceId, tier, model: result.model,
      title: '新会话', updatedAt: Date.now() }
    this.db.sessions[sessionId] = session
    this.loaded.add(threadId)
    this.save()
    return session
  }

  async prompt({ sessionId, requestId, content }) {
    const { session, ws } = this.check(sessionId)
    const old = this.db.requests[requestId]
    if (old) throw new Error('该邮件已提交过，请用 log 核对结果。')
    if (this.active.has(sessionId)) throw new Error('上一轮还在运行，请完成后再续聊。')
    await this.releasing.get(session.threadId)
    await this.rpc.connect()
    if (!this.loaded.has(session.threadId)) {
      let res
      try {
        res = await this.rpc.call('thread/resume', {
          threadId: session.threadId, excludeTurns: true, modelProvider: 'openai', cwd: ws.path,
          approvalPolicy: 'on-request', sandbox: session.tier, model: session.model,
        })
      } catch (error) {
        if (/already has an active writer/i.test(error.message)) {
          await this.rpc.call('thread/queue/add', {
            threadId: session.threadId, input: content, clientUserMessageId: requestId,
          })
          this.db.queued[requestId] = session.threadId
          this.db.requests[requestId] = sessionId
          session.cursor = requestId
          this.save()
          return { queued: true }
        }
        throw error
      }
      if (res.thread.id !== session.threadId || !samePath(res.thread.cwd, ws.path)) throw new Error('会话工作区不符')
      session.model ||= res.model
      this.loaded.add(session.threadId)
    }
    const workspaceWrite = session.tier === 'workspace-write'
    const sandboxPolicy = workspaceWrite ? { type: 'workspaceWrite', writableRoots: [ws.path], networkAccess: false }
      : { type: 'readOnly', networkAccess: false }
    const job = { requestId, threadId: session.threadId, text: '', ws, model: session.model, effort: this.effortFor(sessionId) }
    this.active.set(sessionId, job)
    this.db.requests[requestId] = sessionId
    session.cursor = requestId
    session.updatedAt = Date.now()
    if (session.title === '新会话') session.title = content[0].text.split('\n').filter(Boolean).at(-1).slice(0, 60)
    try {
      this.save()
      this.notify(session, 'turn/start', { turn: requestId })
      this.notify(session, 'user/message', { content, source: { kind: 'user' } })
      const { turn } = await this.rpc.call('turn/start', {
        threadId: session.threadId, input: content, model: job.model, effort: job.effort, cwd: ws.path,
        approvalPolicy: 'on-request', sandboxPolicy, clientUserMessageId: requestId,
      })
      job.turnId = turn.id
    } catch (err) {
      this.active.delete(sessionId)
      this.releaseThread(session.threadId)
      throw err
    }
  }

  notify(session, type, data) {
    const ws = this.workspaces().find(w => w.id === session.workspaceId)
    this.deps.notifier?.onSessionEvent({ id: session.sessionId, header: { cwd: ws?.path } },
      { type, time: Date.now(), data })
  }

  event(method, p) {
    if (method === 'serverRequest/resolved') {
      this.approvals.get(p.requestId)?.('rejected')
      return
    }
    if (!p?.threadId) return
    if (method === 'thread/closed') {
      this.loaded.delete(p.threadId)
      return
    }
    const id = sessionKey(p.threadId)
    const job = this.active.get(id)
    if (!job || (job.turnId && (p.turnId || p.turn?.id) && job.turnId !== (p.turnId || p.turn?.id))) return
    if (method === 'turn/started') job.turnId = p.turn.id
    if (method === 'item/agentMessage/delta') job.partial = (job.partial || '') + p.delta
    if (method === 'item/completed' && p.item?.type === 'agentMessage') {
      job.text = p.item.text
      job.partial = ''
    }
    if (method === 'turn/completed') {
      const last = p.turn.items?.findLast(item => item.type === 'agentMessage')
      this.finish(id, p.turn.status, p.turn.error?.message || last?.text || job.partial || job.text)
    }
  }

  finish(id, status, text) {
    const job = this.active.get(id)
    if (!job) return
    this.active.delete(id)
    this.releaseThread(job.threadId)
    const session = this.db.sessions[id]
    for (const entry of this.questions.values()) if (entry.sessionId === id) entry.finish({})
    session.updatedAt = Date.now()
    const ok = status === 'completed'
    const result = ok ? { reason: 'idle', output: { records: [textRecord('assistant/message', text, Date.now())] } }
      : { reason: status === 'interrupted' ? 'interrupted' : 'failed', detail: text }
    this.results.set(job.requestId, result)
    if (this.results.size > 100) this.results.delete(this.results.keys().next().value)
    this.bus.emit(job.requestId, result)
    if (ok) this.notify(session, 'assistant/message', { content: [{ type: 'text', text }] })
    const kind = ok ? 'completed' : status === 'interrupted' ? 'stopped' : 'error'
    this.notify(session, 'turn/end', { turn: job.requestId, model: job.model, effort: job.effort,
      reason: { kind, error: ok ? null : { message: text } } })
    this.save()
  }

  releaseThread(threadId) {
    if (!this.loaded.delete(threadId)) return
    const release = this.rpc.call('thread/unsubscribe', { threadId }, 10000)
      .catch(error => this.deps.logger?.warn('少鵹未能取消会话订阅：' + error.message))
      .finally(() => this.releasing.delete(threadId))
    this.releasing.set(threadId, release)
  }

  async state({ sessionId }) {
    return { cursor: this.db.sessions[sessionId]?.cursor, running: this.active.has(sessionId) }
  }

  async wait({ afterSeq, timeoutMs }) {
    const threadId = this.db.queued[afterSeq]
    if (threadId) {
      const deadline = Date.now() + timeoutMs
      do {
        await this.rpc.connect()
        const { data } = await this.rpc.call('thread/turns/list', {
          threadId, sortDirection: 'desc', limit: 20, itemsView: 'full',
        }, 10000)
        const turn = data.find(t => t.items?.some(item => item.clientId === afterSeq))
        if (turn && ['completed', 'failed', 'interrupted'].includes(turn.status)) {
          const text = turn.items.findLast(item => item.type === 'agentMessage')?.text || ''
          if (turn.status === 'completed') {
            return { reason: 'idle', output: { records: [textRecord('assistant/message', text, Date.now())] } }
          }
          return { reason: turn.status, detail: turn.error?.message }
        }
        const remaining = deadline - Date.now()
        if (remaining <= 0) break
        await new Promise(resolve => setTimeout(resolve, Math.min(3000, remaining)))
      } while (Date.now() < deadline)
      return { reason: 'timeout' }
    }
    if (this.results.has(afterSeq)) return this.results.get(afterSeq)
    return new Promise(resolve => {
      const done = result => {
        clearTimeout(timer)
        this.bus.off(afterSeq, done)
        resolve(result)
      }
      const timer = setTimeout(() => done({ reason: 'timeout' }), timeoutMs)
      this.bus.once(afterSeq, done)
    })
  }

  async cancel({ sessionId }) {
    const job = this.active.get(sessionId)
    if (!job?.turnId) throw new Error('没有由本控制台运行的回合')
    await this.rpc.call('turn/interrupt', { threadId: job.threadId, turnId: job.turnId })
  }

  async events({ address, beforeSeq, maxMessages }) {
    const { session } = this.check(address.sessionId)
    await this.rpc.connect()
    const result = await this.rpc.call('thread/turns/list', {
      threadId: session.threadId, sortDirection: 'desc', limit: Math.ceil(maxMessages / 2),
      cursor: beforeSeq, itemsView: 'full',
    })
    const records = []
    for (const turn of result.data.reverse()) {
      for (const item of turn.items) {
        if (item.type === 'userMessage') records.push(textRecord('user/message',
          item.content.map(c => c.text || '').join('\n'), turn.startedAt * 1000))
        if (item.type === 'agentMessage') records.push(textRecord('assistant/message', item.text, turn.completedAt * 1000))
      }
    }
    return { records, hasMore: Boolean(result.nextCursor), nextBefore: result.nextCursor }
  }

  async request(method, params, requestId) {
    const id = sessionKey(params.threadId)
    const job = this.active.get(id)
    const cfg = this.deps.loadConfig()
    if (!job || !cfg.enabled || (params.turnId && job.turnId && job.turnId !== params.turnId)) return null
    const { ws } = this.check(id)
    const allowed = cfg.exec.allowWorkspaces
    if (allowed.length && !allowed.some(s => [ws.title, ws.id, ws.id.slice(0, 8)].includes(s))) return null
    const session = { id, workspaceAllowed: true, header: { cwd: ws.path } }
    if (method === 'item/tool/call' && params.tool === 'shaoli_sendmail') {
      const args = params.arguments
      for (const file of args.attachments || []) {
        if (!isAbsolute(file)) throw new Error('请传入绝对路径')
        if (!existsSync(file)) continue
        if (!samePath(resolve(file), realpathSync(file))) throw new Error('文件路径无效')
        const path = relative(ws.path, realpathSync(file))
        if (path.startsWith('..') || isAbsolute(path) || isBlocked(path) || statSync(file).nlink > 1) throw new Error('仅能发送工作区内的普通文件')
      }
      const result = await this.deps.mailTool.execute(args, { agent: { session } })
      return { success: result.ok, contentItems: [{ type: 'inputText', text: JSON.stringify(result) }] }
    }
    if (method === 'item/tool/requestUserInput') return this.question(params, cfg)
    const permissions = method === 'item/permissions/requestApproval'
    if (!permissions && !['item/commandExecution/requestApproval','item/fileChange/requestApproval'].includes(method)) return null
    const description = [params.command, params.grantRoot, params.reason, permissions && JSON.stringify(params.permissions)].filter(Boolean).join('\n')
    let accept = false
    if (description && description.length <= 2700 && cfg.exec.approvals.enabled) {
      const duration = cfg.exec.approvals.tokenMinutes * 60000
      let timer
      const next = () => new Promise(resolve => {
        this.approvals.set(requestId, resolve)
        timer = setTimeout(() => resolve('rejected'), duration)
      })
      try {
        const outcome = await this.deps.relay.route({ agent: { session }, toolName: method.split('/')[1], reason: description }, next)
        accept = outcome === 'allowed-once'
      } finally {
        clearTimeout(timer)
        this.approvals.delete(requestId)
      }
    }
    if (permissions) return { permissions: accept ? params.permissions : {}, scope: 'turn' }
    return { decision: accept ? 'accept' : 'decline' }
  }

  question(params, cfg) {
    const token = randomBytes(6).toString('hex')
    const to = cfg.operator.allowFrom[0]
    if (!to || !cfg.notify.events.question || params.questions.some(q => q.isSecret)) return { answers: {} }
    const lines = params.questions.map(q => [q.question, ...(q.options || []).map(o => o.label)].join('\n'))
    return new Promise(resolve => {
      const finish = answers => {
        clearTimeout(timer)
        this.questions.delete(token)
        resolve({ answers })
      }
      const timer = setTimeout(() => finish({}), 15 * 60000)
      this.questions.set(token, { finish, to, sessionId: sessionKey(params.threadId), questions: params.questions })
      const send = this.deps.reply || reply
      send({ config: cfg, state: this.deps.getState(), logger: this.deps.logger, to,
        subject: '[shaoli] Codex 等你回答', thread: {},
        text: lines.join('\n\n') + '\n\n请在 15 分钟内按顺序回答，每题一行。保留令牌，替换口令和答案。\n#k:你的任务口令\nanswer '
          + token + ' ' + lines.map((_, i) => '第' + (i + 1) + '题答案').join('\n'),
      }).then(result => { if (!result.ok) finish({}) }).catch(() => finish({}))
    })
  }

  answer(token, body, from) {
    const pending = this.questions.get(token)
    const lines = body.split('\n').map(s => s.trim()).filter(Boolean)
    if (!pending || pending.to !== from || pending.questions.length !== lines.length) return false
    pending.finish(Object.fromEntries(pending.questions.map((q, i) => [q.id, { answers: [lines[i]] }])))
    return true
  }
}
