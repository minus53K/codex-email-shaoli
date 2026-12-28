import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execute, exposureOf, resolveWorkspace, shortId, restoreId, renderEvents } from '../lib/commands.js'
import { COMMANDS } from '../lib/parser.js'
import { DEFAULTS } from '../lib/config.js'

const SESSIONS = [
  { sessionId: 'session-aaaa1111-1', title: '登录模块重构', running: true, blank: false, agentAvailable: true, cwd: 'D:\\minha', updatedAt: Date.now() - 120_000, origin: '' },
  { sessionId: 'session-bbbb2222-2', title: '周报', running: false, blank: false, agentAvailable: true, cwd: 'D:\\minha', updatedAt: Date.now() - 7200_000, origin: '' },
  { sessionId: 'session-cccc3333-3', title: '', running: false, blank: true, agentAvailable: false, cwd: 'D:\\xia', updatedAt: Date.now() - 86_400_000, origin: '' },
]

function fakeCtx({ events } = {}) {
  return {
    workspaceRegistry: {
      list: () => [
        { id: 'e411c1bc-f211', title: 'minha', path: 'D:\\minha', sessionIds: ['session-aaaa1111-1', 'session-bbbb2222-2'], includes(sid) { return this.sessionIds.includes(sid) } },
        { id: '1b21d23b-b0f2', title: 'xia', path: 'D:\\xia', sessionIds: ['session-cccc3333-3'] },
      ],
    },
    sessionController: {
      list: async () => ({ items: SESSIONS }),
      events: events ?? (async () => ({ records: [], hasMore: false })),
    },
  }
}

const baseConfig = (over = {}) => ({ ...structuredClone(DEFAULTS), ...over })
const startedAt = Date.now() - 90_000

test('help：两行用法+命令表+状态头；排版约定——无签名无典故', async () => {
  const r = await execute({ ctx: fakeCtx(), config: baseConfig(), state: { imap: {}, outbox: {}, threads: {} }, command: { name: 'help', argv: [] }, startedAt })
  assert.match(r.subject, /^\[shaoli\] help ✔/)
  assert.match(r.body, /本帮助/)
  assert.match(r.body, /new <工作区> <正文> 新建会话跑任务，完成回信/)
  assert.match(r.body, /在跑 1\/3/, '状态头体现正在跑的会话数')
  assert.doesNotMatch(r.body, /sjewlie|山海经|青鸟|自动发送/, '回信只装实用信息（用户约定 2026-12-12）')
  for (const name of Object.keys(COMMANDS)) {
    assert.ok(r.body.includes(name), `防漂移：注册表新增命令「${name}」后 help 必须同步出现`)
  }
})

test('ws：名称+短ID+会话数，一行一区', async () => {
  const r = await execute({ ctx: fakeCtx(), config: baseConfig(), state: { imap: {}, outbox: {}, threads: {} }, command: { name: 'ws', argv: [] }, startedAt })
  assert.match(r.body, /minha  e411c1bc  2 会话/)
  assert.match(r.body, /xia  1b21d23b  1 会话/)
})

test('ls：按标题解析工作区，按时间倒序带短 ID', async () => {
  const r = await execute({ ctx: fakeCtx(), config: baseConfig(), state: { imap: {}, outbox: {}, threads: {} }, command: { name: 'ls', argv: ['minha'], n: 10 }, startedAt })
  assert.equal(r.subject.includes('✘'), false)
  assert.ok(r.body.indexOf('aaaa1111') < r.body.indexOf('bbbb2222'), '在跑且最近的排前')
  assert.match(r.body, /查内容：log <短ID>/, '尾部一条指引，不在每行重复')
})

test('ls：未知工作区给出指路', async () => {
  const r = await execute({ ctx: fakeCtx(), config: baseConfig(), state: { imap: {}, outbox: {}, threads: {} }, command: { name: 'ls', argv: ['nope'], n: null }, startedAt })
  assert.match(r.subject, /✘/)
  assert.match(r.body, /先执行 ws/)
})

test('log：titles 档回一次性令牌（两行可粘贴），绝不读事件', async () => {
  let eventsCalled = false
  const ctx = fakeCtx({ events: async () => { eventsCalled = true; return { records: [], hasMore: false } } })
  const state = { imap: {}, outbox: {}, threads: {}, grants: {} }
  const r = await execute({ ctx, config: baseConfig(), state, command: { name: 'log', argv: ['aaaa1111'], page: 1 }, inbound: INBOUND, startedAt })
  assert.equal(eventsCalled, false, 'titles 档根本不该读事件')
  assert.match(r.subject, /log aaaa1111 ⓘ/)
  const token = Object.keys(state.grants)[0]
  assert.match(token, /^[0-9a-f]{6}$/)
  assert.match(r.body, new RegExp(`ok ${token}`))
  assert.equal(state.grants[token].sessionId, 'session-aaaa1111-1')
})

test('ok：消费令牌换正文；★ 主题；more 沿用授权不再要令牌', async () => {
  let eventsCalled = 0
  const ctx = fakeCtx({ events: async () => { eventsCalled += 1; return { records: [{ type: 'event', event: { type: 'assistant/message', seq: 5, time: Date.now(), data: { message: { content: [{ type: 'text', text: '正文内容' }] } } } }], hasMore: true } } })
  const state = { imap: {}, outbox: {}, threads: {}, grants: { abc123: { sessionId: 'session-aaaa1111-1', operator: INBOUND.from, expiresAt: Date.now() + 60_000 } } }
  const r = await execute({ ctx, config: baseConfig(), state, command: { name: 'ok', argv: ['abc123'] }, inbound: INBOUND, startedAt })
  assert.equal(eventsCalled, 1)
  assert.match(r.subject, /★/, '临时授权读用 ★ 标识')
  assert.match(r.body, /正文内容/)
  assert.equal(state.grants.abc123, undefined, '令牌一次性')
  assert.ok(r.threadContext.grantedUntil > Date.now())
  const r2 = await execute({ ctx, config: baseConfig(), state, command: { name: 'more', argv: [] }, threadCtx: r.threadContext, inbound: INBOUND, startedAt })
  assert.match(r2.subject, /★/, '翻页沿用授权')
  assert.equal(Object.keys(state.grants).length, 0, '不该再发新令牌')
})

test('ok：过期与他人领用的令牌无效', async () => {
  const state = { imap: {}, outbox: {}, threads: {}, grants: {
    old111: { sessionId: 'session-aaaa1111-1', operator: INBOUND.from, expiresAt: Date.now() - 1 },
    his222: { sessionId: 'session-aaaa1111-1', operator: 'other@x.com', expiresAt: Date.now() + 60_000 },
  } }
  const ctx = fakeCtx()
  const a = await execute({ ctx, config: baseConfig(), state, command: { name: 'ok', argv: ['old111'] }, inbound: INBOUND, startedAt })
  assert.match(a.body, /已过期/)
  const b = await execute({ ctx, config: baseConfig(), state, command: { name: 'ok', argv: ['his222'] }, inbound: INBOUND, startedAt })
  assert.match(b.body, /不属于你/)
})

test('log：off 档硬拒，邮件端不可解锁', async () => {
  const cfg = baseConfig({ logExposure: { default: 'off', workspaces: {} } })
  const state = { imap: {}, outbox: {}, threads: {}, grants: {} }
  const r = await execute({ ctx: fakeCtx(), config: cfg, state, command: { name: 'log', argv: ['aaaa1111'], page: 1 }, inbound: INBOUND, startedAt })
  assert.match(r.body, /邮件端不可解锁/)
  assert.equal(Object.keys(state.grants).length, 0, 'off 不发令牌')
})

test('log：full 档渲染三类事件并带翻页线程上下文', async () => {
  const records = [
    { type: 'event', event: { type: 'user/message', seq: 10, time: Date.now() - 60_000, data: { content: [{ type: 'text', text: '把登录改成手机号验证' }] } } },
    { type: 'event', event: { type: 'assistant/message', seq: 12, time: Date.now() - 30_000, data: { message: { content: [{ type: 'text', text: '好的，先看现有实现' }] } } } },
    { type: 'event', event: { type: 'turn/end', seq: 13, time: Date.now() - 20_000, data: { turn: 1 } } },
  ]
  const cfg = baseConfig({ logExposure: { default: 'full', workspaces: {} } })
  const r = await execute({ ctx: fakeCtx({ events: async () => ({ records, hasMore: true }) }), config: cfg, state: { imap: {}, outbox: {}, threads: {} }, command: { name: 'log', argv: ['aaaa1111'], page: 1 }, startedAt })
  assert.match(r.body, /🗣 把登录改成手机号验证/)
  assert.match(r.body, /🤖 好的/)
  assert.match(r.body, /回合 1 结束/)
  assert.match(r.body, /回复 more/)
  assert.deepEqual(r.threadContext, { cmd: 'log', sessionId: 'session-aaaa1111-1', nextBeforeSeq: 10, nextPage: 2 })
})

test('more：沿线程上下文续页', async () => {
  const cfg = baseConfig({ logExposure: { default: 'full', workspaces: {} } })
  let seen = null
  const ctx = fakeCtx({ events: async (req) => { seen = req; return { records: [{ type: 'event', event: { type: 'assistant/message', seq: 3, time: Date.now(), data: { message: { content: [{ type: 'text', text: '更早的话' }] } } } }], hasMore: false } } })
  const threadCtx = { cmd: 'log', sessionId: 'session-aaaa1111-1', nextBeforeSeq: 10, nextPage: 2 }
  const r = await execute({ ctx, config: cfg, state: { imap: {}, outbox: {}, threads: {} }, command: { name: 'more', argv: [] }, threadCtx, startedAt })
  assert.equal(seen.beforeSeq, 10)
  assert.match(r.body, /更早的话/)
})

test('more：无线程上下文时诚实报错', async () => {
  const r = await execute({ ctx: fakeCtx(), config: baseConfig(), state: { imap: {}, outbox: {}, threads: {} }, command: { name: 'more', argv: [] }, startedAt })
  assert.match(r.body, /没有可翻的页/)
})

const INBOUND = { from: 'boss@qq.com', messageId: 'in-9@qq.com', references: [] }

test('new：确定性会话 ID + prompt 入队 + 任务登记 + ack', async () => {
  const calls = []
  const ctx = fakeCtx()
  ctx.sessionController.create = async (req) => { calls.push(['create', req]); return { sessionId: req.sessionId } }
  ctx.sessionController.prompt = async (req) => { calls.push(['prompt', req]); return { accepted: true } }
  ctx.sessionController.state = async () => ({ cursor: 7, running: true, active: true, queue: [], pendingInput: [] })
  const state = { imap: {}, outbox: {}, threads: {}, tasks: {} }
  const r = await execute({ ctx, config: baseConfig(), state, command: { name: 'new', argv: ['minha'], body: '写周报\n带数据' }, inbound: INBOUND, startedAt })
  assert.match(r.subject, /new ✔/)
  const [, createReq] = calls[0]
  assert.equal(createReq.workspaceId, 'e411c1bc-f211')
  assert.match(createReq.sessionId, /^session-[0-9a-f]{32}$/)
  const [, promptReq] = calls[1]
  assert.deepEqual(promptReq.content, [{ type: 'text', text: '写周报\n带数据' }])
  assert.match(promptReq.requestId, /^shaoli-[0-9a-f]{16}$/)
  assert.equal(r.task.afterSeq, 7, '游标捕获用于只回本轮输出')
  assert.equal(state.tasks[r.task.taskId], r.task)
  // 幂等：同一封邮件重放 → 同 sessionId / taskId / requestId（控制器与派生规则双重去重）
  const r2 = await execute({ ctx, config: baseConfig(), state, command: { name: 'new', argv: ['minha'], body: '写周报\n带数据' }, inbound: INBOUND, startedAt })
  assert.equal(r2.task.taskId, r.task.taskId)
  assert.equal(r2.task.sessionId, r.task.sessionId)
  assert.equal(r2.task.requestId, r.task.requestId)
})

test('new 带附件：落盘工作区并在 prompt 顶部前置路径块', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'shaoli-cmd-'))
  try {
    let promptText = ''
    const ctx = {
      workspaceRegistry: { list: () => [{ id: 'tmp12345678', title: 'tmpws', path: wsDir, sessionIds: [] }] },
      sessionController: {
        list: async () => ({ items: [] }),
        create: async (req) => ({ sessionId: req.sessionId }),
        prompt: async (req) => { promptText = req.content[0].text; return { accepted: true } },
        state: async () => ({ cursor: 0, running: false, active: false, queue: null, pendingInput: [] }),
      },
    }
    const r = await execute({
      ctx, config: baseConfig(), state: { imap: {}, outbox: {}, threads: {}, grants: {}, tasks: {} },
      command: { name: 'new', argv: ['tmpws'], body: '看这张图' },
      inbound: { ...INBOUND, attachments: [{ filename: 'shot.png', contentType: 'image/png', content: Buffer.from('pngdata') }] },
      startedAt,
    })
    assert.match(promptText, /\.shaoli[\\/]attachments/, 'prompt 含落盘路径')
    assert.match(promptText, /read \/ read_image/)
    assert.match(promptText, /看这张图/)
    assert.match(r.body, /📎 附件 1 个已放入工作区/)
  } finally { rmSync(wsDir, { recursive: true, force: true }) }
})

test('send：定位会话 + exec 白名单拦截', async () => {
  let prompted = null
  const ctx = fakeCtx()
  ctx.sessionController.prompt = async (req) => { prompted = req; return { accepted: true } }
  ctx.sessionController.state = async () => ({ cursor: 3, running: false, active: true, queue: [], pendingInput: [] })
  const state = { imap: {}, outbox: {}, threads: {}, tasks: {} }
  const r = await execute({ ctx, config: baseConfig(), state, command: { name: 'send', argv: ['aaaa1111'], body: '继续' }, inbound: INBOUND, startedAt })
  assert.match(r.subject, /send ✔ aaaa1111/)
  assert.equal(prompted.sessionId, 'session-aaaa1111-1')
  // 白名单不含 minha → 拒绝
  const cfg2 = baseConfig({ exec: { ...structuredClone(DEFAULTS).exec, allowWorkspaces: ['xia'] } })
  const denied = await execute({ ctx, config: cfg2, state: { imap: {}, outbox: {}, threads: {}, tasks: {} }, command: { name: 'send', argv: ['aaaa1111'], body: '继续' }, inbound: INBOUND, startedAt })
  assert.match(denied.body, /allowWorkspaces/)
})

test('stop：默认拒绝，开 exec.allowStop 后走 cancel', async () => {
  let cancelled = null
  const ctx = fakeCtx()
  ctx.sessionController.cancel = async (req) => { cancelled = req; return { accepted: true } }
  const off = await execute({ ctx, config: baseConfig(), state: { imap: {}, outbox: {}, threads: {} }, command: { name: 'stop', argv: ['aaaa1111'] }, inbound: INBOUND, startedAt })
  assert.match(off.body, /未启用/)
  assert.equal(cancelled, null, 'L3 关闭时绝不能触碰 cancel')
  const cfg = baseConfig({ exec: { ...structuredClone(DEFAULTS).exec, allowStop: true } })
  const on = await execute({ ctx, config: cfg, state: { imap: {}, outbox: {}, threads: {} }, command: { name: 'stop', argv: ['aaaa1111'] }, inbound: INBOUND, startedAt })
  assert.match(on.subject, /stop ✔/)
  assert.equal(cancelled.sessionId, 'session-aaaa1111-1')
})

test('help 命令表随 P3 更新（防漂移守卫仍绿）', async () => {
  const r = await execute({ ctx: fakeCtx(), config: baseConfig(), state: { imap: {}, outbox: {}, threads: {} }, command: { name: 'help', argv: [] }, startedAt })
  assert.match(r.body, /new <工作区> <正文>/)
  assert.match(r.body, /stop <会话ID>.*默认关/)
})

test('工具函数：短 ID / 恢复 / 档位 / 别名解析', () => {
  assert.equal(shortId('session-0a4f322f-bbdf-41b2'), '0a4f322f')
  assert.equal(restoreId('aaaa1111', SESSIONS), 'session-aaaa1111-1')
  assert.equal(restoreId('zzzz', SESSIONS), null)
  assert.equal(exposureOf(baseConfig(), { id: 'x1', title: 'Minha' }), 'titles')
  const cfg = baseConfig({ logExposure: { default: 'titles', workspaces: { x1: 'off' } } })
  assert.equal(exposureOf(cfg, { id: 'x1', title: 'whatever' }), 'off')
  assert.ok(resolveWorkspace([{ id: '1b21', title: 'xia', path: 'D:\\xia', sessionIds: [] }], 'XIA'))
  const lines = renderEvents([{ type: 'event', event: { type: 'tool/result', seq: 1, data: {} } }])
  assert.match(lines[0], /没有可读消息/, '纯工具事件页要有占位而不是空信')
})
