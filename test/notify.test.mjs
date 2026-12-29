import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Notifier } from '../lib/notify.js'
import { renderTemplate } from '../lib/templates.js'
import { DEFAULTS } from '../lib/config.js'

/** 用户真实用过的 email-notify 模板——迁移兼容性就是这么守住的。 */
const USER_TEMPLATE = '工作区：{工作区}\n会话：{会话}\n状态：{状态}\n离开模式：{离开模式}\n时间：{时间}\n回合：第 {回合} 轮 · 用时 {用时}\n{详情}\n{最后回复}'

function harness({ awayMode = true, events, includeSubagents = false, bodyTemplate = '', gap = 0, listTitle } = {}) {
  const config = structuredClone(DEFAULTS)
  config.enabled = true
  config.awayMode = awayMode
  config.operator.allowFrom = ['boss@qq.com']
  Object.assign(config.notify, { events: events ?? { ...DEFAULTS.notify.events }, includeSubagents, bodyTemplate })
  config.limits.minIntervalSeconds = gap
  const state = { outbox: { minuteCount: 0 }, tasks: {} }
  const sent = []
  const handlers = {}
  const ctx = { on: (name, fn) => { handlers[name] = fn } }
  if (listTitle) ctx.sessionController = { list: async () => ({ items: [{ sessionId: 'session-ghost', running: false, blank: false, agentAvailable: true, cwd: 'D:\\ghost', updatedAt: Date.now(), projections: { values: { title: listTitle } } }] }) }
  const notifier = new Notifier({
    ctx, logger: { info() {}, warn() {} },
    getState: () => state, loadConfig: () => config, saveState: () => {},
    reply: async (opts) => { sent.push(opts); return { ok: true, messageId: 'n@x' } },
  })
  notifier.start()
  return { notifier, sent, state, handlers, config }
}

const session = {
  id: 'session-aaaa',
  header: { cwd: 'D:\\projects\\minha' },
  events: [
    { type: 'user/message', data: { content: [{ type: 'text', text: '帮我跑个长任务' }] } },
    { type: 'assistant/message', data: { turn: 3, message: { content: [{ type: 'text', text: '任务结果如下……' }] } } },
  ],
}
const turnEnd = { type: 'turn/end', time: Date.now(), data: { turn: 3, reason: { kind: 'completed' } } }

test('turn/end + 离开模式开 → 完成通知，含标题表与最后回复', async () => {
  const { handlers, sent } = harness()
  const startAt = Date.now() - 65_000
  handlers['session/event'](session, { type: 'session/title', data: { title: '长任务' } })
  handlers['session/event'](session, { type: 'turn/start', time: startAt, data: { turn: 3 } })
  handlers['session/event'](session, { ...turnEnd, time: startAt + 65_000 })
  await new Promise((r) => setImmediate(r))
  assert.equal(sent.length, 1)
  assert.match(sent[0].subject, /✅ 长任务 · 已完成/)
  assert.match(sent[0].text, /任务结果如下/)
  assert.match(sent[0].text, /minha/, '工作区取路径末段')
  assert.match(sent[0].text, /1 分 5 秒/, 'turn/start→turn/end 的用时')
})

test('离开模式关 → 一封不发（与 email-notify 总闸语义一致）', async () => {
  const { handlers, sent } = harness({ awayMode: false })
  handlers['session/event'](session, turnEnd)
  await new Promise((r) => setImmediate(r))
  assert.equal(sent.length, 0)
})

test('同回合重复事件被 claim 吃掉；子会话默认静默', async () => {
  const { handlers, sent } = harness()
  handlers['session/event'](session, turnEnd)
  handlers['session/event'](session, turnEnd)
  await new Promise((r) => setImmediate(r))
  assert.equal(sent.length, 1)
  const sub = { ...session, id: 'session-sub', header: { cwd: 'x', parentSession: 'session-aaaa' } }
  handlers['session/event'](sub, { ...turnEnd, data: { turn: 9, reason: { kind: 'completed' } } })
  await new Promise((r) => setImmediate(r))
  assert.equal(sent.length, 1, '子会话通知默认不发')
})

test('approval/asked → 🔐 授权通知；事件开关可关', async () => {
  const { handlers, sent } = harness()
  handlers['session/event'](session, { type: 'approval/asked', time: Date.now(), data: { id: 'rq1', toolName: 'pwsh', reason: '需要管理员权限' } })
  await new Promise((r) => setImmediate(r))
  assert.equal(sent.length, 1)
  assert.match(sent[0].subject, /🔐.*需要你授权/)
  assert.match(sent[0].text, /工具：pwsh/)
  assert.match(sent[0].text, /需要管理员权限/)

  const h2 = harness({ events: { turnEnd: true, approval: false, question: true } })
  h2.handlers['session/event'](session, { type: 'approval/asked', time: Date.now(), data: { id: 'rq9', toolName: 'pwsh' } })
  await new Promise((r) => setImmediate(r))
  assert.equal(h2.sent.length, 0, 'approval 开关关闭后静默')
})

test('ask_user_question 走 pre-execute 观察，且永远原样 next()', async () => {
  const { handlers, sent } = harness()
  let nextCalled = 0
  const exec = { name: 'ask_user_question', callId: 'c1', agent: { session },
    arguments: { questions: [{ header: '选方案', question: '用 A 还是 B？', options: ['A：稳', 'B：快'] }] } }
  const out = handlers['tools/pre-execute'](exec, () => { nextCalled += 1; return 'passthrough' })
  assert.equal(out, 'passthrough', '绝不改变门禁决策')
  await new Promise((r) => setImmediate(r))
  assert.equal(sent.length, 1)
  assert.match(sent[0].subject, /❓/)
  assert.match(sent[0].text, /选方案：用 A 还是 B？/)
  assert.match(sent[0].text, /🔘 A：稳/)
  // 无关工具也必须直通
  assert.equal(handlers['tools/pre-execute']({ name: 'pwsh' }, () => { nextCalled += 1; return 'x' }), 'x')
  assert.equal(nextCalled, 2)
})

test('迁移兼容：email-notify 的自定义模板在少鵹里渲染同形', async () => {
  const { handlers, sent } = harness({ bodyTemplate: USER_TEMPLATE })
  handlers['session/event'](session, { type: 'session/title', data: { title: '长任务' } })
  handlers['session/event'](session, turnEnd)
  await new Promise((r) => setImmediate(r))
  const body = sent[0].text
  assert.match(body, /工作区：D:\\projects\\minha/)
  assert.match(body, /会话：长任务/)
  assert.match(body, /状态：已完成/)
  assert.match(body, /离开模式：开/)
  assert.match(body, /回合：第 3 轮/)
  assert.match(body, /任务结果如下/)
  assert.doesNotMatch(body, /\{[^}]+\}/, '不留生占位符')
})

test('内置默认即详细档：完成信含工作区全路径/提问摘录/回窗口地址/别名兼容', async () => {
  const { handlers, sent } = harness()
  handlers['session/event'](session, { type: 'session/title', data: { title: '长任务' } })
  handlers['session/event'](session, { type: 'turn/start', time: Date.now() - 5_000, data: { turn: 3 } })
  handlers['session/event'](session, turnEnd)
  await new Promise((r) => setImmediate(r))
  const body = sent[0].text
  assert.match(body, /工作区：D:\\projects\\minha/, '全路径')
  assert.match(body, /会话：长任务/)
  assert.match(body, /状态：已完成 · 会话 .+ · 用时/)
  assert.match(body, /#k:你的任务口令/)
  assert.match(body, /本轮提问：帮我跑个长任务/)
  assert.match(body, /最后回复：任务结果如下/)
  assert.match(body, /回窗口：http:\/\/127\.0\.0\.1:17361/)
  assert.match(body, /离开模式：开/)
  // 旧插件别名 {结果}/{目录} 与未知占位符处理
  assert.match(renderTemplate('{结果}·{目录}·{会化}', { 状态: '出错', 工作区: 'D:\\x' }), /出错·D:\\x·/)
})

test('标题兜底：事件里没有 session/title 时，从 list 投影拿侧栏名（"未命名会话"病根回归）', async () => {
  const { handlers, sent } = harness({ listTitle: '来自投影的名字' })
  const ghost = { id: 'session-ghost', header: { cwd: 'D:\\ghost' } } // 无 title 事件、无 events 数组
  handlers['session/event'](ghost, { type: 'turn/end', time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } } })
  await new Promise((r) => setTimeout(r, 50))
  assert.equal(sent.length, 1)
  assert.match(sent[0].text, /💬 会话：来自投影的名字/)
  assert.match(sent[0].subject, /来自投影的名字/, '主题同样吃到投影标题')
})

test('生产形状回归：session 没有 events 数组时，摘录从事件流快照取（"本轮提问为空"的病根）', async () => {
  const { handlers, sent } = harness()
  const bare = { id: 'session-bare', header: { cwd: 'D:\\only' } } // 真实宿主对象没给我们可扫的 events 数组
  handlers['session/event'](bare, { type: 'session/title', data: { title: '裸对象会话' } })
  handlers['session/event'](bare, { type: 'user/message', time: Date.now() - 60_000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Hello?' }] } })
  handlers['session/event'](bare, { type: 'turn/start', time: Date.now() - 59_000, data: { turn: 1 } })
  handlers['session/event'](bare, { type: 'assistant/message', time: Date.now() - 30_000, data: { turn: 1, message: { content: [{ type: 'text', text: '你好！有什么可以帮你？' }] } } })
  handlers['session/event'](bare, { type: 'turn/end', time: Date.now() - 29_000, data: { turn: 1, reason: { kind: 'completed' } } })
  await new Promise((r) => setImmediate(r))
  assert.equal(sent.length, 1)
  assert.match(sent[0].text, /本轮提问：Hello\?/)
  assert.match(sent[0].text, /最后回复：你好！/)
})

test('无任何摘录来源时：整行消失，不留"本轮提问："标签残骸', async () => {
  const { handlers, sent } = harness()
  const bare = { id: 'session-cold', header: { cwd: 'D:\\x' } }
  handlers['session/event'](bare, { type: 'turn/end', time: Date.now(), data: { turn: 7, reason: { kind: 'completed' } } })
  await new Promise((r) => setImmediate(r))
  assert.equal(sent.length, 1)
  assert.doesNotMatch(sent[0].text, /本轮提问|最后回复/, '空值行被 tidyText 收掉')
  assert.match(sent[0].text, /状态：已完成 · 会话 .+ · 用时/)
})

test('renderTemplate + tidyText 两段管线：空变量塌陷不留孤行', async () => {
  const { tidyText } = await import('../lib/templates.js')
  assert.equal(tidyText(renderTemplate('a{详情}\nb\n{最后回复}', { 详情: '', 最后回复: '' })), 'a\nb')
  assert.equal(tidyText(renderTemplate('行1\n\n{详情}\n\n行2', {})), '行1\n\n行2')
})
