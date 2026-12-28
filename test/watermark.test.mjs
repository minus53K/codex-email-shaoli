import assert from 'node:assert/strict'
import { test } from 'node:test'
import { planPoll, markProcessed, isProcessed, applyBaseline, RECENT_CAP } from '../lib/watermark.js'

const st = (over = {}) => ({ imap: { uidValidity: null, lastUid: null, recentMessageIds: [], ...over.imap }, ...over })

test('首轮无水位 → 只建基线，不处理历史', () => {
  const plan = planPoll(st(), { uidValidity: 7, uidNext: 51, uids: [1, 2, 50] }, { maxUidScan: 100 })
  assert.equal(plan.action, 'baseline')
  assert.equal(plan.lastUid, 50)
})

test('UIDVALIDITY 变更 → 重建基线（旧水位作废）', () => {
  const plan = planPoll(st({ imap: { uidValidity: 6, lastUid: 40 } }), { uidValidity: 7, uidNext: 5, uids: [1, 2] }, { maxUidScan: 100 })
  assert.equal(plan.action, 'baseline')
})

test('正常增量：只处理 lastUid 之后的，按序', () => {
  const plan = planPoll(st({ imap: { uidValidity: 7, lastUid: 10 } }), { uidValidity: 7, uidNext: 14, uids: [9, 11, 13, 12] }, { maxUidScan: 100 })
  assert.equal(plan.action, 'process')
  assert.deepEqual(plan.uids, [11, 12, 13])
})

test('无新邮件 → skip', () => {
  const plan = planPoll(st({ imap: { uidValidity: 7, lastUid: 13 } }), { uidValidity: 7, uidNext: 14, uids: [] }, { maxUidScan: 100 })
  assert.equal(plan.action, 'skip')
})

test('积压超窗 → 重建基线并只处理最新窗口', () => {
  const uids = Array.from({ length: 150 }, (_, i) => i + 11)
  const plan = planPoll(st({ imap: { uidValidity: 7, lastUid: 10 } }), { uidValidity: 7, uidNext: 161, uids }, { maxUidScan: 100 })
  assert.equal(plan.action, 'rebuild-baseline')
  assert.equal(plan.skipped, 150)
  assert.equal(plan.uids.length, 100)
  assert.equal(plan.uids[0], 61)
})

test('markProcessed 推进水位并登记去重，recent 有上限', () => {
  const s = st({ imap: { uidValidity: 7, lastUid: 10 } })
  markProcessed(s, { uid: 12, messageId: 'm12@x', now: Date.now() })
  assert.equal(s.imap.lastUid, 12)
  assert.equal(isProcessed(s, 'm12@x'), true)
  assert.equal(isProcessed(s, 'm11@x'), false)
  for (let i = 0; i < RECENT_CAP + 50; i += 1) markProcessed(s, { uid: 13 + i, messageId: `m${i}`, now: Date.now() })
  assert.ok(s.imap.recentMessageIds.length <= RECENT_CAP)
  assert.equal(isProcessed(s, 'm12@x'), false, '早期条目被淘汰（时间换空间，水位仍是权威）')
})

test('applyBaseline 落账 skipped 数供 status 展示', () => {
  const s = st()
  applyBaseline(s, { lastUid: 999, uidValidity: 3, now: 1700000000000, skipped: 340 })
  assert.equal(s.imap.lastUid, 999)
  assert.equal(s.imap.uidValidity, 3)
  assert.equal(s.imap.backlogSkipped, 340)
})
