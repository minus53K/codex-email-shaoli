import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHash } from 'node:crypto'
import { checkGate, recordGateFailure, resetGateFailures, refusalText } from '../lib/gate.js'
import { DEFAULTS } from '../lib/config.js'

const KEY = 'S3cretBlueBird'
const cfg = {
  ...DEFAULTS,
  smtp: { ...DEFAULTS.smtp, user: 'bot@qq.com' },
  operator: { allowFrom: ['boss@qq.com'], keyHash: createHash('sha256').update(KEY).digest('hex') },
}
const state = () => ({ gate: { keyFails: 0, lastFailAt: null, lockedUntil: null } })

test('认证链顺序：自信 loop → 非白名单 → 锁定 → 无/错口令 → ok', () => {
  assert.equal(checkGate({ config: cfg, state: state(), from: 'bot@qq.com', key: KEY, now: 1 }).verdict, 'loop')
  assert.equal(checkGate({ config: cfg, state: state(), from: 'evil@x.com', key: KEY, now: 1 }).verdict, 'unknown-sender')
  const locked = state()
  locked.gate.lockedUntil = 10 * 60_000
  assert.equal(checkGate({ config: cfg, state: locked, from: 'boss@qq.com', key: KEY, now: 60_000 }).verdict, 'locked')
  assert.equal(checkGate({ config: cfg, state: state(), from: 'boss@qq.com', key: null, now: 1 }).verdict, 'no-key')
  assert.equal(checkGate({ config: cfg, state: state(), from: 'boss@qq.com', key: 'wrong', now: 1 }).verdict, 'bad-key')
  assert.equal(checkGate({ config: cfg, state: state(), from: 'BOSS@QQ.com', key: KEY, now: 1 }).verdict, 'ok', '白名单大小写不敏感')
})

test('口令未生成 = 一切执行视为无钥匙', () => {
  const noKeyCfg = { ...cfg, operator: { ...cfg.operator, keyHash: '' } }
  assert.equal(checkGate({ config: noKeyCfg, state: state(), from: 'boss@qq.com', key: KEY, now: 1 }).verdict, 'no-key')
})

test('连续失败 5 次锁定 15 分钟；成功清零', () => {
  const s = state()
  const limits = { maxKeyFails: 5, lockoutMinutes: 15 }
  for (let i = 0; i < 4; i += 1) recordGateFailure(s, 1000 + i, limits)
  assert.equal(s.gate.keyFails, 4)
  assert.equal(s.gate.lockedUntil, null)
  recordGateFailure(s, 2000, limits)
  assert.ok(s.gate.lockedUntil > 2000)
  resetGateFailures(s)
  assert.equal(s.gate.keyFails, 0)
})

test('窗口外的旧失败不计入', () => {
  const s = state()
  s.gate.keyFails = 4
  s.gate.lastFailAt = 0
  recordGateFailure(s, 16 * 60_000, { maxKeyFails: 5, lockoutMinutes: 15 })
  assert.equal(s.gate.keyFails, 1, '超过锁定时窗的失败被重置后重新计数')
})

test('拒绝措辞一行说清、不泄露判定步骤、无尾巴', () => {
  assert.match(refusalText('bad-key'), /✘ 口令不对/)
  assert.doesNotMatch(refusalText('bad-key'), /白名单/)
  assert.match(refusalText('no-key'), /#k:/)
  assert.match(refusalText('locked', { lockedUntil: Date.now() }), /锁定/)
  assert.doesNotMatch(refusalText('no-key'), /少鵹 v|不计入/, '拒绝语不带版本号与解释尾巴')
})
