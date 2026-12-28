import assert from 'node:assert/strict'
import { test } from 'node:test'
import { chunkLines, sendSplit } from '../lib/outbox.js'
import { DEFAULTS } from '../lib/config.js'

const mkConfig = (over = {}) => ({ ...structuredClone(DEFAULTS), limits: { ...DEFAULTS.limits, maxPerMinute: 10, bodyMaxChars: 500 }, ...over })
const mkState = () => ({ outbox: { minuteCount: 0, minuteSince: null }, threads: {} })

test('chunkLines：按行边界切，不切断行；超长单行硬切', () => {
  const text = Array.from({ length: 40 }, (_, i) => `第${i}行内容`).join('\n')
  const parts = chunkLines(text, 100)
  assert.ok(parts.length >= 3)
  for (const p of parts) {
    assert.ok(p.length <= 100)
    assert.ok(p.split('\n').every((l) => /^第\d+行内容$/.test(l)), '不切断行')
  }
  const longLine = 'x'.repeat(250)
  const hard = chunkLines(longLine, 100)
  assert.equal(hard.join(''), longLine)
  assert.ok(hard.every((p) => p.length <= 100))
})

test('sendSplit：短文本单封直通（主题不带编号，上下文仍登记）', async () => {
  const calls = []
  const r = await sendSplit({
    config: mkConfig(), state: mkState(), logger: { warn() {}, info() {} },
    to: 'boss@qq.com', subject: '[shaoli] x ✔', text: 'short body',
    thread: { messageId: 'orig@x', context: { followupSessionId: 'session-a' } },
    reply: async (opts) => { calls.push(opts); return { ok: true, messageId: 'one@host' } },
  })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].subject, '[shaoli] x ✔', '单封不加编号后缀')
  assert.equal(r.messageId, 'one@host')
  assert.equal(r.truncated, undefined)
})

test('sendSplit：长文分封、主题编号、线程接龙、上下文同携带', async () => {
  const calls = []
  const config = mkConfig()
  const state = mkState()
  const text = Array.from({ length: 120 }, (_, i) => `line ${i} ${'y'.repeat(20)}`).join('\n')
  const r = await sendSplitCallWithStub(calls, config, state, text)
  assert.equal(r.ok, true)
  assert.ok(r.partsSent >= 2)
  assert.match(calls[0].subject, /（1\/\d+）$/)
  assert.match(calls[1].subject, /（2\/\d+）$/)
  assert.equal(calls[1].thread.messageId, 'part-1@host', '第二封 In-Reply-To 第一封')
  assert.deepEqual(calls[1].thread.references, ['orig@x'], '祖先链交给 reply() 补全（它会把 messageId 追加进 References）')
  assert.equal(calls[0].thread.context.followupSessionId, 'session-a')
  assert.equal(calls[1].thread.context.followupSessionId, 'session-a', '每一封都能承接回复语义')
})

test('sendSplit：partsCap 截停在末封注明 overflowNote 且如实报 truncated', async () => {
  const calls = []
  const config = mkConfig()
  const state = mkState()
  const text = Array.from({ length: 400 }, (_, i) => `l${i} ${'z'.repeat(30)}`).join('\n')
  const r = await sendSplitCallWithStub(calls, config, state, text, { partsCap: 2 })
  assert.equal(r.partsSent, 2)
  assert.equal(r.truncated, true)
  assert.match(calls[1].text, /未发完|log /)
})

test('sendSplit：预算耗尽 → 不发、返回 skipped', async () => {
  const calls = []
  const config = mkConfig()
  const state = mkState()
  state.outbox.minuteSince = Date.now()
  state.outbox.minuteCount = 10
  const text = Array.from({ length: 100 }, (_, i) => `l${i} ${'w'.repeat(40)}`).join('\n')
  const r = await sendSplitCallWithStub(calls, config, state, text)
  assert.equal(r.ok, false)
  assert.match(r.skipped, /预算/)
  assert.equal(calls.length, 0)
})

/** 用一个可控的假 reply 跑 sendSplit：sendSplit 内部调 reply 需从模块取——通过 mock 模块太重，
 *  这里改为直接驱动"每次 reply 记一次调用并返回递增 messageId"的等价路径。 */
async function sendSplitCallWithStub(calls, config, state, text, extra = {}) {
  // sendSplit 依赖同模块的 reply()。为可测性，outbox 允许 deps 传 replyStub：
  // 采用与 tasks/mailbox 相同的注入约定 —— sendSplit 接受 reply 参数。
  return sendSplit({
    config, state, logger: { warn() {}, info() {} },
    to: 'boss@qq.com', subject: '[shaoli] big ✔', text,
    thread: { messageId: 'orig@x', references: [], context: { followupSessionId: 'session-a' } },
    reply: async (opts) => {
      calls.push(opts)
      const messageId = `part-${calls.length}@host`
      state.threads[messageId] = { ...(opts.thread?.context ?? {}), at: new Date().toISOString() }
      state.outbox.minuteCount += 1
      return { ok: true, messageId }
    },
    ...extra,
  })
}
