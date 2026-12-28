import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildMailTool } from '../lib/agentmail.js'
import { DEFAULTS } from '../lib/config.js'

function harness({ agentTool, allowFrom, preCounts = {} } = {}) {
  const config = structuredClone(DEFAULTS)
  config.enabled = true
  config.operator.allowFrom = allowFrom ?? ['boss@qq.com']
  if (agentTool) Object.assign(config.agentTool, agentTool)
  const state = { agentMail: { sessionCount: preCounts }, outbox: {} }
  const sent = []
  const tool = buildMailTool({
    ctx: {}, logger: { info() {}, warn() {} },
    getState: () => state, loadConfig: () => config, saveState: () => {},
    reply: async (o) => { sent.push(o); return { ok: true, messageId: 'am-1@x' } },
  })
  const exec = { agent: { session: { id: 'session-aaaa1111', header: { cwd: 'D:\\proj\\minha' } } }, signal: new AbortController().signal }
  return { tool, sent, state, exec, config }
}

test('工具形状：参数无收件人字段（根本发不给别人）', () => {
  const { tool } = harness()
  assert.equal(tool.name, 'shaoli_sendmail')
  assert.deepEqual(Object.keys(tool.parameters.properties), ['subject', 'text', 'attachments'])
  assert.deepEqual(tool.parameters.required, ['subject', 'text'])
  assert.ok(typeof tool.execute === 'function' && typeof tool.output.render === 'function')
})

test('附件通道：好文件带上、坏路径跳过留痕、空数组不碍事', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'shaoli-am-'))
  try {
    const good = join(dir, '报告 摘要.txt')
    writeFileSync(good, Buffer.from('附件内容 ✓', 'utf8'))
    const big = join(dir, 'big.bin')
    writeFileSync(big, Buffer.alloc(1024))
    const { tool, sent, config } = harness()
    config.attachments.maxBytes = 512
    config.attachments.maxFiles = 2
    const r = await tool.execute({
      subject: '带附件', text: '看附件',
      attachments: [good, join(dir, '不存在.txt'), big],
    }, { agent: { session: { id: 'session-aaaa1111' } }, signal: new AbortController().signal })
    assert.equal(r.ok, true)
    assert.equal(r.attached, 1)
    assert.equal(r.notes.length, 2, '坏路径与超限各记一条')
    assert.match(r.notes.join(' '), /不存在/)
    assert.match(r.notes.join(' '), /上限/)
    assert.equal(sent[0].attachments.length, 1)
    assert.equal(sent[0].attachments[0].filename, '报告 摘要.txt')
    assert.equal(sent[0].attachments[0].contentType, 'text/plain; charset=UTF-8')
    assert.equal(sent[0].attachments[0].content.toString('utf8'), '附件内容 ✓')
    // 空附件数组 → 走原纯文本路径
    const r2 = await tool.execute({ subject: '无附件', text: '纯文本', attachments: [] },
      { agent: { session: { id: 'session-aaaa1111' } }, signal: new AbortController().signal })
    assert.equal(r2.ok, true)
    assert.equal(sent[1].attachments.length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('正常发信：前缀、机主收件、来源行、follow-up 上下文、计数落账', async () => {
  const { tool, sent, state, exec } = harness()
  const r = await tool.execute({ subject: '部署完成', text: '生产环境已发布，一切正常。' }, exec)
  assert.equal(r.ok, true)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].to, 'boss@qq.com')
  assert.equal(sent[0].subject, '[agent] 部署完成')
  assert.match(sent[0].text, /生产环境已发布/)
  assert.match(sent[0].text, /来自会话 aaaa1111（minha）/)
  assert.match(sent[0].text, /回复本邮件＝给该会话发新指令/)
  assert.equal(sent[0].thread.context.followupSessionId, 'session-aaaa1111')
  assert.equal(state.agentMail.sessionCount['session-aaaa1111'], 1)
  assert.equal(state.agentMail.total, 1)
})

test('开关关闭 / 无机主邮箱 / 空正文 → 一律拒绝', async () => {
  const off = harness({ agentTool: { enabled: false } })
  assert.match((await off.tool.execute({ subject: 'a', text: 'b' }, off.exec)).error, /未启用/)
  const noTo = harness({ allowFrom: [] })
  assert.match((await noTo.tool.execute({ subject: 'a', text: 'b' }, noTo.exec)).error, /机主邮箱/)
  const empty = harness()
  assert.match((await empty.tool.execute({ subject: 'a', text: '   ' }, empty.exec)).error, /正文为空/)
  assert.equal(empty.sent.length, 0)
})

test('超长截断 + 每会话限额', async () => {
  const { tool, sent, exec } = harness({ agentTool: { maxChars: 100, maxPerSession: 2 } })
  const r = await tool.execute({ subject: '长', text: 'x'.repeat(500) }, exec)
  assert.equal(r.ok, true)
  assert.match(sent[0].text, /正文超长已截断/)
  const ok2 = await tool.execute({ subject: 'again', text: 'y' }, exec)
  assert.equal(ok2.ok, true)
  const capped = await tool.execute({ subject: 'once more', text: 'z' }, exec)
  assert.equal(capped.ok, false)
  assert.match(capped.error, /上限 2 封/)
  assert.equal(sent.length, 2, '超限的不再外发')
})

test('已 abort 的调用不发信；无会话上下文也能发（落 _ 计数）', async () => {
  const { tool, exec, config } = harness()
  void config
  const ac = new AbortController(); ac.abort()
  const r = await tool.execute({ subject: 'a', text: 'b' }, { ...exec, signal: ac.signal })
  assert.match(r.error, /取消/)
  const anon = harness()
  const r2 = await anon.tool.execute({ subject: 'a', text: 'b' }, { signal: new AbortController().signal })
  assert.equal(r2.ok, true)
  assert.equal(anon.state.agentMail.sessionCount._, 1)
  assert.equal(anon.sent[0].thread.context, undefined, '无会话则不挂 follow-up')
})
