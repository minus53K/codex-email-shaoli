import { reply } from './outbox.js'

const names = { 300: '5 小时额度', 10080: '每周额度' }
function resetTime(seconds) {
  if (!seconds) return '服务端暂未提供'
  return new Date(seconds * 1000).toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai', hour12: false,
  }) + '（北京时间）'
}

export function quotaText(state) {
  const q = state.quota
  const rows = Object.values(q?.windows || {}).map(w =>
    names[w.windowDurationMins] + '已用 ' + w.usedPercent + '%，剩余 ' + Math.max(0, 100 - w.usedPercent) + '%\n预计重置 ' + resetTime(w.resetsAt)
  )
  if (!rows.length) return '个人额度等待 Codex 返回读数。'
  rows.push('最近读取 ' + resetTime(Date.parse(q.checkedAt) / 1000))
  return rows.join('\n')
}

export function recordLimits(state, snapshot, leadMinutes = 0, now = Date.now()) {
  if (!snapshot || (snapshot.limitId && snapshot.limitId !== 'codex')) return
  const q = state.quota ??= { windows: {}, pending: [] }
  let valid = false
  for (const w of [snapshot.primary, snapshot.secondary]) {
    const key = w?.windowDurationMins
    if (!Object.hasOwn(names, key) || !Number.isFinite(w.usedPercent)) continue
    valid = true
    const wasEmpty = q.windows[key]?.usedPercent >= 100
    const empty = w.usedPercent >= 100
    q.windows[key] = { windowDurationMins: key, usedPercent: w.usedPercent, resetsAt: w.resetsAt }
    if (empty !== wasEmpty) q.pending.push({ title: names[key] + (empty ? '已用尽' : '已恢复'),
      text: empty ? '预计重置 ' + resetTime(w.resetsAt) : '已检测到该窗口重新可用。请同时检查另一项额度。' })
    const remaining = w.resetsAt * 1000 - now
    if (leadMinutes > 0 && w.usedPercent > 0 && remaining > 0 && remaining <= leadMinutes * 60_000
        && q.reminded?.[key] !== w.resetsAt) {
      q.reminded ??= {}
      q.reminded[key] = w.resetsAt
      q.pending.push({ title: names[key] + '即将重置', window: key, deadline: w.resetsAt,
        text: '这是个人周期预告。重置时间可能变化，恢复时以 Codex 的实际读数为准。' })
    }
  }
  if (valid) q.checkedAt = new Date(now).toISOString()
  q.pending = q.pending.filter(item => !item.deadline || (leadMinutes > 0 &&
    q.windows[item.window]?.resetsAt === item.deadline && q.windows[item.window].usedPercent > 0 &&
    item.deadline * 1000 > now && item.deadline * 1000 - now <= leadMinutes * 60_000))
}

export function monitorQuota(rpc, deps) {
  let chain = Promise.resolve()
  function check(snapshot) {
    chain = chain.then(async () => {
      const config = deps.loadConfig()
      if (!config.enabled || !config.operator.allowFrom[0]) return
      if (!snapshot) {
        await rpc.connect()
        const result = await rpc.call('account/rateLimits/read', {})
        snapshot = result.rateLimitsByLimitId?.codex || result.rateLimits
      }
      const state = deps.getState()
      recordLimits(state, snapshot, config.codex?.resetLeadMinutes)
      deps.saveState(state)
      const pending = state.quota?.pending
      while (pending?.length) {
        const item = pending[0]
        const result = await (deps.reply || reply)({ config, state, logger: deps.logger,
          to: config.operator.allowFrom[0], subject: '[少鵹] Codex ' + item.title,
          text: item.title + '\n' + item.text + '\n\n' + quotaText(state)
            + '\n\n查看最近读数与公开预告，请回复两行：\n#k:你的任务口令\nquota', thread: {} })
        if (!result.ok) break
        pending.shift()
        deps.saveState(state)
      }
    }).catch(() => deps.logger.warn('额度查询或通知失败，将在下一轮重试'))
    return chain
  }
  const event = (method, data) => {
    if (method === 'account/rateLimits/updated' && data?.rateLimits) check(data.rateLimits)
  }
  rpc.on('event', event)
  const timer = setInterval(() => check(), 120000)
  check()
  return () => { clearInterval(timer); rpc.off('event', event) }
}
