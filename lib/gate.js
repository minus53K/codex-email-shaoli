/**
 * 命令门禁（纯函数）：白名单 → 口令 → 限流锁定，顺序固定（设计稿 §3 认证链）。
 * 措辞刻意统一：不泄露"卡在哪一步"给非操作者；操作者能看到下一步指引。
 */
import { createHash, timingSafeEqual } from 'node:crypto'

const sha256 = (text) => createHash('sha256').update(String(text)).digest('hex')

/** 恒定时间比较两个同长十六进制摘要。 */
function hashEquals(a, b) {
  const ba = Buffer.from(String(a), 'utf8')
  const bb = Buffer.from(String(b), 'utf8')
  return ba.length === bb.length && timingSafeEqual(ba, bb)
}

/**
 * 判定一封来信的入口资格。
 * @param {object} input
 * @param {object} input.config - 已合并的配置。
 * @param {object} input.state - 运行状态（读写 gate 计数由调用方负责，这里只读锁定）。
 * @param {string} input.from - 来信发件地址（小写）。
 * @param {string|null} input.key - 正文首行提取的口令（无则 null）。
 * @param {number} input.now - Date.now()。
 * @returns {{verdict: 'loop'|'unknown-sender'|'locked'|'no-key'|'bad-key'|'ok'}}
 */
export function checkGate({ config, state, from, key, now }) {
  const sender = String(from ?? '').trim().toLowerCase()
  const self = String(config.smtp.user || config.imap.user || '').toLowerCase()
  if (!sender) return { verdict: 'unknown-sender' }
  if (self && sender === self) return { verdict: 'loop' }
  const allow = (config.operator.allowFrom ?? []).map((a) => String(a).toLowerCase())
  if (!allow.includes(sender)) return { verdict: 'unknown-sender' }
  const lockedUntil = Number(state?.gate?.lockedUntil ?? 0)
  if (lockedUntil > now) return { verdict: 'locked', lockedUntil }
  if (!config.operator.keyHash) return { verdict: 'no-key' }
  if (!key) return { verdict: 'no-key' }
  if (!hashEquals(sha256(key), config.operator.keyHash)) return { verdict: 'bad-key' }
  return { verdict: 'ok' }
}

/** 失败计数 + 达到阈值即锁定；返回更新后的 state.gate（就地改）。字段名与 config.limits 对齐。 */
export function recordGateFailure(state, now, { maxKeyFails, lockoutMinutes }) {
  const gate = state.gate
  if (now - Number(gate.lastFailAt ?? 0) > lockoutMinutes * 60_000) gate.keyFails = 0
  gate.keyFails = Number(gate.keyFails ?? 0) + 1
  gate.lastFailAt = now
  if (gate.keyFails >= Number(maxKeyFails ?? 5)) {
    gate.lockedUntil = now + lockoutMinutes * 60_000
    gate.keyFails = 0
  }
  return gate
}

/** 成功验证后清零失败计数。 */
export function resetGateFailures(state) {
  state.gate.keyFails = 0
  return state.gate
}

/** 统一拒绝措辞（不泄露判定步骤；一行说清下一步，无尾巴）。 */
export function refusalText(verdict, extra = {}) {
  switch (verdict) {
    case 'locked':
      return `✘ 口令连续失败过多，锁定至 ${new Date(extra.lockedUntil).toLocaleString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' })}。口令遗失：在本机设置页轮换。`
    case 'no-key':
      return '✘ 缺口令。正文首行写 #k:<你的口令>，第二行写命令。'
    case 'bad-key':
      return '✘ 口令不对。口令遗失：在本机设置页轮换。'
    default:
      return '✘ 未通过校验。'
  }
}
