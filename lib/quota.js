import { reply } from './outbox.js'

const names = { 300: '5 小时额度', 10080: '每周额度' }
function resetTime(seconds) {
  if (!seconds) return '服务端暂未提供'
  return new Date(seconds * 1000).toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai', hour12: false,
  }) + '（北京时间）'
}

export function quotaText(state) {
  return Object.values(state.quota?.windows || {}).map(w =>
    names[w.windowDurationMins] + '已用 ' + w.usedPercent + '%，重置 ' + resetTime(w.resetsAt)
  ).join('\n')
}

export function recordLimits(state, snapshot) {
  if (!snapshot || (snapshot.limitId && snapshot.limitId !== 'codex')) return
  const q = state.quota ??= { windows: {}, pending: [] }
  for (const w of [snapshot.primary, snapshot.secondary]) {
    const key = w?.windowDurationMins
    if (!names[key] || !Number.isFinite(w.usedPercent)) continue
    const wasEmpty = q.windows[key]?.usedPercent >= 100
    const empty = w.usedPercent >= 100
    q.windows[key] = { windowDurationMins: key, usedPercent: w.usedPercent, resetsAt: w.resetsAt }
    if (empty !== wasEmpty) q.pending.push({ title: names[key] + (empty ? '已用尽' : '已恢复'),
      text: '已用 ' + w.usedPercent + '%\n重置时间：' + resetTime(w.resetsAt) })
  }
  q.checkedAt = new Date().toISOString()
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
      recordLimits(state, snapshot)
      deps.saveState(state)
      const pending = state.quota?.pending
      while (pending?.length) {
        const item = pending[0]
        const result = await (deps.reply || reply)({ config, state, logger: deps.logger,
          to: config.operator.allowFrom[0], subject: '[少鵹] Codex ' + item.title,
          text: item.title + '\n' + item.text + '\n\n' + quotaText(state), thread: {} })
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
