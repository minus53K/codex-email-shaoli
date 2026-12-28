import { spawnSync } from 'node:child_process'

// Pass secrets through stdin only. Avoid starting PowerShell on every IMAP tick.
const cache = new Map()
function transform(input, method) {
  const script = [
    "$ErrorActionPreference='Stop'",
    'Add-Type -AssemblyName System.Security',
    '$bytes=[Convert]::FromBase64String([Console]::In.ReadToEnd())',
    '$result=[Security.Cryptography.ProtectedData]::' + method + '($bytes,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)',
    '[Console]::Write([Convert]::ToBase64String($result))',
  ].join('\n')
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
    { input, encoding: 'utf8', windowsHide: true, timeout: 15000 })
  if (result.status !== 0 || !result.stdout) throw new Error('Windows 无法加解密邮箱授权码，请使用原 Windows 账户。')
  return result.stdout.trim()
}

export function protect(value) {
  if (!value) return ''
  const encrypted = 'dpapi:' + transform(Buffer.from(value).toString('base64'), 'Protect')
  cache.set(encrypted, value)
  return encrypted
}

export function unprotect(value) {
  if (!value?.startsWith('dpapi:')) return value || ''
  if (!cache.has(value)) cache.set(value, Buffer.from(transform(value.slice(6), 'Unprotect'), 'base64').toString())
  return cache.get(value)
}
