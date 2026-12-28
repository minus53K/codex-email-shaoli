import assert from 'node:assert/strict'
import { test } from 'node:test'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { createHash } from 'node:crypto'
import { guard, sanitizeDraft, makeApi } from '../lib/webapi.js'
import { DEFAULTS } from '../lib/config.js'

/** 造一个假 req/res：req 是流式 body，res 捕获 writeHead/end。 */
function mockReq({ method = 'GET', host = '127.0.0.1:3080', json = null, contentType = 'application/json', secFetch = 'same-origin', origin }) {
  const req = new EventEmitter()
  req.method = method
  req.headers = { host, ...(contentType ? { 'content-type': contentType } : {}), ...(secFetch ? { 'sec-fetch-site': secFetch } : {}), ...(origin ? { origin } : {}) }
  if (json !== null) setImmediate(() => { req.emit('data', Buffer.from(JSON.stringify(json))); req.emit('end') })
  else setImmediate(() => req.emit('end'))
  return req
}
function mockRes() {
  return { code: null, headers: null, body: '', writeHead(code, headers) { this.code = code; this.headers = headers }, end(b) { this.body = b } }
}

const current = () => structuredClone(DEFAULTS)

test('guard：只认回环 Host', () => {
  assert.equal(guard(mockReq({ host: '127.0.0.1:3080' })), null)
  assert.equal(guard(mockReq({ host: 'localhost' })), null)
  assert.equal(guard(mockReq({ host: '[::1]' })), null)
  assert.equal(guard(mockReq({ host: '192.168.1.5:3080' })), 'host')
  assert.equal(guard(mockReq({ host: 'evil.example.com' })), 'host')
})

test('guard：写请求要求 JSON 体与同源', () => {
  assert.equal(guard(mockReq({ method: 'POST', contentType: 'text/plain' }), { write: true }), 'content-type')
  assert.equal(guard(mockReq({ method: 'POST', secFetch: 'cross-site' }), { write: true }), 'origin')
  assert.equal(guard(mockReq({ method: 'POST', origin: 'http://evil.com' }), { write: true }), 'origin')
  assert.equal(guard(mockReq({ method: 'POST', origin: 'http://127.0.0.1:3080' }), { write: true }), null)
})

test('sanitizeDraft：白名单外字段丢弃、口令空不覆盖、邮箱小写去重、数值夹逼', () => {
  const cur = current()
  const clean = sanitizeDraft({
    enabled: true, awayMode: true,
    evil: { anything: 1 },
    smtp: { pass: '   ', user: 'BOSS@qq.com', host: 'smtp.qq.com', port: 99999, fromName: 'ok' },
    operator: { allowFrom: [' A@X.com ', 'a@x.com', 'b@y.com', 'nope'] },
    limits: { maxPerMinute: -5, bodyMaxChars: 'not-a-number' },
    logExposure: { default: 'full', workspaces: { minha: 'full', ghost: 'sideways' } },
    notify: { bodyTemplate: 'x'.repeat(9999) },
  }, cur)
  assert.equal(clean.evil, undefined)
  assert.equal(clean.smtp.pass, undefined, '空口令 = 保持原值')
  assert.equal(clean.smtp.port, 65535, '端口夹到上限')
  assert.deepEqual(clean.operator.allowFrom, ['a@x.com', 'b@y.com'])
  assert.equal(clean.limits.maxPerMinute, 0)
  assert.equal(clean.limits.bodyMaxChars, 4000, '非数值回落到安全默认')
  assert.deepEqual(clean.logExposure.workspaces, { minha: 'full' }, '非法档位被拒')
  assert.equal(clean.notify.bodyTemplate.length, 2000, '模板限长')
})

test('GET /config 不回显任何凭据，且带就绪/运行时视图', async () => {
  const cfg = current()
  cfg.imap.pass = 'secret-imap'; cfg.smtp.pass = 'secret-smtp'; cfg.operator.keyHash = 'f'.repeat(64)
  const api = makeApi({
    loadConfig: () => cfg, saveConfig: () => {}, getState: () => ({ imap: { lastUid: 9 }, tasks: {}, gate: {} }),
    saveState: () => {}, logger: { info() {}, warn() {} }, workspacesProvider: () => [{ id: 'w1', title: 'minha' }],
  })
  const res = mockRes()
  await api.handleConfig(mockReq({ method: 'GET' }), res)
  assert.equal(res.code, 200)
  const text = res.body
  assert.doesNotMatch(text, /secret-/, '响应绝不带明文凭据')
  assert.doesNotMatch(text, new RegExp('f'.repeat(64)), '不回显口令哈希')
  const payload = JSON.parse(text)
  assert.equal(payload.workspaces[0].title, 'minha')
  assert.equal(payload.runtime.lastUid, 9)
})

test('POST /config 走守卫；非回环 403', async () => {
  const api = makeApi({ loadConfig: current, saveConfig: () => {}, getState: () => ({}), saveState: () => {}, logger: { info() {}, warn() {} } })
  const res = mockRes()
  await api.handleConfig(mockReq({ method: 'POST', host: '192.168.0.9', json: { config: { enabled: true } } }), res)
  assert.equal(res.code, 403)
})

test('事故回归：面板把脱敏视图原样回传时，真实凭据毫发无损', async () => {
  const cfg = current()
  cfg.smtp.pass = 'real-auth-code'
  cfg.imap.pass = 'real-auth-code'
  cfg.operator.keyHash = createHash('sha256').update('RealKey123').digest('hex')
  let saved = null
  const api = makeApi({
    loadConfig: () => cfg, saveConfig: (c) => { saved = c }, getState: () => ({ imap: {}, tasks: {}, gate: {} }),
    saveState: () => {}, logger: { info() {}, warn() {} },
  })
  // 模拟旧版面板的错误行为：publicConfig 的 mask 串整个当 draft 提交
  const res = mockRes()
  await api.handleConfig(mockReq({ method: 'POST', json: { config: {
    smtp: { host: 'smtp.qq.com', user: 'bot@qq.com', pass: '(16 字符，已配置)', port: 465 },
    imap: { pass: '(16 字符，已配置)' },
    operator: { allowFrom: ['boss@qq.com'], keyHash: '(abc12345…, 已配置)' },
    awayMode: true,
  } } }), res)
  assert.equal(res.code, 200)
  assert.equal(saved.smtp.pass, 'real-auth-code', '占位符绝不覆盖真授权码')
  assert.equal(saved.imap.pass, 'real-auth-code')
  assert.equal(saved.operator.keyHash, cfg.operator.keyHash, 'keyHash 不在白名单，mask 串更进不来')
  assert.equal(saved.awayMode, true, '正常字段照写')
})

test('POST /keygen 换新哈希并一次性返回明文', async () => {
  const cfg = current()
  let saved = null
  const state = { gate: { keyFails: 5, lockedUntil: Date.now() + 9e9 } }
  const api = makeApi({ loadConfig: () => cfg, saveConfig: (c) => { saved = c }, getState: () => state, saveState: () => {}, logger: { info() {}, warn() {} } })
  const res = mockRes()
  await api.handleKeygen(mockReq({ method: 'POST', json: {} }), res)
  const out = JSON.parse(res.body)
  assert.match(out.key, /^[A-Za-z0-9]{20}$/)
  assert.equal(saved.operator.keyHash, createHash('sha256').update(out.key).digest('hex'))
  assert.equal(state.gate.keyFails, 0, '轮换解锁')
  assert.equal(state.gate.lockedUntil, null)
})

test('GET view 暴露权限档位目录与工作区当前设定', async () => {
  const api = makeApi({
    loadConfig: current, saveConfig: () => {}, getState: () => ({}), saveState: () => {}, logger: { info() {}, warn() {} },
    workspacesProvider: () => [{ id: 'ws-minha', title: 'minha' }],
    presetsProvider: () => [{ value: 'workspace-write', name: 'workspace-write', description: 'x' }, { value: 'danger-full-access', name: 'danger-full-access', description: 'y' }],
  })
  const res = mockRes()
  await api.handleConfig(mockReq({ method: 'GET' }), res)
  const out = JSON.parse(res.body)
  assert.equal(out.presets.length, 2)
  assert.equal(out.workspaces[0].permTier, '', '未设定时为空串（面板显示跟随默认）')
})

test('POST 权限表消毒：合法档位保留，怪值与非法名一律丢弃', async () => {
  let saved = null
  const api = makeApi({ loadConfig: current, saveConfig: (c) => { saved = c }, getState: () => ({}), saveState: () => {}, logger: { info() {}, warn() {} } })
  const res = mockRes()
  await api.handleConfig(mockReq({ method: 'POST', json: { config: {
    permissions: { byWorkspace: { 'ws-a': 'danger-full-access', 'ws-b': 'DROP ME!', 'ws-c': 123, 'ws-d': 'x'.repeat(99) } },
  } } }), res)
  assert.equal(res.code, 200)
  assert.deepEqual(saved.permissions.byWorkspace, { 'ws-a': 'danger-full-access' })
})

test('POST /test 缺凭据 400；不真发网络', async () => {
  const api = makeApi({ loadConfig: current, saveConfig: () => {}, getState: () => ({}), saveState: () => {}, logger: { info() {}, warn() {} } })
  const res = mockRes()
  await api.handleTest(mockReq({ method: 'POST', json: { config: {} } }), res)
  assert.equal(res.code, 400)
})
