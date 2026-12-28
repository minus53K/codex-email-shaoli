import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DEFAULTS } from '../lib/config.js'
import { reply, clampBody, resolveThread } from '../lib/outbox.js'
import { startFakeSmtp } from './_helpers.mjs'

const mkConfig = (port) => ({
  ...structuredClone(DEFAULTS),
  smtp: { ...DEFAULTS.smtp, host: '127.0.0.1', port, secure: false, allowInsecure: true, user: 'bot@qq.com', pass: 'authcode', from: 'bot@qq.com' },
  limits: { ...DEFAULTS.limits, maxPerMinute: 2, minIntervalSeconds: 0 },
})

test('回信带防回环头与线程头，正文 base64 UTF-8 无损', async () => {
  const fake = await startFakeSmtp()
  try {
    const config = mkConfig(fake.port)
    const state = { outbox: { lastSentAt: null, minuteCount: 0, minuteSince: null }, threads: {} }
    const logger = { info() {}, warn() {} }
    const r = await reply({
      config, state, logger, to: 'boss@qq.com',
      subject: '[shaoli] ls ✔ minha 的 3 个会话',
      text: '第一行中文正文\n第二行：✓ 通过',
      thread: { messageId: 'orig-1@qq.com', references: ['orig-0@qq.com'], context: undefined },
    })
    assert.equal(r.ok, true, r.error ?? 'sent')
    assert.equal(fake.received.length, 1)
    const { headers, body } = fake.decode(0)
    assert.match(headers, /X-Dsh-Shaoli: 1/)
    assert.match(headers, /In-Reply-To: <orig-1@qq\.com>/)
    assert.match(headers, /References: <orig-0@qq\.com> <orig-1@qq\.com>/, '原有 References 在前，被回信在后')
    assert.match(headers, /=\?UTF-8\?B\?/, '中文主题走 RFC2047')
    const subjectLine = (headers.match(/^Subject:\s*(.*)$/im) ?? [])[1] ?? ''
    const subjectMatch = subjectLine.match(/\?UTF-8\?B\?([A-Za-z0-9+/=]+)\?=/)
    const decodedSubject = subjectMatch ? Buffer.from(subjectMatch[1], 'base64').toString('utf8') : subjectLine
    assert.match(subjectLine, /=\?UTF-8\?B\?/, '中文主题走 RFC2047')
    assert.match(decodedSubject, new RegExp(`\\[sha-ref:${r.ref}\\]`), '主题尾带线程令牌')
    assert.match(body, new RegExp(`\\[sha-ref:${r.ref}\\]`), '正文尾带线程令牌（引用回复也能命中）')
    assert.match(body, /第二行：✓ 通过/, 'UTF-8 base64 往返无损')
    // 双键登记：ref + 我方 messageId 都能取到同一 entry
    assert.equal(state.threads[r.ref], state.threads[r.messageId])
    assert.equal(state.threads[r.ref].from, 'boss@qq.com')
    assert.equal(state.outbox.minuteCount, 1)
    // resolveThread：标准头命中 / 仅主题令牌命中（QQ 重写 Message-ID 场景）/ 陌生信
    assert.equal(resolveThread(state, { inReplyTo: r.messageId, references: [], subject: '', text: '' }).ref, r.ref)
    assert.equal(resolveThread(state, { inReplyTo: 'tencent_REWRITTEN@qq.com', references: [], subject: `Re: x [sha-ref:${r.ref}]`, text: '' }).ref, r.ref, 'In-Reply-To 被 QQ 重写时靠主题令牌续链')
    assert.equal(resolveThread(state, { inReplyTo: 'stranger@x', references: [], subject: 'hi', text: '' }), null)
  } finally {
    await fake.close()
  }
})

test('每分钟限流生效（设计 §5 出站护栏）', async () => {
  const fake = await startFakeSmtp()
  try {
    const config = mkConfig(fake.port)
    const state = { outbox: { lastSentAt: null, minuteCount: 0, minuteSince: null }, threads: {} }
    const logger = { info() {}, warn() {} }
    const a = await reply({ config, state, logger, to: 'boss@qq.com', subject: 'a', text: 'a', thread: {} })
    const b = await reply({ config, state, logger, to: 'boss@qq.com', subject: 'b', text: 'b', thread: {} })
    const c = await reply({ config, state, logger, to: 'boss@qq.com', subject: 'c', text: 'c', thread: {} })
    assert.equal(a.ok, true)
    assert.equal(b.ok, true)
    assert.equal(c.ok, false)
    assert.match(c.skipped, /上限/)
  } finally {
    await fake.close()
  }
})

test('clampBody 超长截断标记', () => {
  const long = 'x'.repeat(5000)
  const r = clampBody(long, 4000)
  assert.equal(r.truncated, true)
  assert.ok(r.body.length < 4200)
  assert.equal(clampBody('短', 4000).truncated, false)
})

test('带附件出站：multipart/mixed 结构、中文文件名双写、base64 往返无损', async () => {
  const fake = await startFakeSmtp()
  try {
    const config = mkConfig(fake.port)
    const state = { outbox: { lastSentAt: null, minuteCount: 0, minuteSince: null }, threads: {} }
    const logger = { info() {}, warn() {} }
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 255])
    const r = await reply({
      config, state, logger, to: 'boss@qq.com',
      subject: '[shaoli] 带附件测试', text: '正文中文', thread: {},
      attachments: [{ filename: '截图 1.png', content: png }],
    })
    assert.equal(r.ok, true, r.error ?? 'sent')
    const raw = fake.received[0]
    assert.match(raw, /Content-Type: multipart\/mixed; boundary="----=_Shaoli_[0-9a-f]+"/)
    assert.match(raw, /filename="__ 1\.png"/, '非 ASCII 字符逐个下划线兜底（空格保留）')
    assert.match(raw, /filename\*=UTF-8''%E6%88%AA%E5%9B%BE\+1\.png/, '中文名走 RFC5987')
    assert.match(raw, /Content-Type: image\/png/)
    assert.match(raw, /----=_Shaoli_[0-9a-f]+--$/, '收尾边界带 closing dashes')
    const attachmentSection = raw.match(/Content-Type: image\/png[\s\S]*?\r\n\r\n([\s\S]*?)\r\n--/)
    assert.ok(attachmentSection, '附件段存在')
    assert.deepEqual([...Buffer.from(attachmentSection[1].replace(/\r?\n/g, ''), 'base64')], [...png])
  } finally {
    await fake.close()
  }
})
