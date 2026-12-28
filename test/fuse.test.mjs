import assert from 'node:assert/strict'
import { test } from 'node:test'
import { MailboxLoop } from '../lib/mailbox.js'
import { DEFAULTS } from '../lib/config.js'

test('tick 保险丝：connect 挂死 → 超时弃轮、关连接、quickRetry 置真、链路解锁', async () => {
  const config = structuredClone(DEFAULTS)
  config.enabled = true
  config.imap.user = 'bot@qq.com'
  config.imap.pass = 'x'
  const state = { imap: { lastUid: 1, recentMessageIds: [] }, outbox: { minuteCount: 0, minuteSince: null }, threads: {}, gate: {}, tasks: {} }
  let hung = null
  const fakeClient = {
    connect: () => new Promise((_, reject) => { hung = reject }),
    // 真 ImapFlow 的 close() 会让挂死的 connect 立刻以错误落空
    close: () => hung?.(new Error('connection closed')),
    logout: async () => {},
  }
  const mailbox = new MailboxLoop({
    ctx: {},
    logger: { info() {}, warn() {} },
    getState: () => state,
    loadConfigFresh: () => config,
    saveState: () => {},
    startedAt: Date.now(),
    makeClient: () => fakeClient,
    tickTimeoutMs: 150, // 测试用短熔断（生产 180s）
  })
  const t0 = Date.now()
  const r = await mailbox.tick()
  assert.equal(r.error, 'tick-timeout')
  assert.ok(Date.now() - t0 >= 140, '确实等到熔断点')
  assert.ok(Date.now() - t0 < 1500, '没有拖死测试')
  assert.equal(mailbox.quickRetry, true, '醒后快速重试标志')
  assert.ok(mailbox.consecutiveFailures >= 1, '熔断计一次；僵尸轮解挂后落错会再补一次（同故障双计可接受）')
  assert.match(state.imap.lastTick.error, /熔断/)
  // 挂死连接被 close 唤醒后，内部 #tickOnce 的 finally 要跑完（inFlight 释放）
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal(mailbox.inFlight, false, '僵尸轮已自行收线，链路可续')
  // 下一轮能正常进场（假件恒挂 → 第二轮同样在熔断点返回，而非被 inFlight 挡成 skipped）
  const r2 = await mailbox.tick()
  assert.equal(r2.error, 'tick-timeout', '链路已解锁，第二轮照常进场')
}, { timeout: 20_000 })

test('正常轮不受保险丝影响：短活 tick 原样完成', async () => {
  const config = structuredClone(DEFAULTS)
  config.enabled = true
  config.imap.user = 'bot@qq.com'; config.imap.pass = 'x'
  const state = { imap: { lastUid: 9, uidValidity: 1, baselineAt: '2026-01-01T00:00:00Z', recentMessageIds: [] }, outbox: {}, threads: {}, gate: {}, tasks: {} }
  const fakeClient = {
    connect: async () => {},
    getMailboxLock: async () => ({ release() {} }),
    status: async () => ({ uidNext: 10, uidValidity: 1 }),
    search: async () => [],
    logout: async () => {},
  }
  const mailbox = new MailboxLoop({
    ctx: {}, logger: { info() {}, warn() {} }, getState: () => state,
    loadConfigFresh: () => config, saveState: () => {}, startedAt: Date.now(),
    makeClient: () => fakeClient, tickTimeoutMs: 2000,
  })
  const r = await mailbox.tick()
  assert.equal(r.processed, 0, '水位即最新 → skip 轮正常返回')
  assert.equal(mailbox.quickRetry, false)
  assert.equal(state.imap.lastTick.action, 'skip')
})
