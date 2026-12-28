import assert from 'node:assert/strict'
import { test } from 'node:test'
import { stripQuoted, extractKey, parseMail, normalizeRichText } from '../lib/mime.js'
import { parseCommand } from '../lib/parser.js'

test('富文本补救：实体/NBSP/零宽/标签残留（0.14.1 事故回归）', () => {
  assert.equal(normalizeRichText('log&nbsp;0a4f322f'), 'log 0a4f322f')
  assert.equal(normalizeRichText('log 0a4f322f'), 'log 0a4f322f', '真实 NBSP 字符')
  assert.equal(normalizeRichText('ls　minha'), 'ls minha', '全角空格')
  assert.equal(normalizeRichText('#k:ab‍c1'), '#k:abc1', '零宽字符删除')
  const htmlish = '<div>#k:test</div><div>help&nbsp;me<br>请查 &amp; 保留</div>'
  const out = normalizeRichText(htmlish)
  assert.ok(!out.includes('<div>'), '标签剥净')
  assert.match(out, /#k:test\nhelp me\n请查 &amp; 保留/)
  assert.ok(out.includes('&amp;'), '非空白实体不动，防止篡改语义')
  assert.equal(normalizeRichText('A & B 两个&rsquo;引号'), 'A & B 两个’引号')
  // 纯普通信完全不受影响
  assert.equal(normalizeRichText('new minha 正常命令 <3 喜欢'), 'new minha 正常命令 <3 喜欢')
})

test('端到端：QQ 富文本信（仅 HTML part）→ log 命令可解析', async () => {
  const raw = [
    'From: =?UTF-8?B?5Z2i5Li7?= <boss@qq.com>',
    'To: bot@qq.com',
    'Subject: =?UTF-8?B?5p+l6K+i?=',
    'Message-ID: <rich-1@qq.com>',
    'Date: Sat, 13 Dec 2026 10:00:00 +0800',
    'MIME-Version: 1.0',
    'Content-Type: text/html; charset=utf-8',
    '',
    '<div style="font-size:14px">#k:P5TEST&nbsp;key123</div><div>log&nbsp;0a4f322f</div>',
  ].join('\r\n')
  const parsed = await parseMail(Buffer.from(raw, 'utf8'))
  assert.match(parsed.text, /#k:P5TEST key123/, 'NBSP 实体已还原')
  const key = extractKey(parsed.stripped)
  assert.equal(key.key, 'P5TEST', '口令值遇实体也能取')
  const cmd = parseCommand(key.text)
  assert.equal(cmd.ok, true, 'log 命令正确解析')
  assert.equal(cmd.name, 'log')
  assert.deepEqual(cmd.argv, ['0a4f322f'])
})

test('stripQuoted：QQ「原始邮件」分隔', () => {
  const text = 'ls minha\n\n---- 原始邮件 ----\n发件人：某人\n正文一堆'
  assert.equal(stripQuoted(text), 'ls minha')
})

test('stripQuoted：中文「在 … 写道：」与英文 On … wrote:', () => {
  assert.equal(stripQuoted('ws\n在 张三 <z@q.com> 写道：\n旧话'), 'ws')
  assert.equal(stripQuoted('ws\nOn Mon, 1 Jan 2026, xx <a@b.c> wrote:\nold'), 'ws')
})

test('stripQuoted：> 引用与 QQ 的「W >」前缀', () => {
  assert.equal(stripQuoted('status\n> 上一封\n>> 再上一封'), 'status')
  assert.equal(stripQuoted('status\nW > 转发的旧信'), 'status')
})

test('stripQuoted：正文无引用时原样（保留内部空行）', () => {
  assert.equal(stripQuoted('help\n\n第二段'), 'help\n\n第二段')
})

test('extractKey：首行口令（全角冒号与空格兼容）', () => {
  const r = extractKey('#k：abc123\nls minha')
  assert.equal(r.key, 'abc123')
  assert.equal(r.text, 'ls minha')
})

test('extractKey：口令在引用剥离后的文本里被正确提取', () => {
  const r = extractKey(stripQuoted('#k:K9mZx2\nws\n---- 原始邮件 ----\n#k:旧口令残留\n旧命令'))
  assert.equal(r.key, 'K9mZx2')
  assert.equal(r.text, 'ws')
})

test('extractKey：没有口令行', () => {
  const r = extractKey('ws\n随便')
  assert.equal(r.key, null)
  assert.equal(r.text, 'ws\n随便')
})

const b64 = (s) => Buffer.from(s, 'utf8').toString('base64')

test('parseMail：真实形状的 multipart QQ 来信', async () => {
  const raw = [
    'From: =?UTF-8?B?' + b64('操作者') + '?= <boss@qq.com>',
    'To: bot@qq.com',
    'Subject: =?UTF-8?B?' + b64('遥控一下') + '?=',
    'Message-ID: <m-42@qq.com>',
    'In-Reply-To: <reply-7@smtp.qq.com>',
    'Date: Wed, 10 Dec 2026 09:00:00 +0800',
    'Content-Type: multipart/mixed; boundary="BOUND"',
    '',
    '--BOUND',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    b64('#k:TESTkey\nls minha\n\n---- 原始邮件 ----\n旧内容不要'),
    '--BOUND',
    'Content-Type: application/octet-stream; name="note.txt"',
    'Content-Disposition: attachment; filename="note.txt"',
    'Content-Transfer-Encoding: base64',
    '',
    b64('hello'),
    '--BOUND--',
    '',
  ].join('\r\n')
  const parsed = await parseMail(Buffer.from(raw, 'latin1'))
  assert.equal(parsed.from, 'boss@qq.com')
  assert.equal(parsed.subject, '遥控一下')
  assert.equal(parsed.messageId, 'm-42@qq.com')
  assert.equal(parsed.inReplyTo, 'reply-7@smtp.qq.com')
  const key = extractKey(parsed.stripped)
  assert.equal(key.key, 'TESTkey')
  assert.equal(key.text, 'ls minha')
  assert.equal(parsed.attachments.length, 1)
  assert.equal(parsed.attachments[0].filename, 'note.txt')
  assert.equal(parsed.attachments[0].size, 5)
})

test('parseMail：X-Dsh-Shaoli 自识头可读回（防回环依据）', async () => {
  const raw = [
    'From: bot@qq.com', 'To: boss@qq.com', 'Subject: hi',
    'X-Dsh-Shaoli: 1', 'Message-ID: <s1@qq.com>',
    'Content-Type: text/plain; charset=utf-8', '', 'echo',
  ].join('\r\n')
  const parsed = await parseMail(Buffer.from(raw, 'latin1'))
  assert.equal(parsed.headers['x-dsh-shaoli'], '1')
})
