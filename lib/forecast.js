import { reply } from './outbox.js'

const FEED = 'https://codex-reset.com/api/feed'
const INTERVAL = 10 * 60_000
const HOUR = 3600_000
const beijing = ms => new Date(ms).toLocaleString('zh-CN', {
  timeZone: 'Asia/Shanghai', hour12: false, month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit',
})

// 固定地址，只读公开数据。响应里的正文和链接不进入邮件或模型输入。
export async function fetchForecast() {
  const response = await fetch(FEED, {
    redirect: 'error', signal: AbortSignal.timeout(10_000), headers: { Accept: 'application/json' },
  })
  if (!response.ok) throw new Error('预告源不可用')
  const chunks = []
  let bytes = 0
  for await (const chunk of response.body) {
    bytes += chunk.length
    if (bytes > 1024 * 1024) throw new Error('预告响应过大')
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

export function readForecast(feed, now = Date.now()) {
  const age = now - Date.parse(feed?.fetched_at)
  if (feed?.version !== 1 || feed.stale !== false || feed.profile?.handle !== 'thsottiaux'
      || !Array.isArray(feed.events) || !Number.isFinite(age) || age < -300_000 || age > HOUR) {
    throw new Error('预告数据过期或格式变化')
  }
  const signal = feed.signal
  if (signal?.active !== true || signal.kind !== 'signal' || typeof signal.tweet_id !== 'string'
      || !/^\d{15,22}$/.test(signal.tweet_id)) return null
  const event = feed.events.find(e => e?.id === signal.tweet_id && e.preview === true &&
    e.type === 'reset' && e.scope === 'global' && e.group === 'reset' &&
    !e.effective_at && !e.observed_at && e.observation_result === 'unknown' &&
    e.reset_verification_status === 'pending' && ['announced', 'hinted'].includes(e.announcement_state))
  if (!event) return null
  const at = Date.parse(event.announced_at)
  if (!Number.isFinite(at) || at > now + 300_000 || now - at > 72 * HOUR) return null
  const start = Date.parse(event.official_window?.start_at)
  const end = Date.parse(event.official_window?.end_at)
  if ((event.official_window?.end_at && !Number.isFinite(end)) || start > end || end <= at) return null
  const expires = Number.isFinite(end) ? end : at + 24 * HOUR
  if (expires <= now || expires > at + 72 * HOUR) return null
  return { id: event.id, at, expires, start: start < end ? start : null,
    end: Number.isFinite(end) ? end : null, tentative: event.announcement_state === 'hinted' }
}

function describe(f, now) {
  const window = f.end ? (f.start ? beijing(f.start) + ' 至 ' : '预计最晚 ') + beijing(f.end) : '尚无明确时段'
  const minutes = Math.ceil(((f.start > now ? f.start : f.end) - now) / 60_000)
  const remaining = minutes >= 60 ? Math.floor(minutes / 60) + ' 小时 ' + minutes % 60 + ' 分钟' : minutes + ' 分钟'
  return [
    'Tibo 公开预告' + (f.tentative ? '（线索待确认）' : '') + ' · ' + beijing(f.at) + ' 发布',
    '预计重置（北京时间） ' + window,
    ...(f.end ? ['距预计时段' + (f.start > now ? '开始' : '结束') + '约 ' + remaining] : []),
    '来源为第三方 Codex Reset。个人额度是否恢复，请以账号读数为准。',
    'https://x.com/thsottiaux/status/' + f.id,
  ].join('\n')
}

export function forecastText(state, config, now = Date.now()) {
  if (!config.enabled || !config.codex?.resetForecast) return 'Tibo 公开预告已关闭'
  const f = state.forecast
  if (!f?.checkedAt) return 'Tibo 公开预告等待首次检查'
  if (f.failed || now - f.checkedAt > 2 * INTERVAL) return 'Tibo 预告源暂不可用，将自动重试。个人额度单独查询。'
  const status = f.current?.expires > now ? describe(f.current, now) : '暂无有效的 Tibo 重置预告'
  return status + '\n预告检查时间 ' + beijing(f.checkedAt) + '（北京时间）' + (f.retry ? ' · 邮件待重试' : '')
}

export async function checkForecast(deps) {
  const enabled = cfg => cfg.enabled && cfg.codex?.resetForecast && cfg.operator.allowFrom[0]
  if (!enabled(deps.loadConfig())) return
  const state = deps.getState()
  const f = state.forecast ??= { seen: [] }
  let read = false
  try {
    const feed = await (deps.fetchForecast || fetchForecast)()
    const config = deps.loadConfig()
    if (!enabled(config)) return
    const now = Date.now()
    const current = readForecast(feed, now)
    read = true
    const first = !f.initialized
    Object.assign(f, { current, initialized: true, checkedAt: now, failed: false, retry: false })
    if (!current || f.seen.includes(current.id)) return
    // 初次建立基线，仅展示现有预告。之后仅在 SMTP 接受后记为已发。
    if (!first) {
      f.retry = true
      const sent = await (deps.reply || reply)({
        config, state, logger: deps.logger, to: config.operator.allowFrom[0], thread: {},
        subject: '[少鵹] Codex 额度重置预告 · Tibo' + (current.tentative ? '（待确认）' : ''),
        text: describe(current, now) + '\n\n查看个人 5 小时与每周额度，请回复两行：\n#k:你的任务口令\nquota',
      })
      if (!sent.ok) return
      f.retry = false
    }
    f.seen = [...f.seen.slice(-31), current.id]
  } catch {
    if (!read) {
      f.failed = true
      f.checkedAt = Date.now()
    }
    deps.logger.warn('公开重置预告查询或通知失败，将自动重试')
  } finally {
    deps.saveState(state)
  }
}

export function monitorForecast(deps) {
  let running = false
  async function tick() {
    if (running) return
    running = true
    try { await checkForecast(deps) }
    catch { deps.logger.warn('无法保存预告状态') }
    finally { running = false }
  }
  const timer = setInterval(tick, INTERVAL)
  tick()
  return () => clearInterval(timer)
}
