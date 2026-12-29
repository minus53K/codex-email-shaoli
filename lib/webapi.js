/**
 * 设置界面的宿主侧 API（/codex-email-shaoli/*，走 webServer exact 路由）。
 *
 * 安全清单（把 dsh-email 被审出的洞当规范用）：
 * - Host 必须是回环名（LAN/公网来的请求一律 403：配置面只许本机）；
 * - POST 强制 application/json + Origin/Sec-Fetch-Site 同源；
 * - 任何响应不回显凭据：配置视图走 publicConfig，口令只回摘要；
 * - 请求体带大小上限，坏 JSON 不抛给框架。
 * 逻辑与胶水分离：makeApi(deps) 可离线单测，index.js 只负责挂载。
 */
import { randomBytes, createHash } from 'node:crypto'
import { sendMail } from './smtp.js'
import { mergeConfig, publicConfig, describeReadiness } from './config.js'
import { exposureOf, VERSION } from './commands.js'
import { forecastText } from './forecast.js'
import { quotaText } from './quota.js'
import { PLACEHOLDERS, DEFAULT_SUBJECT, DEFAULT_BODIES } from './templates.js'

const MAX_BODY = 256 * 1024
const LOOPBACK_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i
const ALLOWED = [
  'enabled', 'awayMode',
  ['smtp', ['host', 'port', 'secure', 'user', 'pass', 'from', 'fromName']],
  ['imap', ['host', 'port', 'secure', 'rejectUnauthorized', 'user', 'pass', 'mailbox', 'pollSeconds', 'tickTimeoutSeconds']],
  ['operator', ['allowFrom']],
  ['limits', ['minIntervalSeconds', 'maxPerMinute', 'bodyMaxChars', 'excerptChars', 'maxParts']],
  ['logExposure', ['default', 'workspaces', 'grantMinutes']],
  ['exec', ['taskTimeoutMinutes', 'allowWorkspaces', 'allowStop', 'watchSliceSeconds', 'approvals']],
  ['permissions', ['byWorkspace']],
  ['attachments', ['enabled', 'maxBytes', 'maxFiles', 'blockExt']],
  ['agentTool', ['enabled', 'maxPerSession', 'maxChars', 'subjectPrefix']],
  ['watchdog', ['enabled', 'pollSeconds', 'onLock', 'onUnlock']],
  ['notify', ['enabled', 'events', 'includeSubagents', 'subjectTemplate', 'bodyTemplate', 'linkBase', 'confirmRestart']],
]
const EXPOSURE = new Set(['off', 'titles', 'full'])

const isObj = (v) => typeof v === 'object' && v !== null && !Array.isArray(v)
const num = (v, min, max, fallback) => {
  const n = Number(v)
  return Number.isFinite(n) ? Math.min(Math.max(n, min), max) : fallback
}

export function sendJson(response, code, value) {
  const body = JSON.stringify(value)
  response.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  response.end(body)
}

export function readJsonBody(request) {
  return new Promise((resolve) => {
    let size = 0
    const chunks = []
    request.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY) { request.destroy(); resolve(null); return }
      chunks.push(chunk)
    })
    request.on('end', () => {
      if (!chunks.length) return resolve({})
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))) } catch { resolve(null) }
    })
    request.on('error', () => resolve(null))
  })
}

/** 请求守卫：回环 Host 恒定；写请求再查 content-type 与同源信号。 */
export function guard(request, { write = false } = {}) {
  const host = String(request.headers?.host ?? '')
  if (!LOOPBACK_HOST.test(host)) return 'host'
  if (!write) return null
  if (!String(request.headers?.['content-type'] ?? '').includes('application/json')) return 'content-type'
  const site = String(request.headers?.['sec-fetch-site'] ?? '')
  if (site && site !== 'same-origin' && site !== 'none') return 'origin'
  const origin = String(request.headers?.origin ?? '')
  if (origin) {
    try { if (!LOOPBACK_HOST.test(new URL(origin).host)) return 'origin' } catch { return 'origin' }
  }
  return null
}

/** 脱敏视图的特征串——面板回传、脚本误投都不许进配置（事故复盘：占位符曾被当成真值写回）。 */
const MASK_SHAPE = /^\([^)]*已配置\)$/

/** 白名单化草稿：段与字段双层白名单；空口令或脱敏占位符 = 保持原值。 */
export function sanitizeDraft(draft, current) {
  const out = {}
  if (!isObj(draft)) return out
  if (isObj(draft.codex)) {
    const { workspaces, includeLocal, startup } = draft.codex
    out.codex = {}
    if (Array.isArray(workspaces)) out.codex.workspaces = workspaces.map(p => String(p).trim()).filter(Boolean).slice(0, 50)
    if (typeof includeLocal === 'boolean') out.codex.includeLocal = includeLocal
    if (typeof startup === 'boolean') out.codex.startup = startup
    if (typeof draft.codex.resetForecast === 'boolean') out.codex.resetForecast = draft.codex.resetForecast
    if (Number.isFinite(draft.codex.resetLeadMinutes)) out.codex.resetLeadMinutes = Math.round(num(draft.codex.resetLeadMinutes, 0, 240, 0))
  }
  const clampNum = num
  if (typeof draft.enabled === 'boolean') out.enabled = draft.enabled
  if (typeof draft.awayMode === 'boolean') out.awayMode = draft.awayMode
  for (const spec of ALLOWED) {
    const [key, fields] = Array.isArray(spec) ? spec : [spec, null]
    if (key === 'enabled' || key === 'awayMode') continue
    const src = draft[key]
    if (!isObj(src)) continue
    const sect = {}
    for (const [fk, fv] of Object.entries(src)) {
      // 字段级白名单：不在名单里的键（如 operator.keyHash）一律丢弃。
      if (fields && !fields.includes(fk)) continue
      if (fk === 'pass') {
        const s = String(fv ?? '')
        if (s.trim() && !MASK_SHAPE.test(s.trim())) sect.pass = s // 空串/占位符 = 不改
        continue
      }
      if (fk === 'pass') {
        const s = String(fv ?? '')
        if (s.trim()) sect.pass = s // 空串 = 不改；设置页永远读不回明文
        continue
      }
      if (fk === 'allowFrom') {
        const list = Array.isArray(fv) ? fv : String(fv ?? '').split(/[,，\n;；\s]+/)
        sect.allowFrom = [...new Set(list.map((x) => String(x).trim().toLowerCase()).filter((x) => x.includes('@')))]
        continue
      }
      if (fk === 'port') { sect.port = clampNum(fv, 1, 65535, current[key]?.port ?? 465); continue }
      if (fk === 'pollSeconds') { sect.pollSeconds = clampNum(fv, 15, 3600, 60); continue }
      if (fk === 'tickTimeoutSeconds') { sect.tickTimeoutSeconds = clampNum(fv, 30, 3600, 180); continue }
      if (fk === 'maxBytes') { sect.maxBytes = clampNum(fv, 1024, 100 * 1024 * 1024, 20 * 1024 * 1024); continue }
      if (fk === 'maxFiles') { sect.maxFiles = clampNum(fv, 1, 20, 5); continue }
      if (fk === 'minIntervalSeconds' || fk === 'maxPerMinute') { sect[fk] = clampNum(fv, 0, 600, 0); continue }
      if (fk === 'bodyMaxChars') { sect.bodyMaxChars = clampNum(fv, 500, 20000, 4000); continue }
      if (fk === 'excerptChars') { sect.excerptChars = clampNum(fv, 100, 4000, 700); continue }
      if (fk === 'maxParts') { sect.maxParts = clampNum(fv, 1, 20, 8); continue }
      if (fk === 'grantMinutes') { sect.grantMinutes = clampNum(fv, 5, 480, 30); continue }
      if (fk === 'taskTimeoutMinutes') { sect.taskTimeoutMinutes = clampNum(fv, 1, 720, 30); continue }
      if (fk === 'default' && key === 'logExposure' && EXPOSURE.has(fv)) { sect.default = fv; continue }
      if (fk === 'workspaces' && key === 'logExposure' && isObj(fv)) {
        const map = {}
        for (const [wk, wv] of Object.entries(fv)) if (EXPOSURE.has(wv) || wv === 'inherit') map[String(wk)] = wv === 'inherit' ? undefined : wv
        for (const [wk, wv] of Object.entries(map)) if (wv) sect.workspaces = { ...(sect.workspaces ?? {}), [wk]: wv }
        if (!sect.workspaces) sect.workspaces = {}
        continue
      }
      if (fk === 'events' && isObj(fv)) {
        sect.events = {}
        for (const ek of ['turnEnd', 'approval', 'question']) if (typeof fv[ek] === 'boolean') sect.events[ek] = fv[ek]
        continue
      }
      if (fk === 'subjectTemplate' || fk === 'bodyTemplate') { sect[fk] = String(fv ?? '').slice(0, 2000); continue }
      if (fk === 'blockExt' || fk === 'allowWorkspaces') {
        const list = Array.isArray(fv) ? fv : String(fv ?? '').split(/[,，\n;；\s]+/)
        sect[fk] = [...new Set(list.map((x) => String(x).trim()).filter(Boolean))].slice(0, 50)
        continue
      }
      if (fk === 'approvals' && key === 'exec' && isObj(fv)) {
        sect.approvals = { enabled: fv.enabled !== false, tokenMinutes: clampNum(fv.tokenMinutes, 1, 120, 15) }
        continue
      }
      if (fk === 'byWorkspace' && key === 'permissions' && isObj(fv)) {
        const map = {}
        for (const [wk, wv] of Object.entries(fv)) {
          if (typeof wv === 'string' && /^[a-z0-9][a-z0-9-]{0,47}$/.test(wv)) map[String(wk).slice(0, 80)] = wv
        }
        sect.byWorkspace = map
        continue
      }
      if (fk === 'maxPerSession') { sect.maxPerSession = clampNum(fv, 1, 500, 30); continue }
      if (fk === 'maxChars') { sect.maxChars = clampNum(fv, 200, 50000, 8000); continue }
      if (typeof fv === 'boolean' || (typeof fv === 'string' && fv.length <= 300)) sect[fk] = fv
    }
    if (Object.keys(sect).length) out[key] = sect
  }
  return out
}

/**
 * 组装四个 handler。deps = { loadConfig, saveConfig, getState, saveState, logger }
 * workspacesProvider 由 index 注入（返回 [{id,title}]，status 的授权编辑器用）。
 */
export function makeApi(deps) {
  const view = () => {
    const cfg = deps.loadConfig()
    const state = deps.getState()
    const workspaces = (deps.workspacesProvider?.() ?? []).map((w) => ({
      id: String(w.id), title: w.title, hasExposure: !!(cfg.logExposure.workspaces[w.id] || cfg.logExposure.workspaces[w.title]), exposure: exposureOf(cfg, { id: String(w.id), title: w.title ?? '' }),
      permTier: cfg.permissions?.byWorkspace?.[String(w.id)] ?? cfg.permissions?.byWorkspace?.[w.title] ?? '',
    }))
    return {
      ok: true,
      config: publicConfig(cfg),
      ready: describeReadiness(cfg).length === 0,
      missing: describeReadiness(cfg),
      workspaces,
      presets: deps.presetsProvider?.() ?? [],
      templates: {
        placeholders: PLACEHOLDERS.map((p) => `{${p.key}} — ${p.desc}`),
        defaults: { subject: DEFAULT_SUBJECT, ...DEFAULT_BODIES },
      },
      runtime: {
        ...deps.runtime?.(),
        lastTick: state.imap?.lastTick ?? null,
        lastUid: state.imap?.lastUid ?? null,
        notifyCount: state.notify?.count ?? 0,
        watchingTasks: Object.values(state.tasks ?? {}).filter((t) => t.status === 'watching').length,
        keyLockedUntil: state.gate?.lockedUntil ?? null,
        watchdog: state.watchdog ?? null,
        platform: process.platform,
        version: VERSION,
        quota: quotaText(state),
        forecast: forecastText(state, cfg),
      },
    }
  }

  const handleConfig = async (request, response) => {
    if (request.method === 'GET') {
      if (guard(request)) return sendJson(response, 403, { ok: false, error: 'forbidden' })
      return sendJson(response, 200, view())
    }
    if (request.method !== 'POST') return sendJson(response, 405, { ok: false, error: 'use GET or POST' })
    if (guard(request, { write: true })) return sendJson(response, 403, { ok: false, error: 'forbidden' })
    const body = await readJsonBody(request)
    if (!isObj(body)) return sendJson(response, 400, { ok: false, error: '请求体不是合法 JSON' })
    const current = deps.loadConfig()
    const clean = sanitizeDraft(isObj(body.config) ? body.config : body, current)
    const merged = mergeConfig(current, clean)
    if (clean.smtp?.user) merged.imap.user = merged.smtp.user = clean.smtp.user.trim()
    if (isObj(body.config?.permissions?.byWorkspace)) merged.permissions.byWorkspace = clean.permissions?.byWorkspace || {}
    if (isObj(body.config?.logExposure?.workspaces)) merged.logExposure.workspaces = clean.logExposure?.workspaces || {}
    if (clean.smtp?.pass) merged.imap.pass = merged.smtp.pass = clean.smtp.pass.trim()
    try { deps.saveConfig(merged) }
    catch (e) { return sendJson(response, 400, { ok: false, error: e.message }) }
    deps.logger?.info?.('[shaoli] 设置已更新（来自本机设置页）')
    return sendJson(response, 200, view())
  }

  const handleKeygen = async (request, response) => {
    if (request.method !== 'POST') return sendJson(response, 405, { ok: false, error: 'use POST' })
    if (guard(request, { write: true })) return sendJson(response, 403, { ok: false, error: 'forbidden' })
    // base64url 去符号后可能不足 20 位（事故：曾生成 19 位）——循环补足再截。
    let key = ''
    while (key.length < 20) key += randomBytes(12).toString('base64url').replace(/[^A-Za-z0-9]/g, '')
    key = key.slice(0, 20)
    const current = deps.loadConfig()
    current.operator.keyHash = createHash('sha256').update(key).digest('hex')
    current.operator.keyRotatedAt = new Date().toISOString()
    deps.saveConfig(current)
    const state = deps.getState()
    state.gate = { keyFails: 0, lastFailAt: null, lockedUntil: null }
    deps.saveState(state)
    // 明文只出现在这一次响应里；页面负责提醒用户保存。
    return sendJson(response, 200, { ok: true, key, hint: '#k:' + key })
  }

  const handleTest = async (request, response) => {
    if (request.method !== 'POST') return sendJson(response, 405, { ok: false, error: 'use POST' })
    if (guard(request, { write: true })) return sendJson(response, 403, { ok: false, error: 'forbidden' })
    const body = await readJsonBody(request)
    if (!isObj(body)) return sendJson(response, 400, { ok: false, error: '请求体不是合法 JSON' })
    const current = deps.loadConfig()
    const draft = mergeConfig(current, sanitizeDraft(isObj(body.config) ? body.config : {}, current))
    deps.validateMail?.(draft)
    const to = draft.operator.allowFrom?.[0]
    if (!draft.smtp.user || !draft.smtp.pass || !to) {
      return sendJson(response, 400, { ok: false, error: '账号、授权码或白名单收件人还没填' })
    }
    try {
      const result = await sendMail({
        host: draft.smtp.host, port: draft.smtp.port, secure: draft.smtp.secure,
        rejectUnauthorized: draft.smtp.rejectUnauthorized !== false, allowInsecure: draft.smtp.allowInsecure === true,
        user: draft.smtp.user, pass: draft.smtp.pass, from: draft.smtp.from || draft.smtp.user,
        fromName: draft.smtp.fromName, to: [to],
        subject: '[shaoli] 设置页测试邮件',
        text: '这封信验证了发信通道。请先保存设置并启用少鵹，等本机面板显示收信就绪，再从白名单邮箱回复两行验证收信。\n\n#k:你的任务口令\nstatus\n\n把第一行冒号后的文字替换成任务口令，切勿填写 QQ 邮箱授权码。',
        headers: { 'X-Dsh-Shaoli': 'settings-test' },
      })
      return sendJson(response, 200, { ok: true, messageId: result.messageId, to })
    } catch (error) {
      return sendJson(response, 500, { ok: false, error: String(error?.message ?? error) })
    }
  }

  return { handleConfig, handleKeygen, handleTest }
}
