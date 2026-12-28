import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sanitizeFilename, isBlocked, stageAttachments, attachmentPromptBlock } from '../lib/attachments.js'
import { DEFAULTS } from '../lib/config.js'

const cfg = structuredClone(DEFAULTS)

test('sanitizeFilename：剥路径、去控制字符、防 ../ 逃逸', () => {
  assert.equal(sanitizeFilename('../../evil.exe'), 'evil.exe')
  assert.equal(sanitizeFilename('C:\\windows\\a b.png'), 'a_b.png')
  assert.equal(sanitizeFilename('报告\u0000\u001f2026.pdf'), '报告2026.pdf')
  assert.equal(sanitizeFilename('..'), 'file')
  assert.equal(sanitizeFilename(''), 'file')
})

test('isBlocked：内置可执行黑名单 + 自定义追加', () => {
  assert.equal(isBlocked('x.exe'), true)
  assert.equal(isBlocked('X.EXE'), true, '扩展名大小写不敏感')
  assert.equal(isBlocked('run.ps1'), true)
  assert.equal(isBlocked('code.js'), false, '.js/.sh 是常见合法载荷，只当文本读')
  assert.equal(isBlocked('data.zip', ['zip']), true)
})

test('stageAttachments：真落盘、路径可回读、图片标记', () => {
  const ws = mkdtempSync(join(tmpdir(), 'shaoli-ws-'))
  try {
    const r = stageAttachments({
      workspacePath: ws,
      config: cfg,
      attachments: [
        { filename: '截图 1.png', contentType: 'image/png', content: Buffer.from('png-bytes') },
        { filename: 'note.txt', contentType: 'text/plain', content: Buffer.from('hi') },
      ],
      subDir: 'mail123',
    })
    assert.equal(r.files.length, 2)
    assert.equal(r.files[0].kind, 'image')
    assert.equal(r.files[0].filename, '截图_1.png')
    assert.ok(r.files[0].path.includes(join('.shaoli', 'attachments', 'mail123')))
    assert.equal(readFileSync(r.files[0].path).toString(), 'png-bytes')
  } finally { rmSync(ws, { recursive: true, force: true }) }
})

test('stageAttachments：拦截/超限/超量/空体逐项降级，不抛异常', () => {
  const ws = mkdtempSync(join(tmpdir(), 'shaoli-ws-'))
  try {
    const r = stageAttachments({
      workspacePath: ws,
      config: { ...cfg, attachments: { ...cfg.attachments, maxBytes: 4, maxFiles: 2 } },
      attachments: [
        { filename: 'game.exe', contentType: 'application/x-msdownload', content: Buffer.from('MZ') },
        { filename: 'big.bin', contentType: 'application/octet-stream', content: Buffer.from('123456789') },
        { filename: 'empty.txt', contentType: 'text/plain', content: null },
        { filename: 'ok1.txt', contentType: 'text/plain', content: Buffer.from('ab') },
        { filename: 'ok2.txt', contentType: 'text/plain', content: Buffer.from('cd') },
        { filename: 'ok3.txt', contentType: 'text/plain', content: Buffer.from('ef') },
      ],
      subDir: 'mail9',
    })
    assert.equal(r.files.length, 2)
    const reasons = r.skipped.map((s) => s.reason).join('；')
    assert.match(reasons, /可执行/)
    assert.match(reasons, /超过单文件上限/)
    assert.match(reasons, /空内容/)
    assert.match(reasons, /超过单封上限/)
  } finally { rmSync(ws, { recursive: true, force: true }) }
})

test('stageAttachments：重名加 _1 序号；无工作区路径全跳过；disabled 直接说明', () => {
  const ws = mkdtempSync(join(tmpdir(), 'shaoli-ws-'))
  try {
    const dup = stageAttachments({
      workspacePath: ws, config: cfg, subDir: 'd',
      attachments: [
        { filename: 'a.txt', contentType: 'text/plain', content: Buffer.from('1') },
        { filename: 'a.txt', contentType: 'text/plain', content: Buffer.from('2') },
      ],
    })
    assert.equal(dup.files[1].filename, 'a_1.txt')
    assert.equal(existsSync(dup.files[0].path), true)
    assert.equal(existsSync(dup.files[1].path), true)

    const nowhere = stageAttachments({ workspacePath: undefined, config: cfg, attachments: [{ filename: 'a.txt', content: Buffer.from('1') }] })
    assert.equal(nowhere.files.length, 0)
    assert.equal(nowhere.skipped.length, 1)

    const off = stageAttachments({ workspacePath: ws, config: { ...cfg, attachments: { ...cfg.attachments, enabled: false } }, attachments: [{ filename: 'a.txt', content: Buffer.from('1') }] })
    assert.equal(off.files.length, 0)
    assert.equal(off.note, '附件功能未启用')
  } finally { rmSync(ws, { recursive: true, force: true }) }
})

test('attachmentPromptBlock：路径与跳过项都如实上报', () => {
  const block = attachmentPromptBlock({
    files: [{ path: 'D:\\ws\\.shaoli\\attachments\\m\\a.png', filename: 'a.png', bytes: 9, kind: 'image' }],
    skipped: [{ filename: 'x.exe', reason: '可执行/脚本类型已拦截' }],
  })
  assert.match(block, /read \/ read_image 工具读取/)
  assert.match(block, /a\.png.*图片.*9 字节/)
  assert.match(block, /已跳过.*x\.exe/)
  assert.equal(attachmentPromptBlock({ files: [], skipped: [] }), '')
})
