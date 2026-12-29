import { monitorQuota } from './quota.js'
import { monitorForecast } from './forecast.js'
let stopForecast
import { notifyDesktopTurns } from './desktop-notify.js'
let stopQuota
import { homedir } from 'node:os'
import { createServer } from 'node:http'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { join, isAbsolute, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { ensureConfig, saveConfig, describeReadiness } from './config.js'
import { loadState, saveState } from './state.js'
import { Controller } from './controller.js'
import { MailboxLoop } from './mailbox.js'
import { TaskRunner } from './tasks.js'
import { Notifier } from './notify.js'
import { ApprovalRelay } from './approvals.js'
import { Watchdog } from './watchdog.js'
import { buildMailTool } from './agentmail.js'
import { makeApi, sendJson } from './webapi.js'
import { permissionApi } from './session-view.js'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const port = 17361
const origin = 'http://127.0.0.1:' + port
const state = loadState()
const config = ensureConfig()

let timer
let errorMessage = ''
const loadConfig = () => structuredClone(config)
const deps = { logger: console, getState: () => state, saveState, loadConfig, loadConfigFresh: loadConfig,
  startedAt: Date.now(), saveConfig: update }
const controller = new Controller(deps)
deps.ctx = controller.context()
deps.tasks = new TaskRunner(deps)
deps.relay = new ApprovalRelay(deps)
deps.mailTool = buildMailTool(deps)
deps.notifier = new Notifier(deps)
const watchdog = new Watchdog(deps)
const mailbox = new MailboxLoop(deps)

function validateMail(cfg) {
  if (cfg.smtp.host !== 'smtp.qq.com' || cfg.imap.host !== 'imap.qq.com' ||
      cfg.smtp.port !== 465 || cfg.imap.port !== 993 || !cfg.smtp.secure || !cfg.imap.secure ||
      !cfg.imap.rejectUnauthorized || !cfg.smtp.rejectUnauthorized) {
    throw new Error('此版本使用 QQ 邮箱的 IMAP 993 和 SMTP 465 加密连接。')
  }
}

function startup(enabled) {
  const key = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'
  const command = 'wscript.exe "' + join(root, 'Start.vbs') + '" silent'
  const args = enabled ? ['add', key, '/v', 'CodexShaoli', '/t', 'REG_SZ', '/d', command, '/f']
    : ['delete', key, '/v', 'CodexShaoli', '/f']
  execFileSync('reg.exe', args, { windowsHide: true, stdio: 'ignore' })
}

// Explicit, local import. Never return either credential to the browser.
function importDsh() {
  if (config.enabled || config.smtp.pass || config.operator.keyHash) throw new Error('仅可在首次配置前导入。')
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  const path = join(home, 'dsh-email-shaoli', 'config.json')
  if (!existsSync(path)) throw new Error('未找到原版设置，请手动填写邮箱。')
  let old
  try { old = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')) }
  catch { throw new Error('无法读取原版配置。') }
  if (old.enabled) throw new Error('原版正在收信。请先在 DSH 设置页关闭少鵹，避免同一条任务执行两次。')
  if (old.smtp?.host !== 'smtp.qq.com' || !old.smtp.user || !old.smtp.pass ||
      !old.operator?.allowFrom?.length || !/^[0-9a-f]{64}$/i.test(old.operator.keyHash)) {
    throw new Error('原版 QQ 邮箱配置不完整，请手动配置。')
  }
  const next = loadConfig()
  for (const section of [next.imap, next.smtp]) {
    section.user = old.smtp.user
    section.pass = old.smtp.pass
  }
  next.operator.allowFrom = old.operator.allowFrom
  next.operator.keyHash = old.operator.keyHash
  next.operator.keyRotatedAt = old.operator.keyRotatedAt || ''
  update(next)
}

function update(next) {
  validateMail(next)
  if (next.enabled && next.operator.allowFrom.some(address => address.toLowerCase() === next.smtp.user.toLowerCase())) {
    throw new Error('发指令的邮箱必须与接收指令的 QQ 邮箱不同。')
  }
  if (next.enabled && describeReadiness(next).length) throw new Error('请先填写邮箱、授权码、白名单，并生成任务口令。')
  const paths = next.codex.workspaces.map(path => {
    if (!isAbsolute(path) || !statSync(path, { throwIfNoEntry: false })?.isDirectory()) throw new Error('工作区目录不存在：' + path)
    return realpathSync(path)
  })
  next.codex.workspaces = [...new Set(paths)]
  if (next.enabled && !next.codex.workspaces.length) throw new Error('请至少添加一个工作区目录。')
  if (controller.active.size && (!next.enabled || next.smtp.user !== config.smtp.user ||
      JSON.stringify(next.codex.workspaces) !== JSON.stringify(config.codex.workspaces) ||
      JSON.stringify(next.operator.allowFrom) !== JSON.stringify(config.operator.allowFrom))) {
    throw new Error('有任务运行中，请先结束任务再切换邮箱或工作区。')
  }
  const toggle = next.codex.startup !== config.codex.startup
  if (toggle) startup(next.codex.startup)
  try { saveConfig(next) } catch (e) {
    if (toggle) startup(config.codex.startup)
    throw e
  }
  if (config.imap.user !== next.imap.user) {
    state.imap = { uidValidity: null, lastUid: null, baselineAt: null }
    state.threads = {}
    saveState(state)
  }
  Object.assign(config, next)
  schedule(300)
}

function schedule(ms) {
  clearTimeout(timer)
  timer = setTimeout(tick, ms)
}

async function tick() {
  try {
    if (config.enabled) {
      validateMail(config)
      await mailbox.tick()
      await notifyDesktopTurns(controller, deps)
    }
  } catch (e) { console.warn(e.message) }
  const seconds = Math.max(15, config.imap.pollSeconds)
  const backoff = Math.min(seconds * 2 ** Math.min(mailbox.consecutiveFailures, 6), 900)
  schedule(mailbox.quickRetry ? 15000 : Math.max(seconds, backoff) * 1000)
  mailbox.quickRetry = false
}

async function probe() {
  try {
    const catalog = await controller.modelCatalog()
    errorMessage = ''
    return { plan: controller.rpc.plan, models: catalog.providers[0].models.length }
  } catch (e) {
    errorMessage = e.message
    return { error: errorMessage }
  }
}

const api = makeApi({
  ...deps, validateMail,
  runtime: () => ({ plan: controller.rpc.plan, error: errorMessage }),
  workspacesProvider: () => controller.workspaces(),
  presetsProvider: () => permissionApi(deps.ctx).options(),
})
const routes = new Map([['/config', api.handleConfig], ['/keygen', api.handleKeygen], ['/test', api.handleTest]])
const assets = new Map([['/', ['index.html', 'text/html']], ['/client.js', ['client.js', 'text/javascript']]])

const server = createServer(async (req, res) => {
  const path = req.url
  if (req.headers.host !== '127.0.0.1:' + port ||
      (req.method === 'POST' && req.headers.origin !== origin)) return sendJson(res, 403, { error: '仅本机同源请求' })
  res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'")
  res.setHeader('Cache-Control', 'no-store')
  try {
    if (req.method === 'GET' && assets.has(path)) {
      const [file, type] = assets.get(path)
      res.setHeader('Content-Type', type + '; charset=utf-8')
      return res.end(readFileSync(join(root, 'client', file)))
    }
    if (req.method === 'GET' && path === '/health') return sendJson(res, 200, { ok: true, service: 'codex-email-shaoli' })
    if (req.method === 'POST' && path === '/import-dsh') {
      importDsh()
      return sendJson(res, 200, { ok: true })
    }
    if (req.method === 'POST' && path === '/probe') return sendJson(res, 200, await probe())
    if (req.method === 'POST' && path === '/quit') {
      if (controller.active.size || mailbox.inFlight) return sendJson(res, 409, { error: '正在处理任务或收信，请稍后退出。' })
      sendJson(res, 200, { ok: true })
      shutdown()
      return
    }
    if (routes.has(path)) return await routes.get(path)(req, res)
    sendJson(res, 404, { error: '无此页面' })
  } catch (error) { sendJson(res, 400, { ok: false, error: error.message }) }
})

function shutdown() {
  stopQuota?.()
  stopForecast?.()
  clearTimeout(timer)
  watchdog.stop()
  deps.relay.stop()
  controller.rpc.close()
  server.close()
  server.closeIdleConnections()
}

process.once('SIGTERM', shutdown)
process.once('SIGINT', shutdown)
server.on('error', e => {
  if (e.code !== 'EADDRINUSE') throw e
  console.info('少鵹已启动：' + origin)
})
server.listen(port, '127.0.0.1', async () => {
  console.info('少鵹 · Codex ' + origin)
  watchdog.schedule(10)
  if (config.enabled) await deps.tasks.recoverOnBoot()
  schedule(300)
  await probe()
  stopQuota = monitorQuota(controller.rpc, deps)
  stopForecast = monitorForecast(deps)
})
