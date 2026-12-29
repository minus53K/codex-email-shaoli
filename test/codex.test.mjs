import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { DEFAULTS } from '../lib/config.js'
import { EMPTY_STATE } from '../lib/state.js'
import { Controller } from '../lib/controller.js'
import { AppServer } from '../lib/rpc.js'
import { TaskRunner } from '../lib/tasks.js'
import { MailboxLoop } from '../lib/mailbox.js'
import { buildMailTool } from '../lib/agentmail.js'
import { ApprovalRelay } from '../lib/approvals.js'
import { startFakeSmtp } from './_helpers.mjs'
import { restoreId } from '../lib/commands.js'
import { notifyDesktopTurns } from '../lib/desktop-notify.js'

class LocalServer extends AppServer {
  constructor(home, url) {
    super()
    this.home = home
    this.url = url
  }

  async start() {
    const config = {
      model_provider: 'fixture',
      'model_providers.fixture.name': 'Fixture',
      'model_providers.fixture.base_url': this.url,
      'model_providers.fixture.wire_api': 'responses',
      'model_providers.fixture.requires_openai_auth': false,
      'model_providers.fixture.supports_websockets': false,
    }
    const args = Object.entries(config).flatMap(([k, v]) => ['-c', k + '=' + JSON.stringify(v)])
    const proc = spawn('codex', ['app-server', '--stdio', ...args], {
      cwd: this.home, env: { ...process.env, CODEX_HOME: this.home },
      windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    })
    await this.initialize(proc)
    return 'test'
  }

  call(method, params, timeout) {
    if (method === 'turn/start') (this.turnEfforts ??= []).push(params.effort)
    if (params.modelProvider) params = { ...params, modelProvider: 'fixture' }
    return super.call(method, params, timeout)
  }
}

function responder(req, res) {
  req.resume()
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  const item = { type: 'message', id: 'msg_1', role: 'assistant', content: [{ type: 'output_text', text: '收到任务' }] }
  for (const event of [
    { type: 'response.created', response: { id: 'resp_1', status: 'in_progress' } },
    { type: 'response.output_item.added', item: { ...item, content: [] } },
    { type: 'response.output_text.delta', delta: '收到任务' },
    { type: 'response.output_item.done', item },
    { type: 'response.completed', response: { id: 'resp_1', status: 'completed', output: [item] } },
  ]) res.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n')
  res.end()
}

test('Codex：真实 App Server + 本地模型 + 模拟 QQ 邮箱，重启后回复续聊', { timeout: 25000 }, async t => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'shaoli-codex-')))
  const smtp = await startFakeSmtp()
  const endpoint = createServer(responder)
  endpoint.listen(0, '127.0.0.1')
  await once(endpoint, 'listening')
  const config = structuredClone(DEFAULTS)
  config.enabled = true
  config.codex.workspaces = [home]
  config.imap.user = 'bot@qq.com'
  config.imap.pass = 'x'
  Object.assign(config.smtp, { host: '127.0.0.1', port: smtp.port, secure: false,
    allowInsecure: true, user: 'bot@qq.com', pass: 'x' })
  config.operator.allowFrom = ['owner@example.com']
  config.operator.keyHash = createHash('sha256').update('testkey').digest('hex')
  const state = structuredClone(EMPTY_STATE)
  Object.assign(state.imap, { uidValidity: 12, lastUid: 14 })
  const deps = { getState: () => state, saveState() {}, loadConfig: () => config,
    loadConfigFresh: () => config, logger: { info() {}, warn: console.warn }, startedAt: Date.now() }
  const rpc = new LocalServer(home, 'http://127.0.0.1:' + endpoint.address().port + '/v1')
  t.after(async () => {
    const proc = rpc.proc
    rpc.close()
    if (proc && proc.exitCode === null && proc.signalCode === null) await once(proc, 'exit')
    endpoint.close()
    await smtp.close()
    rmSync(home, { recursive: true, force: true, maxRetries: 3 })
  })
  const controller = new Controller(deps, rpc)
  deps.ctx = controller.context()
  deps.tasks = new TaskRunner(deps)
  deps.mailTool = buildMailTool(deps)
  const ws = controller.workspaces()[0]
  async function receive(uid, subject, text) {
    const source = Buffer.from(['From: owner@example.com', 'To: bot@qq.com', 'Subject: ' + subject,
      'Message-ID: <' + uid + '@qq.com>', 'Content-Type: text/plain; charset=utf-8', '',
      '#k:testkey', text].join('\r\n'))
    deps.makeClient = () => ({
      connect: async () => {}, logout: async () => {},
      getMailboxLock: async () => ({ release() {} }),
      status: async () => ({ uidNext: uid + 1, uidValidity: 12 }),
      search: async (q, options) => { assert.equal(options.uid, true); return [uid] },
      fetchOne: async () => ({ source }),
    })
    const res = await new MailboxLoop(deps).tick()
    assert.ok(res.outcomes?.[0]?.task, JSON.stringify(res))
    await deps.tasks.drain()
    assert.ok(smtp.decode(smtp.received.length - 1).body.includes('收到任务'), smtp.decode(smtp.received.length - 1).body)
  }
  await receive(15, 'task', 'new ' + ws.id + ' 测试')
  assert.equal(smtp.received.length, 2)
  assert.match(smtp.decode(0).body, /中（medium）/)
  assert.match(smtp.decode(1).body, /中（medium）/)
  const [created] = Object.values(state.codex.sessions)
  await controller.releasing.get(created.threadId)
  assert.equal(controller.loaded.has(created.threadId), false)
  assert.ok(rpc.proc, '回合完成后取消线程订阅，收信进程继续运行')
  const ref = Object.keys(state.threads).findLast(key => /^[a-f0-9]{6}$/.test(key))
  const proc = rpc.proc
  rpc.close()
  await once(proc, 'exit')
  await receive(16, 'Re: task [sha-ref:' + ref + ']', '请继续')
  assert.deepEqual(rpc.turnEfforts, ['medium', 'medium'])
  assert.equal(smtp.received.length, 4)
  const [session] = Object.values(state.codex.sessions)
  assert.equal(Object.keys(state.codex.sessions).length, 1)
  const history = await controller.events({ address: session, maxMessages: 12 })
  assert.equal(history.records.filter(r => r.event.type === 'assistant/message').length, 2)
  assert.equal(Object.keys(state.codex.requests).length, 2)
})

test('审批只生效一次，回答绑定机主，附件仅从当前工作区发送', async t => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'shaoli-ctrl-')))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const config = structuredClone(DEFAULTS)
  config.enabled = true
  config.operator.allowFrom = ['owner@example.com']
  config.codex.workspaces = [home]
  const state = structuredClone(EMPTY_STATE)
  const sent = []
  const deps = { loadConfig: () => config, getState: () => state, saveState() {},
    reply: async data => { sent.push(data); return { ok: true } } }
  deps.mailTool = buildMailTool(deps)
  deps.relay = new ApprovalRelay(deps)
  const rpc = new AppServer()
  rpc.connect = async () => {}
  rpc.call = async () => ({ thread: { id: 'example' }, model: 'test' })
  const controller = new Controller(deps, rpc)
  const ws = controller.workspaces()[0]
  const session = await controller.create({ workspaceId: ws.id, sessionId: 'local' })
  controller.active.set(session.sessionId, { turnId: 'demo' })
  const params = { threadId: 'example', turnId: 'demo' }
  const approval = controller.request('item/commandExecution/requestApproval', { ...params, command: 'test' }, 1)
  const token = sent[0].text.match(/yes (\w+)/)[1]
  assert.ok(deps.relay.decide(token, true))
  assert.equal(deps.relay.decide(token, true), null)
  assert.deepEqual(await approval, { decision: 'accept' })
  const q = controller.request('item/tool/requestUserInput', { ...params, questions: [{ id: 'a', question: '确认？' }] })
  const code = sent[1].text.match(/answer (\w+)/)[1]
  assert.equal(controller.answer(code, '好', 'other@example.com'), false)
  assert.equal(controller.answer(code, '好', 'owner@example.com'), true)
  assert.deepEqual(await q, { answers: { a: { answers: ['好'] } } })
  const file = join(home, '结果.txt')
  writeFileSync(file, '答案')
  const tool = path => controller.request('item/tool/call', { ...params, tool: 'shaoli_sendmail',
    arguments: { subject: '结果', text: '请查收', attachments: [path] } })
  assert.equal((await tool(file)).success, true)
  assert.equal(sent[2].attachments[0].content.toString(), '答案')
  await assert.rejects(tool(process.execPath))
  assert.equal(restoreId('12345678', [{ sessionId: 'session-12345678a' }, { sessionId: 'session-12345678b' }]), null)
})

test('桌面占用时使用队列，按客户端消息编号认领结果并跳过邮件回合通知', async t => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'shaoli-desktop-')))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  const config = structuredClone(DEFAULTS)
  Object.assign(config, { enabled: true, awayMode: true })
  config.codex.workspaces = [folder]
  const state = { desktopNotifications: { since: 10, seen: {} } }
  const notified = []
  const deps = {
    loadConfig: () => config, getState: () => state, saveState() {}, logger: console,
    notifier: { async notifyDesktopTurn(_cfg, _session, turn) { notified.push(turn.id); return true } },
  }
  const rpc = new AppServer()
  rpc.connect = async () => {}
  const mail = { id: 'mail', completedAt: 11, status: 'completed', items: [
    { type: 'userMessage', clientId: 'shaoli-fixture' }, { type: 'agentMessage', text: '邮件结果' },
  ] }
  const desktop = { id: 'desktop', completedAt: 12, status: 'completed', items: [{ type: 'agentMessage', text: '桌面结果' }] }
  let queued
  rpc.call = async (method, params) => {
    if (method === 'thread/start') return { thread: { id: 'thread-test' } }
    if (method === 'thread/resume') throw new Error('thread thread-test already has an active writer')
    if (method === 'thread/queue/add') { queued = params; return {} }
    if (method === 'thread/turns/list') return { data: [desktop, mail] }
    assert.fail(method)
  }
  const controller = new Controller(deps, rpc)
  const session = await controller.create({ workspaceId: controller.workspaces()[0].id, sessionId: 'fixture' })
  controller.loaded.clear()
  const input = [{ type: 'text', text: '测试' }]
  assert.deepEqual(await controller.prompt({ sessionId: session.sessionId, requestId: 'shaoli-fixture', content: input }), { queued: true })
  assert.deepEqual(queued, { threadId: 'thread-test', input, clientUserMessageId: 'shaoli-fixture' })
  const result = await controller.wait({ afterSeq: 'shaoli-fixture', timeoutMs: 100 })
  assert.equal(result.output.records[0].event.data.content[0].text, '邮件结果')
  await notifyDesktopTurns(controller, deps)
  await notifyDesktopTurns(controller, deps)
  assert.deepEqual(notified, ['desktop'])
})
