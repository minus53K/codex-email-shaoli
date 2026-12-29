import assert from 'node:assert/strict'
import { test } from 'node:test'
import { TaskRunner } from '../lib/tasks.js'
import { DEFAULTS } from '../lib/config.js'

const quiet = { info() {}, warn() {} }

/** 造一个全注入的 TaskRunner：wait/state/reply 全走脚本化的队列。 */
function harness({ waits = [], states = [], config, task }) {
  const cfg = structuredClone(DEFAULTS)
  Object.assign(cfg, config ?? {})
  if (config?.exec) Object.assign(cfg.exec, config.exec)
  const state = { tasks: { [task.taskId]: task }, threads: {}, imap: {}, outbox: { minuteCount: 0 } }
  const sent = []
  const waitQueue = [...waits]
  const stateQueue = [...states]
  const runner = new TaskRunner({
    ctx: {}, logger: quiet,
    getState: () => state,
    loadConfig: () => cfg,
    saveState: () => {},
    wait: async () => {
      const next = waitQueue.shift()
      if (!next) throw new Error('wait 队列耗尽')
      if (next instanceof Error) throw next
      return next
    },
    state: async () => {
      const next = stateQueue.shift() ?? { running: false, active: true, queue: [], cursor: 99, pendingInput: [] }
      if (next instanceof Error) throw next
      return next
    },
    reply: async (opts) => { sent.push(opts); return { ok: true, messageId: 'r@x' } },
  })
  return { runner, sent, state, task }
}

const baseTask = (over = {}) => ({
  taskId: 't1', kind: 'new', sessionId: 'session-aaaa1111', wsTitle: 'minha',
  title: '写周报', operator: 'boss@qq.com', inboundMessageId: 'm1@qq.com',
  references: [], afterSeq: 7, startedAt: Date.now(), status: 'watching', ...over,
})

const idleWith = (text) => ({
  reason: 'idle', state: { cursor: 12, pendingInput: [] },
  output: { records: [{ type: 'event', event: { type: 'assistant/message', seq: 12, time: Date.now(), data: { message: { content: [{ type: 'text', text }] } } } }], truncated: false },
})

test('完成：idle + 复核通过 → 回信正文，任务 done', async () => {
  const { runner, sent, task } = harness({ waits: [idleWith('周报已完成，链接略')], states: [{ running: false, active: true, queue: [], cursor: 12, pendingInput: [] }], task: baseTask() })
  await runner.start(task)
  assert.equal(sent.length, 1)
  assert.match(sent[0].subject, /new ✔ aaaa1111 完成/)
  assert.match(sent[0].text, /周报已完成/)
  assert.match(sent[0].text, /完成，用时 \d+ 秒/)
  assert.match(sent[0].text, /#k:你的任务口令\n请继续上一步/)
  assert.match(sent[0].text, /▶ 速用：log aaaa1111/, '完成信自带速用行')
  assert.equal(task.status, 'done')
})

test('结果信保留提交时的档位，桌面队列不会误报少鵹设置', async () => {
  for (const queued of [false, true]) {
    const task = baseTask({ queued, model: 'test-sol', effort: 'medium', startedAt: Date.now() - 65000 })
    const { runner, sent } = harness({ waits: [idleWith('完成')], task })
    await runner.start(task)
    assert.match(sent[0].text, /用时 1 分/)
    assert.match(sent[0].text, queued ? /桌面队列/ : /test-sol · 中（medium）/)
    if (queued) assert.doesNotMatch(sent[0].text, /test-sol/)
  }
})

test('假 idle 防线：复核发现还在跑 → 继续等，不误报完成', async () => {
  const { runner, sent, task } = harness({
    waits: [{ reason: 'idle', state: { cursor: 8, pendingInput: [] }, output: { records: [], truncated: false } }, idleWith('真结果')],
    states: [{ running: true, active: true, queue: [], cursor: 8, pendingInput: [] }],
    task: baseTask(),
  })
  await runner.start(task)
  assert.equal(sent.length, 1, '第一次 idle 不该发完成信')
  assert.match(sent[0].text, /真结果/)
  assert.equal(task.status, 'done')
})

test('等授权：input-required 发提醒并继续；冷却期内不重复轰炸', async () => {
  const { runner, sent, task } = harness({
    waits: [
      { reason: 'input-required', state: { cursor: 9, pendingInput: ['approval'] }, output: { records: [], truncated: false } },
      { reason: 'input-required', state: { cursor: 9, pendingInput: ['approval'] }, output: { records: [], truncated: false } },
      idleWith('跑完了'),
    ],
    states: [],
    task: baseTask(),
  })
  await runner.start(task)
  const notes = sent.filter((s) => s.subject.includes('等你'))
  assert.equal(notes.length, 1, '10 分钟冷却：两次 input-required 只提醒一次')
  assert.match(notes[0].text, /工具授权/)
  assert.match(sent.at(-1).text, /跑完了/)
  assert.equal(task.status, 'done')
})

test('预算耗尽：发"仍在跑"并停看，不重复发起', async () => {
  const { runner, sent, task } = harness({
    waits: [{ reason: 'timeout', state: { cursor: 8, pendingInput: [] }, output: { records: [], truncated: false } }, Object.assign(new Error('不该再等'), { stop: true })],
    states: [{ running: true, active: true, queue: [], cursor: 8, pendingInput: ['approval'] }],
    config: { exec: { taskTimeoutMinutes: 1 } },
    task: baseTask({ startedAt: Date.now() - 61_000 }),
  })
  await runner.start(task)
  assert.equal(task.status, 'timeout')
  assert.match(sent[0].subject, /⏱/)
  assert.match(sent[0].text, /仍在跑[\s\S]*等你/)
  assert.match(sent[0].text, /不会重复发起/)
})

test('wait 抛错（observation-ended 等）：不当失败，短暂退避后继续', async () => {
  const { runner, sent, task } = harness({
    waits: [new Error('session/observation-ended'), idleWith('恢复了')],
    states: [],
    task: baseTask(),
  })
  const t = Date.now()
  await runner.start(task)
  assert.ok(Date.now() - t >= 2_500, '有退避间隔')
  assert.match(sent[0].text, /恢复了/)
})

test('recoverOnBoot：watching → needs-review，只通知前 5 个', async () => {
  const tasks = {}
  for (let i = 0; i < 7; i += 1) tasks[`t${i}`] = baseTask({ taskId: `t${i}`, sessionId: `session-0000000${i}` })
  const state = { tasks, threads: {}, imap: {}, outbox: {} }
  const cfg = structuredClone(DEFAULTS)
  const sent = []
  const runner = new TaskRunner({
    ctx: {}, logger: quiet, getState: () => state, loadConfig: () => cfg, saveState: () => {},
    reply: async (o) => { sent.push(o); return { ok: true } },
  })
  const n = await runner.recoverOnBoot()
  assert.equal(n, 7)
  assert.equal(sent.length, 5, '重启风暴防线：最多通知 5 封')
  assert.equal(state.tasks.t0.status, 'needs-review')
  assert.match(sent[0].text, /未重放/)
})
