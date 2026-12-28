/**
 * 端到端流水线测试：一次 tick 走完整链路（IMAP 假客户端 → 水位 → 拉正文 →
 * 剥引用/口令 → 门禁四级 → 命令执行 → SMTP 回信）。
 * source 用 Buffer、status 用 BigInt——都是真机实测形状，离线测试必须照抄现实。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHash } from 'node:crypto'
import { MailboxLoop } from '../lib/mailbox.js'
import { TaskRunner } from '../lib/tasks.js'
import { applyBaseline } from '../lib/watermark.js'
import { DEFAULTS } from '../lib/config.js'
import { startFakeSmtp } from './_helpers.mjs'

const KEY = 'E2Ekey'
const b64 = (s) => Buffer.from(s, 'utf8').toString('base64')
// 注意：header 与 body 之间的空行是 RFC822 硬性结构，绝不能被 filter 吃掉（本测试第一版就栽在这）。
const mail = (uid, from, bodyText, extra = null) => [
  `From: ${from}`, 'To: bot@qq.com', `Subject: e2e-${uid}`, `Message-ID: <e${uid}@qq.com>`,
  'Date: Thu, 11 Dec 2026 15:00:00 +0800', extra,
  'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64', '',
  b64(bodyText), '',
].filter((line) => line !== null && line !== undefined).join('\r\n')

function fakeImap(messages, uidNext) {
  return {
    connect: async () => {},
    getMailboxLock: async () => ({ release() {} }),
    status: async () => ({ uidNext: BigInt(uidNext), uidValidity: BigInt(9) }),
    search: async ({ uid }) => {
      const lo = Number(String(uid).split(':')[0])
      // 真实 IMAP：UID SEARCH 3:* 返回 UID >= 3
      return messages.filter((m) => m.uid >= lo).map((m) => BigInt(m.uid))
    },
    fetchOne: async (uid) => ({ uid, source: Buffer.from(messages.find((m) => m.uid === uid).raw, 'latin1') }),
    logout: async () => {},
  }
}

const stubCtx = {
  workspaceRegistry: {
    list: () => [{ id: 'e411c1bc-f211', title: 'minha', path: 'D:\\minha', sessionIds: ['session-aaaa1111-1'] }],
  },
  sessionController: {
    list: async () => ({ items: [{ sessionId: 'session-aaaa1111-1', running: true, blank: false, agentAvailable: true, cwd: 'D:\\minha', updatedAt: Date.now(), projections: { values: { title: '重构登录' } } }] }),
    events: async () => ({ records: [], hasMore: false }),
    create: async (req) => ({ sessionId: req.sessionId }),
    prompt: async () => ({ accepted: true }),
    state: async () => ({ cursor: 7, running: true, active: true, queue: [], pendingInput: [] }),
  },
}

test('一次 tick 全链路：执行、忽略、拒绝、语法指引四路各得其所', async () => {
  const smtp = await startFakeSmtp()
  try {
    const config = structuredClone(DEFAULTS)
    config.enabled = true
    config.imap.user = 'bot@qq.com'; config.imap.pass = 'x'
    config.smtp = { ...config.smtp, host: '127.0.0.1', port: smtp.port, secure: false, allowInsecure: true, user: 'bot@qq.com', pass: 'x', from: 'bot@qq.com' }
    config.operator.allowFrom = ['boss@qq.com']
    config.operator.keyHash = createHash('sha256').update(KEY).digest('hex')

    const messages = [
      { uid: 3, raw: mail(3, 'boss@qq.com', `#k:${KEY}\nws`) },
      { uid: 4, raw: mail(4, 'bot@qq.com', `#k:${KEY}\nws`, 'X-Dsh-Shaoli: 1') },
      { uid: 5, raw: mail(5, 'random@spammer.com', '免费彩票') },
      { uid: 6, raw: mail(6, 'boss@qq.com', '#k:WRONGKEY\nls minha') },
      { uid: 7, raw: mail(7, 'boss@qq.com', `#k:${KEY}\nlst minha\n\n---- 原始邮件 ----\n旧的别管`) },
    ]
    const state = { schemaVersion: 1, imap: {}, gate: { keyFails: 0 }, threads: {}, tasks: {}, outbox: { lastSentAt: null, minuteCount: 0, minuteSince: null } }
    applyBaseline(state, { lastUid: 2, uidValidity: 9, now: Date.now() })

    const mailbox = new MailboxLoop({
      ctx: stubCtx,
      logger: { info() {}, warn() {} },
      getState: () => state,
      loadConfigFresh: () => config,
      saveState: () => {},
      startedAt: Date.now() - 60_000,
      makeClient: () => fakeImap(messages, 8),
    })

    const result = await mailbox.tick()
    assert.equal(result.processed, 5, '五封都该走一遍')
    assert.equal(state.imap.lastUid, 7, '水位推到最新')
    assert.equal(state.imap.uidValidity, 9, 'BigInt 已在边界 Number 化')

    assert.equal(smtp.received.length, 3, '只回三封：执行✔、拒绝口令、语法指引；自信与野邮件静默')
    const r0 = smtp.decode(0)
    assert.match(r0.headers, /In-Reply-To: <e3@qq\.com>/)
    assert.match(r0.headers, /X-Dsh-Shaoli: 1/)
    assert.match(r0.body, /minha/, 'ws 回信含工作区名')
    const r1 = smtp.decode(1)
    assert.match(r1.body, /口令不对/)
    assert.match(r1.headers, /In-Reply-To: <e6@qq\.com>/)
    assert.equal(state.gate.keyFails, 0, '错口令计入后被随后的合法口令清零（失败只在连续时累积）')
    const r2 = smtp.decode(2)
    assert.match(r2.body, /不认识命令/, '错命令给语法指引')
    assert.match(r2.body, /可用：help/, '指引只给一行命令清单')
    assert.doesNotMatch(r2.body, /旧的别管/, '引用历史不进指令文本')

    assert.equal(Object.keys(state.threads).length, 6, '3 次发送 × 双键登记（ref + messageId）')
    assert.equal(state.imap.lastTick.action, 'process', 'tick 自诊断已落账')
  } finally {
    await smtp.close()
  }
})

test('P3 全流程：new 邮件 → ack 先行 → 监视 idle → 完成回信', async () => {
  const smtp = await startFakeSmtp()
  try {
    const config = structuredClone(DEFAULTS)
    config.enabled = true
    config.imap.user = 'bot@qq.com'; config.imap.pass = 'x'
    config.smtp = { ...config.smtp, host: '127.0.0.1', port: smtp.port, secure: false, allowInsecure: true, user: 'bot@qq.com', pass: 'x', from: 'bot@qq.com' }
    config.operator.allowFrom = ['boss@qq.com']
    config.operator.keyHash = createHash('sha256').update(KEY).digest('hex')

    const messages = [{ uid: 3, raw: mail(3, 'boss@qq.com', `#k:${KEY}\nnew minha 写周报\n带上本周数据`) }]
    const state = { schemaVersion: 1, imap: {}, gate: { keyFails: 0 }, threads: {}, tasks: {}, outbox: { lastSentAt: null, minuteCount: 0, minuteSince: null } }
    applyBaseline(state, { lastUid: 2, uidValidity: 9, now: Date.now() })

    const runner = new TaskRunner({
      ctx: stubCtx, logger: { info() {}, warn() {} }, getState: () => state,
      loadConfig: () => config, saveState: () => {},
      wait: async () => ({ reason: 'idle', state: { cursor: 12, pendingInput: [] }, output: { records: [{ type: 'event', event: { type: 'assistant/message', seq: 12, time: Date.now(), data: { message: { content: [{ type: 'text', text: '周报初稿：本周完成 A/B/C' }] } } } }], truncated: false } }),
      state: async () => ({ running: false, active: true, queue: [], cursor: 12, pendingInput: [] }),
    })
    const mailbox = new MailboxLoop({
      ctx: stubCtx, logger: { info() {}, warn() {} }, getState: () => state,
      loadConfigFresh: () => config, saveState: () => {}, startedAt: Date.now(),
      tasks: runner, makeClient: () => fakeImap(messages, 4),
    })

    await mailbox.tick()
    assert.equal(smtp.received.length, 1, '先只有一封 ack')
    assert.match(smtp.decode(0).body, /已建会话并排队/)
    const task = Object.values(state.tasks)[0]
    assert.equal(task.status, 'watching')
    assert.equal(task.afterSeq, 7, '游标捕获自 state()')

    await runner.drain()
    assert.equal(smtp.received.length, 2, '监视结束后补上完成信')
    assert.match(smtp.decode(1).body, /周报初稿/)
    assert.equal(Object.values(state.tasks)[0].status, 'done')
  } finally {
    await smtp.close()
  }
})

test('门禁锁定后：合法口令也先吃闭门羹', async () => {
  const smtp = await startFakeSmtp()
  try {
    const config = structuredClone(DEFAULTS)
    config.enabled = true
    config.imap.user = 'bot@qq.com'; config.imap.pass = 'x'
    config.smtp = { ...config.smtp, host: '127.0.0.1', port: smtp.port, secure: false, allowInsecure: true, user: 'bot@qq.com', pass: 'x', from: 'bot@qq.com' }
    config.operator.allowFrom = ['boss@qq.com']
    config.operator.keyHash = createHash('sha256').update(KEY).digest('hex')

    const messages = [{ uid: 3, raw: mail(3, 'boss@qq.com', `#k:${KEY}\nws`) }]
    const state = { schemaVersion: 1, imap: {}, gate: { keyFails: 0, lockedUntil: Date.now() + 60_000 }, threads: {}, tasks: {}, outbox: { lastSentAt: null, minuteCount: 0, minuteSince: null } }
    applyBaseline(state, { lastUid: 2, uidValidity: 9, now: Date.now() })
    const mailbox = new MailboxLoop({
      ctx: stubCtx, logger: { info() {}, warn() {} }, getState: () => state,
      loadConfigFresh: () => config, saveState: () => {}, startedAt: Date.now(),
      makeClient: () => fakeImap(messages, 4),
    })
    await mailbox.tick()
    assert.equal(smtp.received.length, 1)
    assert.match(smtp.decode(0).body, /锁定/)
  } finally {
    await smtp.close()
  }
})
