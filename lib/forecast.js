import { reply } from './outbox.js'

const FEED = 'https://codex-reset.com/api/feed'
const ODDS = 'https://codex-reset.com/api/forecast'
const AIHOT = 'https://aihot.news/api/v1/codex-resets'
const CREDIT = 'Data: https://codex-reset.com/'
const INTERVAL = 10 * 60_000
const HOUR = 3600_000
const beijing = ms => new Date(ms).toLocaleString('zh-CN', {
  timeZone: 'Asia/Shanghai', hour12: false, month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit',
})

// 固定地址，只读公开数据。响应里的正文和链接不进入邮件或模型输入。
async function fetchJson(url) {
  const response = await fetch(url, {
    redirect: 'error', signal: AbortSignal.timeout(8000),
    headers: { Accept: 'application/json', 'User-Agent': 'codex-email-shaoli/0.16 (+https://github.com/minus53K/codex-email-shaoli)' },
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

// AIHOT 要求先查版本，只在版本变化时下载最近的事件。
async function fetchAIHOT(previous, get) {
  const status = await get(AIHOT + '/status')
  if (status?.product !== 'codex' || status.schemaVersion !== 1 ||
      typeof status.revision !== 'string' || !/^[a-f0-9]{64}$/i.test(status.revision)) throw new Error('AIHOT 版本不可用')
  if (previous?.revision === status.revision) return previous
  const data = await get(AIHOT + '/recent')
  if (data?.schemaVersion !== 1 || !Array.isArray(data.events)) throw new Error('AIHOT 公告不可用')
  const candidates = []
  const closed = new Set()
  for (const event of data.events) {
    if (event?.type !== 'direct_reset' || !Array.isArray(event.posts)) continue
    for (const post of event.posts) {
      if (post?.author !== 'thsottiaux' || post.action !== 'announce' || !validId(post.id)) continue
      if (event.status === 'confirmed' || event.status === 'cancelled' || event.confirmedAt) {
        closed.add(post.id)
        continue
      }
      if (event.status !== 'announced' || event.presentation?.expired) continue
      const at = parseTime(post.publishedAt)
      const from = parseTime(event.schedule?.from)
      const end = parseTime(event.schedule?.through)
      const start = from < end ? from : null
      const expires = Number.isFinite(end) ? end : at + 24 * HOUR
      if (!(expires > at && expires <= at + 72 * HOUR) || from > end) continue
      const item = { id: post.id, at, start, end: Number.isFinite(end) ? end : null, expires }
      const estimateFrom = parseTime(event.estimate?.from)
      const through = parseTime(event.estimate?.through)
      if (event.estimate?.basis === 'model' && estimateFrom >= (start ?? at) &&
          through > estimateFrom && through <= expires) {
        item.estimate = { from: estimateFrom, through }
      }
      candidates.push(item)
    }
  }
  return { revision: status.revision, candidates, closed: [...closed] }
}

function parseTime(value) {
  return typeof value === 'string' && /(?:Z|[+-]\d\d:\d\d)$/.test(value) ? Date.parse(value) : NaN
}

const percent = n => Number.isFinite(n) && n >= 0 && n <= 100
const validId = id => typeof id === 'string' && /^\d{15,22}$/.test(id)

function readOdds(data, current, now) {
  const updated = parseTime(data?.updated_at)
  if (!(updated >= now - HOUR && updated <= now + 300_000)) return null
  const p = data.probabilities
  const signal = data.official_signal
  if (!current) {
    if (signal || data.mode === 'announced') return null
    if (percent(p?.rounded_24h) && percent(p.rounded_48h) && p.rounded_24h <= p.rounded_48h) {
      return { updated, day: p.rounded_24h, twoDays: p.rounded_48h }
    }
    return null
  }
  if (data.mode !== 'announced' || signal?.tweet_id !== current.id ||
      signal.window?.target_kind !== 'deadline' || !Number.isFinite(p?.commitment) ||
      p.commitment < 0 || p.commitment > 1) return null
  const deadline = parseTime(signal.window.target_at)
  if (!(deadline > now && deadline <= current.expires + 1 && deadline >= (current.start ?? current.at))) return null
  return { updated, deadline, chance: Math.round(p.commitment * 100) }
}

export async function fetchForecast(previous, get = fetchJson) {
  const [feed, prediction, aihot] = await Promise.allSettled([
    get(FEED).then(data => ({ data, current: readForecast(data) })),
    get(ODDS),
    fetchAIHOT(previous, get),
  ])
  if (feed.status === 'rejected' && aihot.status === 'rejected') throw feed.reason
  return { ...feed.value?.data, current: feed.value?.current ?? null,
    prediction: prediction.value, aihot: aihot.value }
}

export function readForecast(feed, now = Date.now()) {
  const age = now - Date.parse(feed?.fetched_at)
  if (feed?.version !== 1 || feed.stale !== false || feed.profile?.handle !== 'thsottiaux'
      || !Array.isArray(feed.events) || !Number.isFinite(age) || age < -300_000 || age > HOUR) {
    throw new Error('预告数据过期或格式变化')
  }
  const signal = feed.signal
  if (signal?.active !== true || signal.kind !== 'signal' || !validId(signal.tweet_id)) return null
  const event = feed.events.find(e => e?.id === signal.tweet_id && e.preview === true &&
    e.type === 'reset' && e.scope === 'global' && e.group === 'reset' &&
    !e.effective_at && !e.observed_at && e.observation_result === 'unknown' &&
    e.reset_verification_status === 'pending' && ['announced', 'hinted'].includes(e.announcement_state))
  if (!event) return null
  const at = Date.parse(event.announced_at)
  if (!Number.isFinite(at) || at > now + 300_000 || now - at > 72 * HOUR) return null
  const start = parseTime(event.official_window?.start_at)
  const end = parseTime(event.official_window?.end_at)
  if ((event.official_window?.end_at && !Number.isFinite(end)) || start > end || end <= at) return null
  const expires = Number.isFinite(end) ? end : at + 24 * HOUR
  if (expires <= now || expires > at + 72 * HOUR) return null
  return { id: event.id, at, expires, start: start < end ? start : null,
    end: Number.isFinite(end) ? end : null, tentative: event.announcement_state === 'hinted' }
}

function countdown(start, now) {
  const minutes = Math.ceil((start - now) / 60_000)
  return (minutes >= 60 ? Math.floor(minutes / 60) + ' 小时 ' : '') + minutes % 60 + ' 分钟'
}

function describe(f, now) {
  const estimate = f.aihot?.estimate
  const odds = f.odds
  const lines = []
  if (estimate?.through > now) {
    lines.push('AIHOT 预测（北京时间） ' + beijing(estimate.from) + ' 至 ' + beijing(estimate.through))
    lines.push(estimate.from > now ? '距预测时段开始约 ' + countdown(estimate.from, now) : '当前处于预测时段，等待实际重置。')
    lines.push('https://aihot.news/codex-reset')
  } else if (estimate) lines.push('AIHOT 预测时段已过，等待后续消息。')
  if (odds?.deadline > now && now - odds.updated <= HOUR) {
    const cutoff = Math.ceil(odds.deadline / 60_000) * 60_000
    lines.push('Codex Reset 预测（北京时间） ' + beijing(cutoff) + ' 前重置的概率为 ' + odds.chance + '%')
  }
  if (!lines.length) lines.push('暂无可用的第三方预测。')
  if (f.start && f.end && f.end - f.start >= 23 * HOUR - 1) {
    lines.push('预告覆盖整日或更长，具体时刻待确认。')
    if (!odds && !estimate) lines.push('日期换算范围（北京时间） ' + beijing(f.start) + ' 至 ' + beijing(f.end))
  } else if (f.end) {
    lines.push('预告范围（北京时间） ' + (f.start ? beijing(f.start) + ' 至 ' : '最晚 ') + beijing(f.end))
    if (!estimate && f.start > now) lines.push('距预计时段开始约 ' + countdown(f.start, now))
  }
  if (f.source === 'aihot' && !lines.includes('https://aihot.news/codex-reset')) {
    lines.push('预告来自 AIHOT · https://aihot.news/codex-reset')
  }
  return [
    'Tibo 公开预告' + (f.tentative ? '（线索待确认）' : '') + ' · 北京时间 ' + beijing(f.at) + ' 发布',
    ...lines,
    '个人额度恢复以账号读数为准。',
    'https://x.com/thsottiaux/status/' + f.id,
    CREDIT,
  ].join('\n')
}

export function forecastText(state, config, now = Date.now()) {
  if (!config.enabled || !config.codex?.resetForecast) return 'Tibo 公开预告已关闭'
  const f = state.forecast
  if (!f?.checkedAt) return 'Tibo 公开预告等待首次检查'
  if (f.failed || now - f.checkedAt > 2 * INTERVAL) return 'Tibo 预告源暂不可用，将自动重试。个人额度单独查询。'
  let status = '暂无有效的 Tibo 重置预告'
  if (f.current?.expires > now) status = describe(f.current, now)
  else if (f.baseline && now - f.baseline.updated <= HOUR) {
    status += '\nCodex Reset 历史模型预测 · 未来 24 小时重置概率 ' + f.baseline.day +
      '%，48 小时内 ' + f.baseline.twoDays + '%\n' + CREDIT
  } else status += '\n' + CREDIT
  return status + '\n预告检查时间 ' + beijing(f.checkedAt) + '（北京时间）' + (f.retry ? ' · 邮件待重试' : '')
}

export async function checkForecast(deps) {
  const enabled = cfg => cfg.enabled && cfg.codex?.resetForecast && cfg.operator.allowFrom[0]
  if (!enabled(deps.loadConfig())) return
  const state = deps.getState()
  const f = state.forecast ??= { seen: [] }
  let read = false
  try {
    const feed = await (deps.fetchForecast || fetchForecast)(f.aihot)
    const config = deps.loadConfig()
    if (!enabled(config)) return
    const now = Date.now()
    const direct = Object.hasOwn(feed, 'current') ? feed.current : readForecast(feed, now)
    const closed = new Set(feed.aihot?.closed)
    const candidates = (feed.aihot?.candidates ?? []).filter(item => item.expires > now &&
      item.at <= now + 300_000 && !closed.has(item.id))
    const latest = candidates.reduce((best, item) => !best || item.at > best.at ? item : best, null)
    let current = direct?.expires > now && !closed.has(direct.id) ? direct : null
    if (latest && (!current || (latest.id !== current.id && latest.at > current.at))) {
      current = { ...latest, source: 'aihot' }
    }
    const odds = readOdds(feed.prediction, current, now)
    f.baseline = current ? null : odds
    if (current) {
      current.odds = odds
      const estimate = candidates.find(item => item.id === current.id)?.estimate
      if (estimate && estimate.from >= (current.start ?? current.at) && estimate.through <= current.expires + 1) {
        current.aihot = { estimate }
      }
    }
    read = true
    const first = !f.initialized
    Object.assign(f, { current, aihot: feed.aihot ?? f.aihot, initialized: true, checkedAt: now, failed: false, retry: false })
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
