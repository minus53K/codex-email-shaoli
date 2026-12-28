/**
 * 「回复即指令」语义测试：回合结束通知/任务完成回执的回复线程绑定了
 * followupSessionId，一段不像命令的文字直接转发为该会话的新指示。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHash } from 'node:crypto'
import { MailboxLoop } from '../lib/mailbox.js'
import { applyBaseline } from '../lib/watermark.js'
import { DEFAULTS } from '../lib/config.js'
import { startFakeSmtp } from './_helpers.mjs'

const KEY = 'Replykey'
const b64 = (s) => Buffer.from(s, 'utf8').toString('base64')
const mail = (uid, from, bodyText, inReplyTo) => [
  `From: ${from}`, 'To: bot@qq.com', `Subject: re-${uid}`, `Message-ID: <r${uid}@qq.com>`,
  ...(inReplyTo ? [`In-Reply-To: <${inReplyTo}>`] : []),
  'Date: Sat, 12 Dec 2026 11:00:00 +0800',
  'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64', '',
  b64(bodyText), '',
].join('\r\n')

function ctxStub(calls) {
  return {
    workspaceRegistry: { list: () => [{ id: 'e411c1bc', title: 'minha', path: 'D:\\minha', sessionIds: ['session-aaaa1111'] }] },
    sessionController: {
      list: async () => ({ items: [{ sessionId: 'session-aaaa1111', title: '长任务', running: false, blank: false, agentAvailable: true, cwd: 'D:\\minha', updatedAt: Date.now() }] }),
      prompt: async (req) => { calls.push(req); return { accepted: true } },
      state: async () => ({ cursor: 7, running: false, active: true, queue: [], pendingInput: [] }),
      events: async () => ({ records: [], hasMore: false }),
    },
  }
}

function fakeImap(messages, uidNext) {
  return {
    connect: async () => {},
    getMailboxLock: async () => ({ release() {} }),
    status: async () => ({ uidNext: BigInt(uidNext), uidValidity: BigInt(9) }),
    search: async ({ uid }) => {
      const lo = Number(String(uid).split(':')[0])
      return messages.filter((m) => m.uid >= lo).map((m) => BigInt(m.uid))
    },
    fetchOne: async (uid) => ({ uid, source: Buffer.from(messages.find((m) => m.uid === uid).raw, 'latin1') }),
    logout: async () => {},
  }
}

async function runTick(messages, threads) {
  const smtp = await startFakeSmtp()
  try {
    const config = structuredClone(DEFAULTS)
    config.enabled = true
    config.imap.user = 'bot@qq.com'; config.imap.pass = 'x'
    config.smtp = { ...config.smtp, host: '127.0.0.1', port: smtp.port, secure: false, allowInsecure: true, user: 'bot@qq.com', pass: 'x', from: 'bot@qq.com' }
    config.operator.allowFrom = ['boss@qq.com']
    config.operator.keyHash = createHash('sha256').update(KEY).digest('hex')
    const state = { schemaVersion: 1, imap: {}, gate: { keyFails: 0 }, threads, tasks: {}, outbox: { minuteCount: 0 } }
    applyBaseline(state, { lastUid: 2, uidValidity: 9, now: Date.now() })
    const calls = []
    const mailbox = new MailboxLoop({
      ctx: ctxStub(calls), logger: { info() {}, warn() {} }, getState: () => state,
      loadConfigFresh: () => config, saveState: () => {}, startedAt: Date.now(),
      makeClient: () => fakeImap(messages, 4),
    })
    const result = await mailbox.tick()
    return { smtp, state, calls, result }
  } finally { smtp /* 交由用例关闭 */ }
}

test('回复通知线程的自然语言 → 转发为该会话的 send 指令', async () => {
  const messages = [{ uid: 3, raw: mail(3, 'boss@qq.com', `#k:${KEY}\n把结果导出成 CSV`, 'our-notify-1@qq.com') }]
  const threads = { 'our-notify-1@qq.com': { followupSessionId: 'session-aaaa1111', from: 'boss@qq.com' } }
  const { smtp, state, calls } = await runTick(messages, threads)
  try {
    assert.equal(calls.length, 1, '应触发一次 prompt')
    assert.equal(calls[0].sessionId, 'session-aaaa1111')
    assert.equal(calls[0].content[0].text, '把结果导出成 CSV')
    assert.match(calls[0].requestId, /^shaoli-[0-9a-f]{16}$/)
    assert.match(smtp.decode(0).body, /经回复线程转发/)
    const task = Object.values(state.tasks)[0]
    assert.equal(task.sessionId, 'session-aaaa1111')
    assert.equal(task.status, 'watching')
  } finally { await smtp.close() }
})

test('QQ 重写 Message-ID 场景：In-Reply-To 对不上，但主题里的 [sha-ref] 令牌续链成功', async () => {
  const messages = [{ uid: 3, raw: mail(3, 'boss@qq.com', `#k:${KEY}\n把结果导出成 CSV`) .replace('Subject: re-3', 'Subject: Re: [shaoli] send ✔ aaaa1111 完成 [sha-ref:abc123]') }]
  const threads = { abc123: { ref: 'abc123', followupSessionId: 'session-aaaa1111', from: 'boss@qq.com' } }
  const { smtp, calls } = await runTick(messages, threads)
  try {
    assert.equal(calls.length, 1, '令牌通道命中 → 照常转发为 send')
    assert.equal(calls[0].sessionId, 'session-aaaa1111')
  } finally { await smtp.close() }
})

test('同线程里的已知命令优先：log 不会被当成指令正文', async () => {
  const messages = [{ uid: 3, raw: mail(3, 'boss@qq.com', `#k:${KEY}\nlog aaaa1111`, 'our-notify-1@qq.com') }]
  const threads = { 'our-notify-1@qq.com': { followupSessionId: 'session-aaaa1111' } }
  const { smtp, calls, state } = await runTick(messages, threads)
  try {
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(calls.length, 0, 'log 不是 send，不该 prompt')
    assert.equal(Object.keys(state.tasks).length, 0)
  } finally { await smtp.close() }
})

test('无 followup 上下线的普通线程：未知文字仍走语法错误（不误当指令）', async () => {
  const messages = [{ uid: 3, raw: mail(3, 'boss@qq.com', `#k:${KEY}\n把结果导出成 CSV`, 'some-stranger-id@qq.com') }]
  const { smtp, calls } = await runTick(messages, {})
  try {
    assert.equal(calls.length, 0, '陌生线程不得注入会话')
    assert.match(smtp.decode(0).body, /不认识命令/)
  } finally { await smtp.close() }
})
