import { quotaText } from './quota.js'
import { forecastText } from './forecast.js'
import { defaultEffort, effortText, followupHint, modelHints, parseEffort } from './models.js'
export { modelHints }

/**
 * 命令执行与回信渲染。
 *
 * 排版铁律（用户约定，2026-12-12）：回信只装实用信息——无签名、无典故、无版本号
 * 尾巴、没说教；手机上一屏扫完。文化意象归 README，通道诊断归 status。
 * 数据只经 session-view 取，这里只做解析与渲染，便于用假 ctx 单测。
 */
import { randomBytes } from 'node:crypto'
import { listSessions, permissionApi, modelCatalog } from './session-view.js'
import { deriveSessionId, deriveRequestId, taskIdFor } from './tasks.js'
import { stageAttachments, attachmentPromptBlock } from './attachments.js'

export const VERSION = '0.16.0'
export const SHORT_CAP = 60

export const shortId = (sessionId) => String(sessionId).replace(/^session-/, '').slice(0, 8)
export function restoreId(token, sessions) {
  if (!token) return null
  const exact = sessions.find(s => s.sessionId === token)
  if (exact) return exact.sessionId
  const hits = sessions.filter(s => s.sessionId.includes(token))
  return hits.length === 1 ? hits[0].sessionId : null
}

const excerpt = (text, limit = 300) => {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim()
  return clean.length <= limit ? clean : `${clean.slice(0, limit)}…`
}

const hhmm = (ms) => new Date(ms).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Shanghai' })
const mdhm = (ms) => {
  const d = new Date(ms)
  const stamp = hhmm(ms)
  const today = new Date()
  return (d.getDate() === today.getDate() && d.getMonth() === today.getMonth()) ? stamp : `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${stamp}`
}

const ago = (ms) => {
  const diff = Date.now() - Number(ms)
  if (!Number.isFinite(diff)) return '—'
  const min = Math.round(diff / 60_000)
  if (min < 1) return '刚刚'
  if (min < 60) return `${min}分前`
  const h = Math.floor(min / 60)
  if (h < 24) return `${h}时前`
  return `${Math.floor(h / 24)}天前`
}

const blocksToText = (content) => Array.isArray(content)
  ? content.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n').trim()
  : ''

/** 工作区别名解析：短 id、id 前缀、标题（不区分大小写）、目录末段。 */
export function resolveWorkspace(workspaces, token) {
  const t = String(token ?? '').toLowerCase()
  const exact = workspaces.filter((w) => w.id === token || w.id.startsWith(token)
    || (w.title ?? '').toLowerCase() === t || (w.path ?? '').split(/[\\/]/).filter(Boolean).pop()?.toLowerCase() === t)
  if (exact.length) return exact.length === 1 ? exact[0] : null
  const fuzzy = workspaces.filter((w) => (w.title ?? '').toLowerCase().startsWith(t) || w.id.toLowerCase().startsWith(t))
  if (fuzzy.length === 1) return fuzzy[0]
  return null
}

/** 某工作区的正文外发档位。 */
export function exposureOf(config, workspace) {
  const table = config.logExposure?.workspaces ?? {}
  const hit = table[workspace.id] ?? table[workspace.title] ?? table[String(workspace.title).toLowerCase()]
  return hit ?? config.logExposure?.default ?? 'titles'
}

/**
 * 主执行器：返回 { subject, body, task? }（异常由 mailbox 捕获兜底）。
 * inbound = { from, messageId, references }，执行类命令的幂等与回信线程都挂在它上面。
 */
export async function execute({ ctx, config, state, command, threadCtx, startedAt, inbound, relay, saveConfig }) {
  if (command.name === 'quota') {
    const lead = config.codex?.resetLeadMinutes
    return wrap('quota', '✔', [
      quotaText(state),
      lead ? '个人重置前约 ' + lead + ' 分钟提醒（仅已使用的窗口）' : '个人周期提前提醒已关闭，可在本机设置。',
      '用尽及从用尽恢复时分别通知白名单首位。', '', forecastText(state, config),
    ].join('\n'))
  }
  await ctx.sessionController.refresh?.()
  const workspaces = ctx.workspaceRegistry.list().map((w) => ({
    id: String(w.id), title: w.title ?? '', path: w.path ?? '',
    sessionIds: Array.from(w.sessionIds ?? []),
  }))
  const sessions = await listSessions(ctx, AbortSignal.timeout(15_000))
  const running = sessions.filter((s) => s.running)

  switch (command.name) {
    case 'help':
      return wrap('help', '✔', [
        `少鵹 ${VERSION} · 在跑 ${running.length}/${sessions.length} 会话 · ${workspaces.length} 工作区`,
        '',
        '每封信只写一条命令。把示例里的口令换成任务口令，写在引用上方：',
        '  #k:<你的口令>',
        '  ws',
        '',
        '  help               本帮助',
        '  status             通道与机器概览',
        '  quota              个人额度、重置时间与 Tibo 预告',
        '  ws                 工作区列表',
        '  ls <工作区> [条数]   最近会话',
        '  log <会话ID>        最近的对话摘录',
        '  more               回复上一封记录，查看更早的对话',
        '  ok <令牌>           凭 log ⓘ 的令牌临时读正文',
        '  answer <令牌> <回答> 回复提问',
        '  yes / no <令牌>     批复等待中的工具授权（批复邮件里取）',
        '  perm [目标] [档位]  Codex 权限档位：工作区默认 / 会话短ID 下一轮生效',
        '  models            可用模型清单（含默认标记）',
        '  model <短ID> [模型] [强度]  查或切换，下一轮生效',
        '  new <工作区> <正文> 新建会话跑任务，完成回信',
        '  send <会话ID> <文本> 续接已有会话，完成回信',
        '  stop <会话ID>       中断回合（默认关）',
        '',
        '▶ 常用操作：',
        '  先发 ws，再发 ls 工作区短ID，从列表里找到会话短ID。',
        '  new 和 send 可带附件。回复回执或结果时保留 [sha-ref:…]，第二行直接写任务。',
        '  授权在等 → 回 yes <令牌> / no <令牌>（批复信里取）',
        '  调权限 → perm（看总览）· perm <工作区|短ID> <档位>',
        '  例：model abcd1234 gpt-6.2-sol 中。省略强度默认用中（medium），以 models 标星为准。',
        '  桌面接管队列时，模型、强度、权限与审批跟随桌面。',
        '  正文只给标题 → 回 ok <令牌> 临时读记录',
        '',
        '电脑需保持登录、联网且未睡眠。用 status 核对最近收信时间。',
      ].join('\n'))

    case 'status': {
      const imap = state.imap ?? {}
      const cat = await modelCatalog(ctx)
      const tasks = Object.values(state.tasks ?? {})
      const waiting = tasks.filter((t) => t.status === 'watching').length
      const wd = state.watchdog ?? {}
      const lines = [
        `✓ 在线 · 少鵹运行 ${humanUptime(Date.now() - startedAt)}`,
        ctx.sessionController.rpc?.plan ? '登录：ChatGPT ' + ctx.sessionController.rpc.plan : '',
        quotaText(state),
        forecastText(state, config),
        running.length
          ? `在跑 ${running.length}/${sessions.length}：` + running.slice(0, 5).map((s) => `${shortId(s.sessionId)} ${excerpt(s.title || '未命名', 20)}`).join('、')
          : `会话 ${sessions.length}，没有在跑的`,
        `水位 ${imap.lastUid ?? '未建立'} · 上轮 ${imap.lastTick?.at ? hhmm(Date.parse(imap.lastTick.at)) : '—'} · 回信 ${state.outbox?.minuteCount ?? 0}/${config.limits.maxPerMinute}`,
        `离开模式 ${config.awayMode ? '开' : '关'} · 通知已发 ${state.notify?.count ?? 0} 封${config.watchdog?.enabled ? ` · 锁屏 ${wd.locked ? '🔒' : '🔓'}（心跳 ${wd.lastCheck?.at ? hhmm(Date.parse(wd.lastCheck.at)) : '—'}${wd.lastCheck?.probe === 'error' ? '，探测失败过' : ''}）` : ''}`,
        waiting ? `邮件任务 ${waiting} 个在等结果（累计 ${tasks.length}）` : '',
        relay?.pendingCount?.() ? `⚖️ ${relay.pendingCount()} 个授权在等批复（yes/no 令牌已发信）` : '',
        Object.keys(config.permissions?.byWorkspace ?? {}).length ? `权限策略 ${Object.keys(config.permissions?.byWorkspace).length} 个工作区有设定档位` : '',
        cat ? `🧠 默认模型 ${cat.default?.provider}/${cat.default?.model} · ${effortText(cat.default?.effort)}。发 models 查看全部档位。` : '',
      ].filter(Boolean)
      return wrap('status', '✔', lines.join('\n'))
    }

    case 'ws': {
      const rows = workspaces.map((w) => `  ${w.title || '(未命名)'}  ${shortId(w.id)}  ${w.sessionIds.length} 会话`)
      const example = workspaces.length ? `\n查看会话：ls ${shortId(workspaces[0].id)} 10\n新任务：new ${shortId(workspaces[0].id)} 请整理附件` : '请先在本机设置中添加工作区。'
      return wrap('ws', '✔', [`工作区 ${workspaces.length} 个（名称含空格时请用短 ID）：`, ...rows, example].join('\n'))
    }

    case 'ls': {
      const ws = resolveWorkspace(workspaces, command.argv[0])
      if (!ws) return wrap('ls', '✘', `找不到工作区「${command.argv[0]}」，先执行 ws。`)
      const n = Math.min(Math.max(command.n ?? 20, 1), SHORT_CAP)
      const mine = ws.sessionIds
        .map((id) => sessions.find((s) => s.sessionId === id))
        .filter(Boolean)
        .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
        .slice(0, n)
      const rows = mine.map((s) => `  ${s.running ? '🔄' : s.blank ? '·' : '✓'}  ${shortId(s.sessionId)}  ${excerpt(s.title || '未命名', 40)}  ${ago(s.updatedAt)}${s.model ? `  ⚙ ${s.model.split('/').pop()}` : ''}`)
      return wrap('ls', '✔', [`「${ws.title}」最近 ${mine.length} / 共 ${ws.sessionIds.length}：`, ...rows, '', '查内容：log <短ID> · 模型：models',
        mine.length ? `续聊：send ${shortId(mine[0].sessionId)} 请继续` : `新建：new ${shortId(ws.id)} 请整理附件`].join('\n'))
    }

    case 'log': {
      const sid = restoreId(command.argv[0], sessions)
      if (!sid) return wrap('log', '✘', `会话「${command.argv[0]}」不唯一或不存在，短 ID 见 ls。`)
      return renderLog({ ctx, config, state, sessions, workspaces, sid, page: command.page ?? threadCtx?.nextPage ?? 1, threadCtx, inbound })
    }

    case 'ok': {
      const token = String(command.argv[0] ?? '').trim().toLowerCase()
      const grant = state.grants?.[token]
      if (!grant || grant.expiresAt < Date.now()) return wrap('ok', '✘', '令牌无效或已过期，重新 log。')
      if (grant.operator && inbound?.from && grant.operator !== inbound.from) return wrap('ok', '✘', '令牌不属于你。')
      delete state.grants[token]
      return renderLog({ ctx, config, state, sessions, workspaces, sid: grant.sessionId, page: 1, threadCtx: null, inbound, grantedUntil: grant.expiresAt })
    }

    case 'more': {
      if (threadCtx?.operator && threadCtx.operator !== inbound.from) return wrap('more', '✘', '该线程属于另一个发件人。')
      if (!threadCtx?.sessionId) {
        return wrap('more', '✘', '这条线程没有可翻的页，先执行 log <会话ID>。')
      }
      const carried = Number(threadCtx.grantedUntil ?? 0) > Date.now() ? threadCtx.grantedUntil : undefined
      return renderLog({ ctx, config, state, sessions, workspaces, sid: threadCtx.sessionId, page: threadCtx.nextPage ?? 2, threadCtx, inbound, grantedUntil: carried })
    }

    case 'new': {
      const ws = resolveWorkspace(workspaces, command.argv[0])
      if (!ws) return wrap('new', '✘', `找不到工作区「${command.argv[0]}」，先执行 ws。`)
      if (!execAllowed(config, ws)) return wrap('new', '✘', `工作区「${ws.title}」不在 exec.allowWorkspaces 名单内。`)
      const attach = stageAndBlock(command.body, inbound.attachments, ws.path, config, inbound.messageId)
      // 会话 ID 由入站邮件派生：崩溃后重放同一封信不会双开；prompt 的 requestId 同理由控制器去重。
      const sid = deriveSessionId(inbound.messageId, ws.id)
      const created = await ctx.sessionController.create({ workspaceId: ws.id, sessionId: sid })
      // 权限档位先于 prompt 套用：首回合就跑在正确的沙箱/授权组合上。
      let permNote = ''
      const tier = config.permissions?.byWorkspace?.[ws.id] ?? config.permissions?.byWorkspace?.[ws.title]
      if (tier) {
        try { permissionApi(ctx).set(created.sessionId, tier); permNote = ` · 权限 ${tier}` }
        catch (error) { permNote = ` · ⚠️ 权限套用失败（${error?.message ?? error}）` }
      }
      const rid = deriveRequestId(inbound.messageId, 'new')
      await ctx.sessionController.prompt(
        { requestId: rid, sessionId: created.sessionId, mode: 'queue', content: [{ type: 'text', text: attach.promptText }] },
        AbortSignal.timeout(20_000),
      )
      return ackTask({ ctx, config, state, kind: 'new', sessionId: created.sessionId, wsTitle: ws.title + permNote, body: command.body, inbound, attach })
    }

    case 'send': {
      const sid = restoreId(command.argv[0], sessions)
      if (!sid) return wrap('send', '✘', `会话「${command.argv[0]}」不唯一或不存在，短 ID 见 ls。`)
      const ws = workspaces.find((w) => w.sessionIds.includes(sid))
      if (!execAllowed(config, ws)) return wrap('send', '✘', '目标会话所在工作区不在 exec.allowWorkspaces 名单内。')
      const session = sessions.find((s) => s.sessionId === sid)
      // 工作区未注册时回落到会话 cwd（agent 本来就在那儿干活）。
      const attach = stageAndBlock(command.body, inbound.attachments, ws?.path ?? session?.cwd, config, inbound.messageId)
      const rid = deriveRequestId(inbound.messageId, 'send')
      const submission = await ctx.sessionController.prompt(
        { requestId: rid, sessionId: sid, mode: 'queue', content: [{ type: 'text', text: attach.promptText }] },
        AbortSignal.timeout(20_000),
      )
      return ackTask({ ctx, config, state, kind: 'send', sessionId: sid, wsTitle: ws?.title ?? '', title: session?.title, body: command.body, inbound, attach, viaReply: command.via === 'reply', queued: submission?.queued })
    }

    case 'stop': {
      if (config.exec?.allowStop !== true) {
        return wrap('stop', '✘', 'stop 未启用（L3）。确需远程中断：本机 config.json 设 exec.allowStop=true。')
      }
      const sid = restoreId(command.argv[0], sessions)
      if (!sid) return wrap('stop', '✘', `会话「${command.argv[0]}」不唯一或不存在，短 ID 见 ls。`)
      await ctx.sessionController.cancel({ sessionId: sid })
      return wrap('stop', '✔', `已请求中断 ${shortId(sid)} 的进行中回合（待输入队列保留）。`)
    }

    case 'perm': {
      const api = permissionApi(ctx)
      if (!api.available) return wrap('perm', '✘', '未挂权限预设服务。')
      const names = api.names()
      const fmt = names.map((n) => { const s = api.resolve(n); return `${n}（沙箱 ${s.sandbox} · 授权 ${s.approval}）` }).join('\n')
      if (command.argv.length === 0) {
        const pol = Object.entries(config.permissions?.byWorkspace ?? {}).map(([k, v]) => `  ${k} → ${v}`).join('\n')
        return wrap('perm', '✔', ['可用档位：', fmt, '', '工作区默认（作用于邮件 new 的会话）：', pol || '  （未设置，跟随宿主默认）', '', '设置：perm <工作区> <档位> · 单切会话：perm <短ID> <档位>'].join('\n'))
      }
      const target = command.argv[0]
      const tier = command.argv[1]
      if (tier && !names.includes(tier)) return wrap('perm', '✘', `没有档位「${tier}」。可用：${names.join(' / ')}`)
      const sid = /^[0-9a-f]{4,}$/i.test(String(target)) ? restoreId(target, sessions) : null
      if (sid) {
        if (!tier) { const cur = api.current(sid); return wrap('perm', '✔', `会话 ${shortId(sid)} 当前档位：${cur ?? '（会话未驻留，读不到）'}。可切：${names.join(' / ')}`) }
        try {
          const spec = api.set(sid, tier)
          return wrap('perm', '✔', `会话 ${shortId(sid)} 已切到 ${tier}（沙箱 ${spec.sandbox} · 授权 ${spec.approval}），下一回合生效。`)
        } catch (error) { return wrap('perm', '✘', `切换失败：${error?.message ?? error}`) }
      }
      const ws = resolveWorkspace(workspaces, target)
      if (!ws) return wrap('perm', '✘', `目标「${target}」既不是会话短 ID 也不是已知工作区。先看 ws / ls。`)
      if (!tier) {
        const cur = config.permissions?.byWorkspace?.[ws.id] ?? config.permissions?.byWorkspace?.[ws.title]
        return wrap('perm', '✔', `工作区「${ws.title}」的邮件建会话档位：${cur ?? '（跟随宿主默认）'}。可设：${names.join(' / ')}`)
      }
      config.permissions = { ...(config.permissions ?? {}), byWorkspace: { ...(config.permissions?.byWorkspace ?? {}), [ws.id]: tier } }
      try { saveConfig?.(config) } catch (error) { return wrap('perm', '✘', `写 config 失败：${error?.message ?? error}`) }
      return wrap('perm', '✔', `工作区「${ws.title}」已设档位 ${tier}：之后邮件 new 自动套用；已有会话不受影响（单切用 perm <短ID> <档位>）。`)
    }

    case 'models': {
      const cat = await modelCatalog(ctx)
      if (!cat) return wrap('models', '✘', '模型目录读取失败（模型服务不可用？）。')
      const lines = [`默认：${cat.default?.provider ?? '?'}/${cat.default?.model ?? '?'} · ${effortText(cat.default?.effort)}`, '']
      let count = 0
      for (const g of cat.providers ?? []) {
        if (count >= 60) { lines.push('  …（清单过长已截断）'); break }
        lines.push(`📦 ${g.name}（${g.id}）`)
        for (const m of g.models ?? []) {
          count += 1
          if (count > 60) break
          const isDefault = cat.default && g.id === cat.default.provider && m.id === cat.default.model
          lines.push(`   ${isDefault ? '★ ' : '  '}${g.id}/${m.id}${m.name && m.name !== m.id ? `  ${m.name}` : ''}`)
        }
      }
      for (const fl of cat.failures ?? []) lines.push(`⚠ ${fl.name}（${fl.id}）目录失败：${fl.message}`)
      lines.push('', modelHints(cat), '', '更换：model <会话短ID> <名称或关键词> [强度]',
        '先用 ls 查短 ID。例：model abcd1234 ' + cat.default?.model + ' ' + (cat.default?.effort === 'medium' ? '中' : cat.default?.effort || ''),
        '桌面队列沿用桌面设置。')
      return wrap('models', '✔', lines.join('\n'))
    }

    case 'model': {
      const sid = command.argv[0] ? restoreId(command.argv[0], sessions) : null
      const cat = await modelCatalog(ctx)
      const hint = '\n\n' + modelHints(cat) + '\n桌面队列沿用桌面设置。'
      if (!sid) return wrap('model', '✘', '用法：model <会话短ID> [模型关键词] [强度]。短 ID 见 ls。' + hint)
      const session = sessions.find((s) => s.sessionId === sid)
      const args = command.argv.slice(1)
      const effort = args.length > 1 ? parseEffort(args.at(-1)) : undefined
      if (effort) args.pop()
      const kw = args.join(' ').trim()
      if (!kw) {
        const cur = session?.model || (cat ? `${cat.default.provider}/${cat.default.model}（默认，未单独选过）` : '未知')
        return wrap('model', '✔', `会话 ${shortId(sid)} 当前模型：${cur} · ${effortText(ctx.sessionController.effortFor?.(sid) || cat?.default?.effort)}\n更换：model ${shortId(sid)} <名称或关键词> [强度]` + hint)
      }
      if (!cat) return wrap('model', '✘', '模型目录不可用，无法匹配关键词。')
      const hits = findModelMatches(cat, kw)
      if (hits.length === 0) return wrap('model', '✘', `没有匹配「${kw}」的模型。` + hint)
      if (hits.length > 1) {
        return wrap('model', 'ⓘ', `「${kw}」匹配到 ${hits.length} 个。请写完整名称，例如 model ${shortId(sid)} ${hits[0].provider}/${hits[0].model}` + hint)
      }
      const ws = workspaces.find((w) => w.sessionIds.includes(sid))
      if (!execAllowed(config, ws)) return wrap('model', '✘', '目标会话所在工作区不在 exec.allowWorkspaces 名单内。')
      const choice = cat.providers.find(g => g.id === hits[0].provider).models.find(m => m.id === hits[0].model)
      if (effort && !choice.efforts?.includes(effort)) return wrap('model', '✘', '该模型不支持此强度。' + hint)
      const selectedEffort = effort || defaultEffort(choice)
      try {
        const r = await ctx.sessionController.selectModel({ sessionId: sid, provider: hits[0].provider, model: hits[0].model, ...(selectedEffort ? { effort: selectedEffort } : {}) })
        if (r?.error) return wrap('model', '✘', `切换被拒：${r.error?.message ?? JSON.stringify(r.error).slice(0, 140)}`)
        return wrap('model', '✔', `会话 ${shortId(sid)} 下一回合起用 ${hits[0].provider}/${hits[0].model} · ${effortText(selectedEffort)}。\n继续：send ${shortId(sid)} 你的要求` + hint)
      } catch (error) {
        return wrap('model', '✘', `切换失败：${error?.message ?? error}`)
      }
    }

    case 'answer': {
      const sent = ctx.sessionController.answer?.(command.argv[0], command.body, inbound.from)
      return wrap('answer', sent ? '✔' : '✘', sent ? '回答已提交。' : '问题已失效或答案数量不对，请查看原信。')
    }
    case 'yes':
    case 'no': {
      const approve = command.name === 'yes'
      const hit = relay?.decide?.(command.argv[0], approve)
      if (!hit) return wrap(command.name, '✘', `令牌无效或已处理${relay && relay.pendingCount ? `（当前在等 ${relay.pendingCount()} 个批复）` : ''}。过期、已被处理、或已使用过都会让令牌作废。`)
      return wrap(command.name, '✔', `${approve ? '✅ 已允许本次操作' : '⛔ 已拒绝'}（工具 ${hit.toolName}，会话 ${shortId(hit.sessionId)}）。任务继续运行，结果照常回信。`)
    }

    default:
      return wrap(command.name, '🚧', `「${command.name}」即将开放。现在可用：help / status / ws / ls / log / more / new / send / stop`)
  }
}

/**
 * log/ok/more 共用渲染：档位检查（off 硬拒、titles 发令牌、full 或已授权读正文）。
 * grantedUntil 随线程上下文传递——一次 ok，线程内翻页不再重复要令牌。
 */
async function renderLog({ ctx, config, state, sessions, workspaces, sid, page, threadCtx, inbound, grantedUntil }) {
  const ws = workspaces.find((w) => w.sessionIds.includes(sid))
  const exposure = ws ? exposureOf(config, ws) : (config.logExposure.default ?? 'titles')
  const session = sessions.find((s) => s.sessionId === sid)
  const head = `${session?.title || '未命名'}（${shortId(sid)}）· ${ws?.title ?? session?.cwd ?? ''}${session?.running ? ' · 在跑' : ''}`
  if (exposure === 'off') {
    return { subject: `[shaoli] log ${shortId(sid)} ✘`, body: `${head}\n本工作区已禁用正文外发（off），邮件端不可解锁。` }
  }
  const elevated = Number(grantedUntil ?? 0) > Date.now()
  if (exposure === 'titles' && !elevated) {
    const token = issueGrant(state, sid, inbound?.from, config)
    const mins = config.logExposure.grantMinutes ?? 30
    return { subject: `[shaoli] log ${shortId(sid)} ⓘ`, body: [
      head,
      `更新 ${ago(session?.updatedAt)}。要读正文，回复本邮件两行（${mins} 分钟有效，仅本会话）：`,
      '  #k:<你的口令>',
      `  ok ${token}`,
    ].join('\n') }
  }
  const beforeSeq = page > 1 ? threadCtx?.nextBeforeSeq : undefined
  if (page > 1 && beforeSeq === undefined) {
    return { subject: `[shaoli] log ${shortId(sid)} ✘`, body: `没有上一页记录，先重新执行 log ${shortId(sid)}。` }
  }
  const result = await ctx.sessionController.events(
    { address: { kind: 'session', sessionId: sid }, beforeSeq, maxMessages: 12 },
    AbortSignal.timeout(15_000),
  )
  const lines = renderEvents(result.records)
  const seqs = result.records.map((r) => r.event?.seq).filter((x) => Number.isFinite(x))
  const nextBefore = result.nextBefore ?? (seqs.length ? Math.min(...seqs) : beforeSeq)
  const footer = result.hasMore ? ['更早：回复 more（第一行 #k:你的任务口令，第二行 more）'] : ['']
  // 不再钳长度：超长由 outbox.sendSplit 自动分封全量送达。
  const body = [head, ...lines, ...footer].join('\n')
  return {
    subject: `[shaoli] log ${shortId(sid)} ${elevated ? '★' : '✔'}`,
    body,
    threadContext: { cmd: 'log', ...(inbound?.from ? { operator: inbound.from } : {}), sessionId: sid, nextBeforeSeq: nextBefore, nextPage: page + 1, ...(grantedUntil ? { grantedUntil } : {}) },
  }
}

/** 模型关键词匹配：全等（provider/model 或模型名）优先，其次包含；有强命中就丢弃弱命中。 */
export function findModelMatches(cat, kw) {
  const k = String(kw).toLowerCase()
  const seen = new Set()
  const strong = []
  const weak = []
  for (const g of cat.providers ?? []) {
    for (const m of g.models ?? []) {
      const key = `${g.id}/${m.id}`
      if (seen.has(key)) continue
      seen.add(key)
      const full = key.toLowerCase()
      if (full === k || m.id.toLowerCase() === k) strong.push({ provider: g.id, model: m.id })
      else if (m.id.toLowerCase().includes(k) || String(m.name ?? '').toLowerCase().includes(k) || full.includes(k)) weak.push({ provider: g.id, model: m.id })
    }
  }
  return strong.length ? strong : weak
}

/** 发放一次性读令牌：过期即清，活跃上限 20。 */
function issueGrant(state, sessionId, operator, config) {
  state.grants ??= {}
  const now = Date.now()
  for (const [token, g] of Object.entries(state.grants)) if (g.expiresAt <= now) delete state.grants[token]
  const live = Object.keys(state.grants)
  if (live.length >= 20) delete state.grants[live[0]]
  const token = randomBytes(3).toString('hex')
  state.grants[token] = { sessionId, operator: operator ?? '', expiresAt: now + (config.logExposure.grantMinutes ?? 30) * 60_000 }
  return token
}

/** exec 白名单（空名单 = 不限）。 */
function execAllowed(config, ws) {
  const allow = config.exec?.allowWorkspaces ?? []
  if (!allow.length) return true
  if (!ws) return false
  return allow.some((a) => a === ws.id || a === ws.title || shortId(ws.id) === a)
}

/** 附件暂存 + prompt 前缀块（无附件原样直通，不产生任何副作用）。 */
function stageAndBlock(body, attachments, workspacePath, config, messageId) {
  if (!attachments?.length) return { promptText: body, files: [], skipped: [] }
  const subDir = String(messageId ?? 'mail').replace(/[^a-zA-Z0-9]/g, '').slice(0, 12)
  const staged = stageAttachments({ workspacePath, attachments, config, subDir })
  const block = attachmentPromptBlock(staged)
  return { ...staged, promptText: block ? `${block}\n\n${body}` : body }
}

/** prompt 受理后的共同尾部：捕获游标、登记任务、生成 ack 回信。 */
async function ackTask({ ctx, config, state, kind, sessionId, wsTitle, title, body, inbound, attach, viaReply, queued }) {
  const rid = deriveRequestId(inbound.messageId, kind)
  let afterSeq = -1
  try {
    afterSeq = (await ctx.sessionController.state({ sessionId }, AbortSignal.timeout(15_000))).cursor
  } catch { /* 读不到就从 -1 全量看，宁可多回不漏回 */ }
  const taskId = taskIdFor(inbound.messageId, kind)
  const selected = queued ? undefined : ctx.sessionController.modelFor?.(sessionId)
  const effort = queued ? undefined : ctx.sessionController.effortFor?.(sessionId)
  const task = {
    taskId, kind, sessionId, wsTitle, cwd: '', model: selected, effort,
    title: (title || body).slice(0, 60),
    operator: inbound.from, inboundMessageId: inbound.messageId,
    references: inbound.references ?? [], requestId: rid,
    afterSeq, startedAt: Date.now(), status: 'watching', ...(queued ? { queued: true } : {}),
  }
  state.tasks[taskId] = task
  const sid = shortId(sessionId)
  const attachNote = [
    attach?.note ? '⚠ ' + attach.note : '',
    attach?.files?.length ? `📎 附件 ${attach.files.length} 个已放入工作区：${attach.files.map(f => f.filename).join('、')}` : '',
    attach?.skipped?.length ? '⚠ 跳过附件：' + excerpt(attach.skipped.map(s => `${s.filename}（${s.reason}）`).join('；'), 400) : '',
  ].filter(Boolean).join('\n')
  const cat = await modelCatalog(ctx)
  return {
    subject: `[shaoli] ${kind} ✔ ${sid}`,
    body: [
      `${queued ? '已交给 Codex 桌面队列，等待桌面执行' : kind === 'new' ? '已建会话并排队' : '已追加输入'}${viaReply ? '（经回复线程转发）' : ''}（${sid}${wsTitle ? ` · ${wsTitle}` : ''}）。`,
      `内容：${excerpt(body, 80)}`,
      queued ? '请保持桌面端在线。模型、强度、权限和审批由桌面端决定。'
        : selected ? `🧠 模型：${selected} · ${effortText(effort)}` : cat?.default ? `🧠 默认模型：${cat.default.provider}/${cat.default.model} · ${effortText(cat.default.effort)}` : '',
      attachNote,
      `完成后会另发结果，最长等待 ${config.exec?.taskTimeoutMinutes ?? 30} 分钟。请勿重复提交。`,
      followupHint(sid),
      `▶ 速用：log ${sid} 查进度 · model ${sid} <名> [强度] 换模型 · perm ${sid} <档位> 调权限`,
      cat ? modelHints(cat) : '',
    ].filter(Boolean).join('\n'),
    // 链式 follow-up：这条 ack 的回复线程也继承"回复=给该会话下指令"。
    threadContext: { followupSessionId: String(sessionId) },
    task,
  }
}

/** 会话事件页 → 邮件行（只渲染人关心的三类）。 */
export function renderEvents(records = []) {
  const lines = []
  for (const record of records) {
    const event = record?.event
    if (!event) continue
    const stamp = event.time ? `${hhmm(event.time)} ` : ''
    if (event.type === 'user/message') {
      lines.push(`${stamp}🗣 ${excerpt(blocksToText(event.data?.content), 200)}`)
    } else if (event.type === 'assistant/message') {
      lines.push(`${stamp}🤖 ${excerpt(blocksToText(event.data?.message?.content ?? event.data?.content), 300)}`)
    } else if (event.type === 'turn/end') {
      lines.push(`${stamp}── 回合 ${event.data?.turn ?? '?'} 结束 ──`)
    } else if (event.type === 'session/title') {
      lines.push(`${stamp}📌 标题 → ${excerpt(event.data?.title, 60)}`)
    }
  }
  return lines.length ? lines : ['（本页没有可读消息）']
}

function humanUptime(ms) {
  const min = Math.floor(ms / 60_000)
  if (min < 60) return `${min} 分`
  const h = Math.floor(min / 60)
  if (h < 24) return `${h} 时 ${min % 60} 分`
  return `${Math.floor(h / 24)} 天 ${h % 24} 时`
}

const wrap = (name, mark, body) => ({ subject: `[shaoli] ${name} ${mark}`, body })
