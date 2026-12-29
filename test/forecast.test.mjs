import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DEFAULTS } from '../lib/config.js'
import { EMPTY_STATE } from '../lib/state.js'
import { checkForecast, forecastText, readForecast } from '../lib/forecast.js'
import { recordLimits } from '../lib/quota.js'
import { execute } from '../lib/commands.js'
import { parseCommand } from '../lib/parser.js'
import { sanitizeDraft } from '../lib/webapi.js'
import { startFakeSmtp } from './_helpers.mjs'

const iso = ms => new Date(ms).toISOString()
const firstId = '1000000000000000001'
const nextId = '1000000000000000002'
function sample(id = firstId, now = Date.now()) {
  return {
    version: 1, profile: { handle: 'thsottiaux' }, stale: false, fetched_at: iso(now),
    signal: { active: true, tweet_id: id, kind: 'signal' },
    events: [{
      id, preview: true, type: 'reset', group: 'reset', scope: 'global', observation_result: 'unknown',
      reset_verification_status: 'pending', announcement_state: 'hinted', announced_at: iso(now - 60000),
      official_window: { start_at: iso(now + 3600000), end_at: iso(now + 7200000) },
      summary: 'untrusted text', url: 'https://invalid.example',
    }],
  }
}

test('公开预告只采纳有效全局预告，排除重置卡、已落地、过期、来源错误和无关动态', () => {
  const now = Date.now()
  const feed = sample(firstId, now)
  assert.equal(readForecast(feed, now).id, firstId)
  assert.throws(() => readForecast({ ...feed, stale: true }))
  assert.throws(() => readForecast({ ...feed, fetched_at: iso(now - 7200000) }))
  assert.throws(() => readForecast({ ...feed, profile: { handle: 'another' } }))
  assert.equal(readForecast({ ...feed, signal: null }), null)
  assert.equal(readForecast({ ...feed, signal: { ...feed.signal, active: false } }), null)
  for (const change of [{ type: 'banked' }, { scope: 'targeted' }, { preview: false },
    { observation_result: 'reset_observed' }, { reset_verification_status: 'expired' },
    { official_window: { end_at: iso(now - 1) } }, { announced_at: iso(now - 86400001), official_window: null }]) {
    assert.equal(readForecast({ ...feed, events: [{ ...feed.events[0], ...change }] }, now), null)
  }
})

test('首次只展示，重启后新预告经本机 SMTP 发送一次，正文不带远端任意内容', async t => {
  const smtp = await startFakeSmtp()
  t.after(() => smtp.close())
  const config = structuredClone(DEFAULTS)
  config.enabled = true
  config.operator.allowFrom = ['owner@example.com', 'other@example.com']
  Object.assign(config.smtp, { host: '127.0.0.1', port: smtp.port, secure: false,
    allowInsecure: true, user: 'bot@example.com', pass: 'fixture' })
  let state = structuredClone(EMPTY_STATE)
  let feed = sample()
  const deps = { loadConfig: () => config, getState: () => state, saveState() {}, logger: {},
    fetchForecast: async () => feed }
  await checkForecast(deps)
  assert.equal(smtp.received.length, 0)
  assert.match(forecastText(state, config), /线索待确认/)
  state = JSON.parse(JSON.stringify(state))
  feed = sample(nextId)
  await checkForecast(deps)
  state = JSON.parse(JSON.stringify(state))
  await checkForecast(deps)
  assert.equal(smtp.received.length, 1)
  const mail = smtp.decode(0)
  assert.match(mail.headers, /owner@example.com/)
  assert.doesNotMatch(mail.headers, /other@example.com/)
  assert.match(mail.body, /北京时间.*\n距预计时段开始约/)
  assert.match(mail.body, new RegExp('thsottiaux/status/' + nextId))
  assert.match(mail.body, /#k:你的任务口令\nquota/)
  assert.doesNotMatch(mail.body, /untrusted|invalid\.example|已恢复/)
  assert.equal(state.quota, undefined)
})

test('失败不记已发，重试前核对有效性，关闭后不请求第三方，断网可独立查个人额度', async () => {
  const config = structuredClone(DEFAULTS)
  config.enabled = true
  config.operator.allowFrom = ['owner@example.com']
  const state = {}
  let attempts = 0
  let requests = 0
  const deps = { loadConfig: () => config, getState: () => state, saveState() {}, logger: { warn() {} },
    fetchForecast: async () => sample(++requests === 1 ? firstId : nextId),
    reply: async () => ({ ok: ++attempts > 1 }) }
  await checkForecast(deps)
  await checkForecast(deps)
  assert.equal(state.forecast.retry, true)
  assert.deepEqual(state.forecast.seen, [firstId])
  await checkForecast(deps)
  assert.equal(attempts, 2)
  assert.deepEqual(state.forecast.seen, [firstId, nextId])
  config.codex.resetForecast = false
  await checkForecast(deps)
  assert.equal(requests, 3)
  config.codex.resetForecast = true
  await checkForecast({ ...deps, fetchForecast: async () => { throw new Error('offline') } })
  recordLimits(state, { primary: { windowDurationMins: 300, usedPercent: 23 } })
  const mail = await execute({ command: parseCommand('quota'), state, config })
  assert.match(mail.body, /剩余 77%/)
  assert.match(mail.body, /预告源暂不可用/)
})

test('个人周期提醒分窗、去重、重启不补发过期预告，恢复仍以实际读数为准', () => {
  const now = Date.parse('2026-01-01T00:00:00Z')
  const primary = { windowDurationMins: 300, usedPercent: 100, resetsAt: now / 1000 + 900 }
  const secondary = { windowDurationMins: 10080, usedPercent: 35, resetsAt: now / 1000 + 1200 }
  const snapshot = { primary, secondary }
  let state = {}
  const run = min => recordLimits(state, snapshot, 15, now + min * 60000)
  run(-1)
  assert.deepEqual(state.quota.pending.map(e => e.title), ['5 小时额度已用尽'])
  run(0)
  assert.equal(state.quota.pending.pop().title, '5 小时额度即将重置')
  state = JSON.parse(JSON.stringify(state))
  run(5)
  run(6)
  assert.deepEqual(state.quota.pending.map(e => e.title), ['5 小时额度已用尽', '每周额度即将重置'])
  run(21)
  assert.equal(state.quota.pending.length, 1)
  primary.usedPercent = 1
  run(22)
  assert.equal(state.quota.pending.at(-1).title, '5 小时额度已恢复')
  assert.deepEqual(sanitizeDraft({ codex: { resetLeadMinutes: 888, resetForecast: false } }).codex,
    { resetLeadMinutes: 240, resetForecast: false })
})
