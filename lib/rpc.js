import { spawn, execFileSync } from 'node:child_process'
import { createInterface } from 'node:readline'
import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

export function executable() {
  if (process.platform !== 'win32') return 'codex'
  try {
    const base = execFileSync('powershell.exe', ['-NoProfile', '-Command',
      '(Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1).InstallLocation'],
      { windowsHide: true, timeout: 10000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    const path = join(base, 'app', 'resources', 'codex.exe')
    if (base && existsSync(path)) return path
  } catch { /* A standalone CLI can also be available on PATH. */ }
  return 'codex.exe'
}

export class AppServer extends EventEmitter {
  constructor() {
    super()
    this.pending = new Map()
    this.sequence = 0
  }

  async connect() {
    if (!this.ready) this.ready = this.start().catch(error => {
      this.close()
      throw error
    })
    return this.ready
  }

  async start() {
    const env = { ...process.env }
    for (const key of ['OPENAI_API_KEY', 'CODEX_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_ORG_ID', 'OPENAI_PROJECT_ID']) delete env[key]
    const proc = spawn(executable(), ['app-server', '--stdio', '--forced-login-method', 'chatgpt',
      '-c', 'model_provider="openai"'], { windowsHide: true, env, stdio: ['pipe','pipe','ignore'] })
    await this.initialize(proc)
    const { account } = await this.call('account/read', { refreshToken: false })
    if (account?.type !== 'chatgpt') throw new Error('请在此 Windows 账户中使用 ChatGPT 登录 Codex。')
    this.plan = account.planType
    return this.plan
  }

  async initialize(proc) {
    this.proc = proc
    const fail = () => { if (this.proc === proc) this.close() }
    proc.on('error', fail)
    proc.on('exit', fail)
    proc.stdin.on('error', fail)
    const lines = createInterface({ input: proc.stdout })
    lines.on('line', line => {
      if (this.proc !== proc) return
      let message
      try { message = JSON.parse(line) } catch { return }
      if (message.method && message.id != null) {
        this.handleRequest(proc, message)
      } else if (message.method) {
        this.emit('event', message.method, message.params)
      } else {
        const pending = this.pending.get(message.id)
        if (!pending) return
        if (message.error) pending.reject(new Error(pending.method + '：' + String(message.error.message).slice(0, 320)))
        else pending.resolve(message.result)
      }
    })
    await this.call('initialize', {
      clientInfo: { name: 'codex_email_shaoli', title: '少鵹', version: '0.16.0' },
      capabilities: { experimentalApi: true },
    })
    this.write({ method: 'initialized', params: {} })
  }

  async handleRequest(proc, { id, method, params }) {
    let response
    try {
      const result = await this.request?.(method, params, id)
      response = result == null ? { id, error: { code: -32601, message: 'Unsupported request' } } : { id, result }
    } catch {
      response = { id, error: { code: -32603, message: 'Request failed' } }
    }
    if (proc === this.proc) this.write(response)
  }

  write(message) {
    if (!this.proc?.stdin.writable) throw new Error('Codex 连接已关闭')
    this.proc.stdin.write(JSON.stringify(message) + '\n')
  }

  call(method, params, timeout = 30000) {
    const id = ++this.sequence
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(method + ' 超时')), timeout)
      this.pending.set(id, { method, resolve, reject, timer })
      this.write({ id, method, params })
    }).finally(() => {
      clearTimeout(this.pending.get(id)?.timer)
      this.pending.delete(id)
    })
  }

  close() {
    const proc = this.proc
    this.proc = this.ready = this.plan = null
    if (!proc) return
    proc.stdin.end()
    if (proc.exitCode === null) proc.kill()
    for (const { reject } of this.pending.values()) reject(new Error('Codex 连接中断，请检查登录和客户端版本。'))
    this.emit('closed')
  }
}
