import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DEFAULTS } from '../lib/config.js'
import { EMPTY_STATE } from '../lib/state.js'
import { checkForecast, fetchForecast, forecastText, readForecast } from '../lib/forecast.js'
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

test('直接读取两站预测，同帖对齐、跨日换算、版本缓存与独立降级', async () => {
  const now = Date.now()
  const base = Math.floor(now / 60000) * 60000
  const feed = sample(firstId, now)
  const end = iso(base + 25 * 3600000 - 1)
  feed.events[0].official_window = { start_at: iso(base + 3600000), end_at: end }
  const signal = { tweet_id: firstId, window: { target_kind: 'deadline', target_at: end } }
  const odds = { mode: 'announced', updated_at: iso(now), official_signal: signal, probabilities: { commitment: 0.93 } }
  const post = { id: firstId, action: 'announce', author: 'thsottiaux', publishedAt: iso(now - 60_000) }
  const estimate = { basis: 'model', from: iso(base + 17 * 3600000), through: iso(base + 22.5 * 3600000) }
  const event = { status: 'announced', type: 'direct_reset', estimate, posts: [post],
    schedule: { from: feed.events[0].official_window.start_at, through: end } }
  let downloads = 0
  let revision = 'a'.repeat(64)
  const get = async url => {
    if (url.endsWith('/feed')) return feed
    if (url.endsWith('/forecast')) return odds
    if (url.endsWith('/status')) return { schemaVersion: 1, product: 'codex', revision }
    if (url.endsWith('/recent')) {
      downloads++
      return { schemaVersion: 1, events: [event] }
    }
    throw new Error('unexpected URL')
  }
  const config = { enabled: true, codex: { resetForecast: true }, operator: { allowFrom: ['test@example.com'] } }
  const state = { forecast: { initialized: true, seen: [] } }
  const sent = []
  const deps = { getState: () => state, loadConfig: () => config, saveState() {}, logger: console,
    fetchForecast: previous => fetchForecast(previous, get),
    reply: async mail => { sent.push(mail); return { ok: true } } }
  await checkForecast(deps)
  await checkForecast(deps)
  assert.equal(downloads, 1)
  assert.equal(sent.length, 1)
  assert.match(sent[0].text, /AIHOT 预测.*至.*\n距预测时段开始/)
  assert.match(sent[0].text, /Codex Reset 预测.*前重置的概率为 93%/)
  const quota = await execute({ config, state, command: parseCommand('quota') })
  assert.match(quota.body, /AIHOT 预测/)
  assert.doesNotMatch(quota.body, /距预计时段开始/)
  const during = Date.parse(estimate.from) + 1000
  const later = { forecast: { ...state.forecast, checkedAt: during } }
  assert.match(forecastText(later, config, during), /当前处于预测时段/)
  assert.doesNotMatch(forecastText(later, config, during), /93%/)
  revision = 'b'.repeat(64)
  post.id = nextId
  post.publishedAt = iso(now - 120_000)
  signal.tweet_id = nextId
  await checkForecast(deps)
  assert.equal(downloads, 2)
  assert.doesNotMatch(forecastText(state, config), /AIHOT 预测|93%/)
  signal.tweet_id = firstId
  deps.fetchForecast = previous => fetchForecast(previous, async url => {
    if (url.includes('aihot.news')) throw new Error('offline')
    return get(url)
  })
  await checkForecast(deps)
  assert.match(forecastText(state, config), /93%/)
  assert.equal(sent.length, 1)
  feed.signal = null
  Object.assign(odds, { mode: 'baseline', official_signal: null, probabilities: { rounded_24h: 20, rounded_48h: 40 } })
  await checkForecast(deps)
  assert.match(forecastText(state, config), /24 小时.*20%.*48 小时.*40%/)
  assert.equal(sent.length, 1)
})

test('AIHOT 可独立发现公告，忽略冲突的概率窗口，确认后清除预告', async () => {
  const now = Date.now()
  const feed = sample(firstId, now)
  feed.signal.kind = 'candidate'
  const start = now + 3600000
  const event = { type: 'direct_reset', status: 'announced',
    schedule: { from: iso(start), through: iso(start + 24 * 3600000) },
    estimate: { basis: 'model', from: iso(start + 8 * 3600000), through: iso(start + 13 * 3600000) },
    posts: [{ id: nextId, author: 'thsottiaux', action: 'announce', publishedAt: iso(now - 120000) }] }
  let revision = 'a'.repeat(64)
  let feedAvailable = true
  const get = async url => {
    if (url.endsWith('/feed')) {
      if (!feedAvailable) throw new Error('offline')
      return feed
    }
    if (url.endsWith('/status')) return { schemaVersion: 1, product: 'codex', revision }
    if (url.endsWith('/recent')) return { schemaVersion: 1, events: [event] }
    return { mode: 'announced', updated_at: iso(now), probabilities: { commitment: 0.93 },
      official_signal: { tweet_id: nextId, window: { target_kind: 'deadline', target_at: iso(start - 1) } } }
  }
  const config = { enabled: true, codex: { resetForecast: true }, operator: { allowFrom: ['owner@example.com'] } }
  const state = { forecast: { initialized: true, seen: [] } }
  const sent = []
  const deps = { loadConfig: () => config, getState: () => state, saveState() {}, logger: console,
    fetchForecast: cache => fetchForecast(cache, get),
    reply: async mail => { sent.push(mail); return { ok: true } } }
  await checkForecast(deps)
  const quota = await execute({ config, state, command: parseCommand('quota') })
  assert.equal(state.forecast.current.id, nextId)
  assert.match(quota.body, /AIHOT 预测/)
  assert.match(quota.body, new RegExp(nextId))
  assert.doesNotMatch(quota.body, /93%/)
  assert.equal(sent.length, 1)
  feedAvailable = false
  await checkForecast(deps)
  assert.equal(state.forecast.current.id, nextId)
  assert.equal(sent.length, 1)
  event.status = 'confirmed'
  revision = 'b'.repeat(64)
  await checkForecast(deps)
  assert.equal(state.forecast.current, null)
  assert.equal(sent.length, 1)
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
