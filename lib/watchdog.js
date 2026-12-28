/**
 * 系统事件看门狗（设计稿 §7）：Windows 锁屏/解锁轮询 + 离开模式联动。
 *
 * 主探测 = OpenInputDesktop 读输入桌面名（Default=解锁 / Winlogon=锁屏）——
 * 屏幕时间追踪类工具的标准做法。实测教训：LogonUI.exe 在本机解锁后长期驻留，
 * 进程启发式的基线从第一轮就是错的，锁/解锁边沿双双失效，故只留作后备。
 * 探测失败（null）本拍弃权、不改状态——失败≠解锁，防抖动误发"已解锁"。
 * 边沿判定要求连续两次采样一致才确认；首样只立基线不发信；非 win32 安静失效。
 */
import { execFile } from 'node:child_process'
import { reply } from './outbox.js'

const stamp = () => new Date().toLocaleTimeString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' })

const PS_LOCK_PROBE = `
$def = '
  [System.Runtime.InteropServices.DllImport("user32.dll", SetLastError = true)]
  public static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
  [System.Runtime.InteropServices.DllImport("user32.dll", SetLastError = true, CharSet = System.Runtime.InteropServices.CharSet.Auto)]
  public static extern bool GetUserObjectInformation(IntPtr handle, int index, System.Text.StringBuilder info, uint length, out uint needed);
'
try {
  Add-Type -MemberDefinition $def -Name ShaoliLockProbe -Namespace ShaoliWin -ErrorAction Stop | Out-Null
  $h = [ShaoliWin.ShaoliLockProbe]::OpenInputDesktop(0, $false, 0x0001)
  if ($h -eq [IntPtr]::Zero) { exit 3 }
  $sb = New-Object System.Text.StringBuilder 256
  $ok = [ShaoliWin.ShaoliLockProbe]::GetUserObjectInformation($h, 2, $sb, [uint32]$sb.Capacity, [ref]0)
  if (-not $ok) { exit 4 }
  Write-Output $sb.ToString()
} catch { exit 5 }`

/** 权威探测：当前输入桌面不是 "Default" 即锁屏；PowerShell 不可用返回 null。 */
export function probeLockedDesktop() {
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', PS_LOCK_PROBE],
      { windowsHide: true, timeout: 10_000 }, (error, stdout) => {
        if (error) { resolve(null); return }
        const name = String(stdout ?? '').trim().toLowerCase()
        resolve(name ? name !== 'default' : null)
      })
  })
}

/** 后备启发式：tasklist 找 LogonUI.exe（会驻留误报，仅主探测不可用时凑合）。 */
export function probeLockedLogonUI() {
  return new Promise((resolve) => {
    execFile('tasklist.exe', ['/FI', 'IMAGENAME eq LogonUI.exe', '/NH'], { windowsHide: true, timeout: 8000 },
      (error, stdout) => resolve(!error && /logonui\.exe/i.test(String(stdout ?? ''))))
  })
}

/** 组合探测：主→备；双双失败返回 null（本拍弃权）。 */
export async function probeLocked() {
  const primary = await probeLockedDesktop()
  if (primary !== null) return primary
  try { return await probeLockedLogonUI() } catch { return null }
}

export class Watchdog {
  /**
   * @param {object} deps - { ctx, logger, getState, loadConfig, saveState,
   *                          platform?, prober?, listSummary?, reply? }
   */
  constructor(deps) {
    this.deps = deps
    this.prev = null          // 已确认的稳态
    this.candidate = null     // 待确认样本
    this.candidateCount = 0
    this.timer = null
    this.disposed = false
    this.notedUnsupported = false
  }

  get supported() {
    return (this.deps.platform ?? process.platform) === 'win32'
  }

  start() {
    const cfg = this.deps.loadConfig()
    if (!cfg.watchdog?.enabled) return
    if (!this.supported) {
      if (!this.notedUnsupported) {
        this.notedUnsupported = true
        this.deps.logger?.info?.('[shaoli] 看门狗：锁屏探测仅支持 Windows，已跳过')
      }
      return
    }
    this.schedule(cfg.watchdog.pollSeconds ?? 20)
  }

  schedule(seconds) {
    if (this.disposed) return
    const ms = Math.max(Number(seconds) || 20, 5) * 1000
    this.timer = setTimeout(() => { this.tick().finally(() => this.schedule(this.deps.loadConfig().watchdog?.pollSeconds ?? 20)) }, ms)
    if (typeof this.timer.unref === 'function') this.timer.unref()
  }

  stop() {
    this.disposed = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }

  async tick() {
    if (this.disposed) return
    const cfg = this.deps.loadConfig()
    if (!cfg.watchdog?.enabled || !this.supported) return
    const prober = this.deps.prober ?? probeLocked
    let locked = null
    try { locked = await prober() } catch { locked = null }

    const state = this.deps.getState()
    if (locked === null) {
      // 探测失败 = 本拍弃权：绝不把"查不到"翻转成解锁/上锁（防误发通知）。
      state.watchdog = { ...(state.watchdog ?? {}), lastCheck: { at: new Date().toISOString(), probe: 'error' } }
      this.deps.saveState(state)
      return
    }
    // 心跳留痕：每拍都写 lastCheck，排障只读文件就能确认轮询活着。
    state.watchdog = { ...(state.watchdog ?? {}), lastCheck: { at: new Date().toISOString(), locked } }
    this.deps.saveState(state)

    if (this.prev === null) {
      // 首轮只立基线：开机时已锁着不算"锁屏事件"。
      this.prev = locked
      this.candidate = locked
      this.candidateCount = 1
      state.watchdog = { ...state.watchdog, locked, since: new Date().toISOString(), bootBaseline: true }
      this.deps.saveState(state)
      return
    }
    if (locked === this.candidate) this.candidateCount += 1
    else { this.candidate = locked; this.candidateCount = 1 }
    if (locked === this.prev) return
    if (this.candidateCount < 2) return // 抖动未确认

    const from = this.prev
    this.prev = locked
    this.candidateCount = 1
    state.watchdog = { ...state.watchdog, locked, since: new Date().toISOString(), bootBaseline: false,
      lastEdge: locked ? 'lock' : 'unlock', lastEdgeAt: new Date().toISOString() }
    this.deps.saveState(state)
    await this.fire(cfg, locked, from)
  }

  /** 边沿事件：awayMode 是总闸（开着才报），onLock/onUnlock 各自决定。 */
  async fire(cfg, toLocked, fromLocked) {
    if (cfg.awayMode !== true) return
    const want = toLocked ? cfg.watchdog.onLock : cfg.watchdog.onUnlock
    if (!want) return
    const to = cfg.operator.allowFrom?.[0]
    if (!to) return
    let summary = ''
    try {
      const list = this.deps.listSummary ?? (async () => { const { listSessions } = await import('./session-view.js'); return listSessions(this.deps.ctx, AbortSignal.timeout(10_000)) })
      const sessions = await list()
      const running = sessions.filter((s) => s.running).length
      const watching = Object.values(this.deps.getState().tasks ?? {}).filter((t) => t.status === 'watching').length
      summary = `在跑 ${running}/${sessions.length} 会话${watching ? ` · 邮件任务 ${watching} 个在等结果` : ''}`
    } catch { summary = '会话概览读取失败' }
    const subject = toLocked ? `[shaoli] 🔒 已锁屏 ${stamp()}` : `[shaoli] 🔓 已解锁 ${stamp()}`
    const body = toLocked
      ? `机器已锁屏。${summary}。\n离开模式开着——任务结束、等授权或等你回答时我会继续发信。\n▶ 速用：回复 status 看概览 · 有批复信时回 yes/no <令牌>`
      : `机器已解锁。${summary}。`
    const send = this.deps.reply ?? reply
    await send({ config: cfg, state: this.deps.getState(), logger: this.deps.logger, to, subject, text: body, thread: {} })
      .then((r) => {
        if (r.ok) {
          const state = this.deps.getState()
          state.watchdog = { ...(state.watchdog ?? {}), lastNotified: { edge: toLocked ? 'lock' : 'unlock', at: new Date().toISOString() } }
          this.deps.saveState(state)
        }
      })
  }
}
