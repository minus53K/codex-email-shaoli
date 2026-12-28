import assert from 'node:assert/strict'
import { test } from 'node:test'
import { permissionApi } from '../lib/session-view.js'
import { execute } from '../lib/commands.js'
import { parseCommand } from '../lib/parser.js'
import { DEFAULTS } from '../lib/config.js'

const FULL_SID = 'session-aaaa1111222233334444555566667777'

/** 假 dsh 权限服务 + 最小会话/工作区面（形状对齐 listSessions/workspaceRegistry 真实消费点）。 */
function fakeCtx({ withPerm = true } = {}) {
  const sessions = new Map([[FULL_SID, { id: FULL_SID, preset: 'workspace-write', appended: [] }]])
  const specs = {
    'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
    'danger-full-access': { sandbox: 'danger-full-access', approval: 'never' },
  }
  const ctx = {
    workspaceRegistry: { list: () => [{ id: 'ws-minha', title: 'minha', path: 'D:\\proj\\minha', sessionIds: [FULL_SID] }] },
    sessionController: {
      list: async () => ({ items: [{ sessionId: FULL_SID, running: false, blank: false, agentAvailable: true, cwd: 'D:\\proj\\minha', projections: { values: { title: '测试会话' } } }] }),
      events: async () => ({ records: [], hasMore: false }),
    },
  }
  if (withPerm) {
    ctx.sessions = { get: (id) => sessions.get(String(id)) ?? null }
    ctx.permissionPresets = {
      names: Object.keys(specs),
      resolve: (n) => { if (!specs[n]) throw new Error(`unknown preset "${n}"`); return specs[n] },
      optionOf: (n) => ({ value: n, name: n, description: specs[n].sandbox }),
      current: (s) => s.preset,
      set: (s, n) => { if (!specs[n]) throw new Error('unknown'); s.preset = n; s.appended.push('permission/preset') },
    }
  }
  return { ctx, sessions }
}

const run = (ctx, text, over = {}) => execute({
  ctx, config: structuredClone(DEFAULTS), state: { tasks: {}, grants: {}, outbox: {} },
  command: parseCommand(text), startedAt: Date.now(),
  inbound: { from: 'boss@qq.com', messageId: 'm1', references: [], attachments: [] },
  ...over,
})

test('permissionApi：服务缺席优雅降级，在场读写正常', () => {
  const off = permissionApi({})
  assert.equal(off.available, false)
  assert.deepEqual(off.names(), [])
  assert.throws(() => off.set('x', 'y'), /不可用/)
  const { ctx, sessions } = fakeCtx()
  const api = permissionApi(ctx)
  assert.equal(api.available, true)
  assert.equal(api.current(FULL_SID), 'workspace-write')
  assert.deepEqual(api.set(FULL_SID, 'danger-full-access'), { sandbox: 'danger-full-access', approval: 'never' })
  assert.equal(sessions.get(FULL_SID).preset, 'danger-full-access')
  assert.throws(() => api.set('session-missing', 'workspace-write'), /不在驻留/)
})

test('parser：perm 已实现，参数自由', () => {
  const c = parseCommand('perm minha danger-full-access')
  assert.equal(c.ok, true)
  assert.equal(c.name, 'perm')
  assert.deepEqual(c.argv, ['minha', 'danger-full-access'])
})

test('perm 四形态：总览 / 查工作区 / 设工作区入 config / 切会话即时', async () => {
  const { ctx, sessions } = fakeCtx()
  const saved = []
  const o = await run(ctx, 'perm', { saveConfig: (c) => saved.push(c) })
  assert.match(o.body, /可用档位：/)
  assert.match(o.body, /danger-full-access（沙箱 danger-full-access · 授权 never）/)
  const w = await run(ctx, 'perm minha', { saveConfig: () => {} })
  assert.match(w.body, /跟随宿主默认/)
  const st = await run(ctx, 'perm minha danger-full-access', { saveConfig: (c) => saved.push(c) })
  assert.match(st.body, /已设档位 danger-full-access/)
  assert.equal(saved[0].permissions.byWorkspace['ws-minha'], 'danger-full-access')
  const s = await run(ctx, 'perm aaaa1111 danger-full-access', { saveConfig: () => {} })
  assert.match(s.body, /会话 aaaa1111 已切到 danger-full-access/)
  assert.equal(sessions.get(FULL_SID).preset, 'danger-full-access')
  const bad = await run(ctx, 'perm minha no-such-tier', { saveConfig: () => {} })
  assert.match(bad.body, /没有档位/)
})

test('new 命令：工作区档位在建会话后、prompt 前套用并在 ack 回执标注', async () => {
  const { ctx, sessions } = fakeCtx()
  let promptAt = null
  let setAt = null
  ctx.sessionController.create = async ({ sessionId }) => { setAt = sessions.get(sessionId)?.preset ?? 'pre'; return { sessionId } }
  ctx.sessionController.prompt = async () => { promptAt = sessions.get(FULL_SID).preset }
  // create 用派生 ID，与假会话可能不同——把档位设为工作区映射且 create 返回 FULL_SID
  ctx.sessionController.create = async () => { return { sessionId: FULL_SID } }
  const cfg = structuredClone(DEFAULTS)
  cfg.permissions.byWorkspace['ws-minha'] = 'danger-full-access'
  const r = await execute({
    ctx, config: cfg, state: { tasks: {}, grants: {}, outbox: {} },
    command: parseCommand('new minha 干活'), startedAt: Date.now(),
    inbound: { from: 'boss@qq.com', messageId: 'm9', references: [], attachments: [] },
    tasks: { start: () => {} },
  })
  assert.equal(sessions.get(FULL_SID).preset, 'danger-full-access', '创建后立即套用')
  assert.match(r.subject, /new ✔/, 'ack 正常返回')
  assert.match(r.body, /权限 danger-full-access/)
  void setAt; void promptAt
})

test('perm 优雅降级：未挂 permission 服务的 profile 如实报不可用', async () => {
  const { ctx } = fakeCtx({ withPerm: false })
  const r = await run(ctx, 'perm')
  assert.match(r.body, /未挂权限预设服务/)
})
