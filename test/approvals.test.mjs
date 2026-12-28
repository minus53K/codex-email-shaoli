import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ApprovalRelay } from '../lib/approvals.js'
import { DEFAULTS } from '../lib/config.js'

const quiet = { info() {}, warn() {} }
const reqStub = (over = {}) => ({
  agent: { session: { id: 'session-aaaa1111', header: { cwd: 'D:\\proj\\minha' } } },
  toolName: 'pwsh',
  reason: '需要管理员权限',
  signal: new AbortController().signal,
  ...over,
})

function harness({ approvals = {}, enabled = true, allowWorkspaces = [] } = {}) {
  const config = structuredClone(DEFAULTS)
  config.enabled = enabled
  config.operator.allowFrom = ['boss@qq.com']
  Object.assign(config.exec.approvals, { enabled: true }, approvals)
  config.exec.allowWorkspaces = allowWorkspaces
  const state = { outbox: {}, tasks: {} }
  const sent = []
  const handlers = {}
  const ctx = { on: (name, fn) => { handlers[name] = fn } }
  const relay = new ApprovalRelay({
    ctx, logger: quiet, getState: () => state,
    loadConfig: () => config, saveState: () => {},
    reply: async (o) => { sent.push(o); return { ok: true, messageId: 'ap@x' } },
  })
  relay.start()
  return { relay, sent, state, handlers, config }
}

const tokenOf = (sent) => {
  const m = sent[0].text.match(/yes ([0-9a-f]{16})/)
  if (!m) throw new Error('批复邮件里没有 yes 令牌：' + sent[0].text)
  return m[1]
}

test('未启用 / 无会话：直接透传界面，不发任何邮件', async () => {
  const off = harness({ approvals: { enabled: false } })
  const r1 = await off.handlers['approval/request'](reqStub(), async () => 'allowed-once')
  assert.equal(r1, 'allowed-once')
  assert.equal(off.sent.length, 0)
})

test('邮件先答 yes → allowed-once，审计落账；令牌随即作废', async () => {
  const { relay, sent, state } = harness()
  let uiAnswered = false
  const p = relay.route(reqStub(), async () => { await new Promise(r => setTimeout(r, 5_000)); uiAnswered = true; return 'rejected' })
  await new Promise(r => setImmediate(r))
  assert.equal(sent.length, 1)
  assert.match(sent[0].subject, /🔐 等你批复 · pwsh/)
  assert.match(sent[0].text, /需要管理员权限/)
  assert.match(sent[0].text, /▶ 速用/)
  assert.doesNotMatch(sent[0].text, /danger-full-access/, '只提供本次授权')
  const token = tokenOf(sent)
  const hit = relay.decide(token, true)
  assert.equal(hit.sessionId, 'session-aaaa1111')
  const outcome = await p
  assert.equal(outcome, 'allowed-once')
  assert.equal(uiAnswered, false, '邮件赢后不依赖界面结果')
  assert.equal(relay.decide(token, true), null, '一次性：重复批复无效')
  assert.equal(state.approvals.at(-1).outcome, 'allowed-once')
})

test('no → rejected；界面先答 → 令牌作废并如实报"已处理"', async () => {
  const no = harness()
  const p = no.relay.route(reqStub(), () => new Promise(() => {}))
  await new Promise(r => setImmediate(r))
  const t = tokenOf(no.sent)
  no.relay.decide(t, false)
  assert.equal(await p, 'rejected')

  const uiFirst = harness()
  const p2 = uiFirst.relay.route(reqStub(), async () => 'cancelled')
  const o2 = await p2
  assert.equal(o2, 'cancelled')
  const t2 = tokenOf(uiFirst.sent)
  assert.equal(uiFirst.relay.decide(t2, true), null, '界面答过后令牌即失效')
})

test('signal 撤回 → 中继弃权，交还界面裁决', async () => {
  const { relay } = harness()
  const ac = new AbortController()
  const p = relay.route(reqStub({ signal: ac.signal }), async () => 'allowed-once')
  await new Promise(r => setImmediate(r))
  ac.abort()
  assert.equal(await p, 'allowed-once')
})

test('claimedFor：30 秒窗口内 notify 应抑制重复提醒', async () => {
  const { relay } = harness()
  const p = relay.route(reqStub(), () => new Promise(() => {}))
  void p
  await new Promise(r => setImmediate(r))
  assert.equal(relay.claimedFor('session-aaaa1111'), true)
  assert.equal(relay.claimedFor('session-other'), false)
  relay.stop()
})

test('工作区白名单外的会话：不拦截审批（透传界面）', async () => {
  const { relay, sent } = harness({ allowWorkspaces: ['onlyother'] })
  const r = await relay.route(reqStub(), async () => 'rejected')
  assert.equal(r, 'rejected')
  assert.equal(sent.length, 0)
})
