import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Watchdog } from '../lib/watchdog.js'
import { DEFAULTS } from '../lib/config.js'

function harness({ samples, awayMode = true, onLock = true, onUnlock = false, enabled = true, platform = 'win32' }) {
  const config = structuredClone(DEFAULTS)
  config.enabled = true
  config.awayMode = awayMode
  config.operator.allowFrom = ['boss@qq.com']
  Object.assign(config.watchdog, { enabled, onLock, onUnlock })
  const state = { tasks: { t1: { status: 'watching' } }, outbox: {} }
  const sent = []
  const logs = []
  const queue = [...samples]
  const wd = new Watchdog({
    ctx: {}, logger: { info: (m) => logs.push(m), warn: (m) => logs.push(m) },
    getState: () => state, loadConfig: () => config, saveState: () => {},
    platform, prober: async () => { if (!queue.length) throw new Error('样本耗尽'); return queue.shift() },
    listSummary: async () => [{ sessionId: 's1', running: true }, { sessionId: 's2', running: false }],
    reply: async (o) => { sent.push(o); return { ok: true } },
  })
  return { wd, sent, state, logs, config }
}

test('首样只立基线（开机时已锁着不算事件）', async () => {
  const { wd, sent, state } = harness({ samples: [true] })
  await wd.tick()
  assert.equal(sent.length, 0)
  assert.equal(state.watchdog.bootBaseline, true)
  assert.equal(state.watchdog.locked, true)
})

test('锁屏边沿：连续两次确认才发 🔒；解锁默认不发', async () => {
  const { wd, sent, state } = harness({ samples: [false, true, true] })
  await wd.tick(); await wd.tick(); await wd.tick()
  assert.equal(sent.length, 1)
  assert.match(sent[0].subject, /🔒 已锁屏/)
  assert.match(sent[0].text, /在跑 1\/2 会话 · 邮件任务 1 个在等结果/)
  assert.equal(state.watchdog.lastEdge, 'lock')
  // 解锁边沿（onUnlock=false）：只记录不发
  const h2 = harness({ samples: [false, true, true, false, false] })
  await h2.wd.tick(); await h2.wd.tick(); await h2.wd.tick(); await h2.wd.tick(); await h2.wd.tick()
  assert.equal(h2.sent.length, 1, '解锁默认静默')
  assert.equal(h2.state.watchdog.lastEdge, 'unlock')
})

test('抖动防线：单样尖峰不触发边沿', async () => {
  const { wd, sent } = harness({ samples: [false, false, true, false, false] })
  for (let i = 0; i < 5; i += 1) await wd.tick()
  assert.equal(sent.length, 0, '孤立的 true 样本（一次抖动）不该报警')
})

test('离开模式关 → 边沿照记，邮件不发', async () => {
  const { wd, sent, state } = harness({ samples: [false, true, true], awayMode: false })
  await wd.tick(); await wd.tick(); await wd.tick()
  assert.equal(sent.length, 0)
  assert.equal(state.watchdog.lastEdge, 'lock')
})

test('解锁通知：onUnlock 开时发 🔓', async () => {
  const { wd, sent } = harness({ samples: [false, true, true, false, false], onUnlock: true })
  for (let i = 0; i < 5; i += 1) await wd.tick()
  assert.equal(sent.length, 2)
  assert.match(sent[1].subject, /🔓 已解锁/)
})

test('非 Windows / 未启用：安静失效不炸', async () => {
  const lin = harness({ samples: [], platform: 'linux' })
  lin.wd.start()
  await lin.wd.tick()
  assert.equal(lin.sent.length, 0)
  assert.match(lin.logs.join(), /仅支持 Windows/)
  const off = harness({ samples: [], enabled: false })
  off.wd.start()
  await off.wd.tick()
  assert.equal(off.sent.length, 0)
})

test('探测失败=弃权：不翻转状态、不发信、心跳记 error；恢复后照常判边沿', async () => {
  const { wd, sent, state } = harness({ samples: [false] })
  await wd.tick() // 立基线：未锁
  wd.deps.prober = async () => { throw new Error('powershell 挂了') }
  await wd.tick()
  assert.equal(sent.length, 0)
  assert.equal(state.watchdog.lastCheck.probe, 'error')
  wd.deps.prober = async () => true
  await wd.tick()
  assert.equal(sent.length, 0, '单样本未双确认')
  await wd.tick()
  assert.equal(sent.length, 1, '恢复后两次 true 样本确认锁屏边沿')
})
