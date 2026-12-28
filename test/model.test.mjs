import assert from 'node:assert/strict'
import { test } from 'node:test'
import { modelOf, modelCatalog } from '../lib/session-view.js'
import { execute, findModelMatches } from '../lib/commands.js'
import { parseCommand } from '../lib/parser.js'
import { DEFAULTS } from '../lib/config.js'

const SID = 'session-bbbb2222333344445555666677778888'
const cat = {
  default: { provider: 'deepseek', model: 'v4-pro' },
  providers: [
    { id: 'deepseek', name: 'DeepSeek', models: [{ id: 'v4-pro', name: 'V4 Pro' }, { id: 'v4-flash', name: 'V4 Flash' }] },
    { id: 'openai', name: 'OpenAI', models: [{ id: 'gpt-5', name: 'GPT-5' }] },
  ],
  failures: [{ id: 'broken', name: 'Broken', message: 'key 失效' }],
}

test('modelOf：lastUsed 优先、pending 次之、全空回退空串', () => {
  assert.equal(modelOf({ projections: { values: { modelSelection: { lastUsed: { provider: 'a', model: 'x' }, pending: { provider: 'b', model: 'y' } } } } }), 'a/x')
  assert.equal(modelOf({ projections: { values: { modelSelection: { lastUsed: null, pending: { provider: 'b', model: 'y' } } } } }), 'b/y')
  assert.equal(modelOf({ projections: { values: {} } }, '默认/兜底'), '默认/兜底')
  assert.equal(modelOf({}), '')
})

test('modelCatalog：服务异常回 null 不炸', async () => {
  assert.equal(await modelCatalog({ sessionController: { modelCatalog: async () => { throw new Error('没挂') } } }), null)
  assert.deepEqual(await modelCatalog({ sessionController: { modelCatalog: async () => cat } }), cat)
})

test('findModelMatches：全等 > 包含，强命中屏蔽弱命中', () => {
  assert.deepEqual(findModelMatches(cat, 'deepseek/v4-pro'), [{ provider: 'deepseek', model: 'v4-pro' }])
  assert.deepEqual(findModelMatches(cat, 'v4-flash'), [{ provider: 'deepseek', model: 'v4-flash' }])
  assert.deepEqual(findModelMatches(cat, 'flash'), [{ provider: 'deepseek', model: 'v4-flash' }], '弱命中唯一可直接用')
  assert.equal(findModelMatches(cat, 'v4').length, 2, '多命中留给上层报候选')
  assert.deepEqual(findModelMatches(cat, 'gpt'), [{ provider: 'openai', model: 'gpt-5' }], 'id 包含算弱命中')
  assert.deepEqual(findModelMatches(cat, 'PRO'), [{ provider: 'deepseek', model: 'v4-pro' }], '大小写不敏感')
  assert.equal(findModelMatches(cat, 'nope').length, 0)
})

/** 命令面：假 ctx 带 sessionController（list + modelCatalog + selectModel）与 workspaceRegistry。 */
function fakeCtx({ allowSelect = true, catalogFails = false } = {}) {
  const selected = []
  return {
    selected,
    ctx: {
      workspaceRegistry: { list: () => [{ id: 'ws-b', title: 'minha', path: 'D:\\p', sessionIds: [SID] }] },
      sessionController: {
        list: async () => ({ items: [{ sessionId: SID, projections: { values: { title: '干活', modelSelection: { lastUsed: { provider: 'deepseek', model: 'v4-flash' }, pending: null } } }, running: false, blank: false, agentAvailable: true, cwd: 'D:\\p', updatedAt: Date.now() }] }),
        modelCatalog: async () => { if (catalogFails) throw new Error('服务缺席'); return cat },
        selectModel: async (req) => { if (!allowSelect) return { error: { message: '模型不存在' } }; selected.push(req); return { selected: req } },
      },
    },
  }
}
const run = (ctx, text, over = {}) => execute({
  ctx, config: structuredClone(DEFAULTS), state: { tasks: {}, grants: {}, outbox: {} },
  command: parseCommand(text), startedAt: Date.now(),
  inbound: { from: 'boss@qq.com', messageId: 'm1', references: [], attachments: [] },
  ...over,
})

test('models：默认标记 ★、目录失败也如实列', async () => {
  const { ctx } = fakeCtx()
  const r = await run(ctx, 'models')
  assert.match(r.body, /默认：deepseek\/v4-pro/)
  assert.match(r.body, /★ deepseek\/v4-pro/)
  assert.match(r.body, /⚠ Broken.*key 失效/s)
  assert.match(r.body, /更换：model <会话短ID>/)
  const off = await run(fakeCtx({ catalogFails: true }).ctx, 'models')
  assert.match(off.body, /读取失败/)
})

test('model 查询：投影里有就直接报', async () => {
  const { ctx } = fakeCtx()
  const r = await run(ctx, 'model bbbb2222')
  assert.match(r.body, /当前模型：deepseek\/v4-flash/)
})

test('model 切换：唯一命中走 selectModel，exec 白名单与拒绝路径都在', async () => {
  const { ctx, selected } = fakeCtx()
  const r = await run(ctx, 'model bbbb2222 gpt')
  assert.deepEqual(selected, [{ sessionId: SID, provider: 'openai', model: 'gpt-5' }])
  assert.match(r.body, /下一回合起用 openai\/gpt-5/)
  // 多命中 → 报候选不猜
  const amb = await run(ctx, 'model bbbb2222 v4')
  assert.match(amb.body, /匹配到 2 个/)
  // 无匹配
  assert.match((await run(ctx, 'model bbbb2222 zen')).body, /没有匹配/)
  // 服务侧拒绝
  const denied = await run(fakeCtx({ allowSelect: false }).ctx, 'model bbbb2222 gpt')
  assert.match(denied.body, /切换被拒/)
  // 工作区白名单拦截
  const cfgd = structuredClone(DEFAULTS)
  cfgd.exec.allowWorkspaces = ['别的']
  const gated = await execute({
    ctx, config: cfgd, state: { tasks: {}, grants: {}, outbox: {} },
    command: parseCommand('model bbbb2222 gpt'), startedAt: Date.now(),
    inbound: { from: 'boss@qq.com', messageId: 'm1', references: [], attachments: [] },
  })
  assert.match(gated.body, /不在 exec.allowWorkspaces/)
})
