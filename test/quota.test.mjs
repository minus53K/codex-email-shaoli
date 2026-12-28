import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { monitorQuota, recordLimits, quotaText } from '../lib/quota.js'
import { modelHints, execute } from '../lib/commands.js'
import { parseCommand } from '../lib/parser.js'
import { DEFAULTS } from '../lib/config.js'

const sample = (a,b) => ({
  limitId: 'codex',
  primary: { usedPercent: a, windowDurationMins: 300, resetsAt: 1798461781 },
  secondary: { usedPercent: b, windowDurationMins: 10080, resetsAt: 1799030563 },
})

test('独立记录两档用尽和恢复，持久化后不重复，忽略其他额度', () => {
  let state = {}
  recordLimits(state, sample(20,30))
  recordLimits(state, sample(100,30))
  state = JSON.parse(JSON.stringify(state))
  recordLimits(state, sample(100,30))
  recordLimits(state, { ...sample(0,0), limitId: 'other' })
  recordLimits(state, sample(100,100))
  recordLimits(state, sample(1,100))
  recordLimits(state, sample(2,3))
  assert.deepEqual(state.quota.pending.map(e=>e.title), ['5 小时额度已用尽','每周额度已用尽','5 小时额度已恢复','每周额度已恢复'])
  assert.match(quotaText(state), /20:43:01/)
})

test('未发成功保留，下一次快照重试并清空', async t => {
  const rpc = new EventEmitter()
  rpc.connect = async () => {}
  rpc.call = async () => ({ rateLimits: sample(100,12) })
  let attempts = 0
  const state = {}
  const stop = monitorQuota(rpc, {
    loadConfig: () => ({enabled:true, operator:{allowFrom:['me@example.com']}}),
    getState: () => state, saveState: () => {}, logger: console,
    reply: async () => ({ok: ++attempts > 1}),
  })
  t.after(stop)
  await new Promise(r => setImmediate(r))
  assert.equal(state.quota.pending.length, 1)
  rpc.emit('event','account/rateLimits/updated',{rateLimits:sample(100,12)})
  await new Promise(r => setImmediate(r))
  assert.equal(attempts,2)
  assert.equal(state.quota.pending.length,0)
})

test('按模型目录列出思考强度并拒绝错误组合', async () => {
  const model = { id:'test-model', efforts:['low','high'], defaultEffort:'low' }
  const cat = { providers:[{id:'openai',models:[model]}] }
  assert.match(modelHints(cat), /low★ \/ high/)
  const calls = []
  const ctx = {workspaceRegistry:{list:()=>[]},sessionController:{
    list:async()=>({items:[{sessionId:'session-abcd1234'}]}),
    modelCatalog:async()=>cat,selectModel:async req=>calls.push(req),
  }}
  const run = text => execute({ctx,config:DEFAULTS,state:{},command:parseCommand(text)})
  assert.match((await run('model abcd1234 test-model ultra')).body,/不支持/)
  await run('model abcd1234 test-model high')
  assert.equal(calls.length,1)
  assert.equal(calls[0].effort,'high')
})
