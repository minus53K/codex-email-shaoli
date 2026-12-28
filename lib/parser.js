/**
 * 命令语法（纯函数，可离线单测）。
 *
 * 设计稿 §3：确定性语法，格式错误回 help 并指出错在哪。
 * 首词 = 命令名，大小写不敏感；参数按空格切分。
 */

/** 命令注册表：implemented 驱动 help 排版与命令路由。 */
export const COMMANDS = {
  answer: { implemented: true, usage: 'answer <令牌> <回答>', desc: '回答 Codex 的问题' },
  help:    { implemented: true, usage: 'help',                       desc: '帮助与当前状态摘要' },
  status:  { implemented: true, usage: 'status',                     desc: 'Codex 概览：会话总数、在跑任务、水位与门禁' },
  ws:      { implemented: true, usage: 'ws',                         desc: '工作区列表（短 ID | 标题 | 目录 | 会话数）' },
  ls:      { implemented: true, usage: 'ls <工作区> [条数]',           desc: '某工作区最近会话（默认 20 条）' },
  log:     { implemented: true, usage: 'log <会话ID> [页码]',          desc: '分页查看会话历史（受正文外发权限约束）' },
  more:    { implemented: true, usage: 'more',                       desc: '上一封 log 的下一页（在回复线程里直接回）' },
  ok:      { implemented: true, usage: 'ok <令牌>',                  desc: '凭 log ⓘ 的一次性令牌临时读正文' },
  yes:     { implemented: true, usage: 'yes <令牌>',                  desc: '批准等待中的工具授权（批复邮件里的令牌）' },
  no:      { implemented: true, usage: 'no <令牌>',                   desc: '拒绝等待中的工具授权' },
  perm:    { implemented: true, usage: 'perm | perm <目标> [档位]',   desc: '权限档位：目标可是工作区（存默认，作用于邮件新建的会话）或会话短ID（下一轮生效）' },
  models:  { implemented: true, usage: 'models',                       desc: '可用模型清单（provider/model 全名 + 默认标记 ★）' },
  model:   { implemented: true, usage: 'model <会话短ID> [模型关键词]', desc: '查/换会话的模型，下一回合生效' },
  models:  { implemented: true, usage: 'models',                       desc: '可用模型清单（provider/model + 默认标记）' },
  new:     { implemented: true, usage: 'new <工作区> <任务正文...>',    desc: '新建会话执行任务，完成后自动回信正文' },
  send:    { implemented: true, usage: 'send <会话ID> <文本...>',      desc: '向已有会话追加输入，完成后自动回信正文' },
  stop:    { implemented: true, usage: 'stop <会话ID>',               desc: '中断进行中的回合（默认关，需 exec.allowStop=true）' },
}

/**
 * 解析净化后的指令文本。
 * @param {string} stripped - 已剥引用、已去口令行的正文。
 * @returns {{ok: true, name: string, argv: string[], raw: string} | {ok: false, error: string, reason: 'empty'|'unknown'|'args'}}
 *   reason=unknown 专供"回复通知邮件=给会话下指令"的回退路由；其余错误照常走语法指引。
 */
export function parseCommand(stripped) {
  const text = String(stripped ?? '').trim()
  if (!text) return { ok: false, reason: 'empty', error: '正文为空（只带了口令行）。口令行之后请写一条命令，或发送 help 查看语法。' }
  const [head, ...rest] = text.split(/\s+/)
  const name = String(head).toLowerCase().replace(/[，。,.！!]$/, '')
  if (name === 'pwd' || name === '帮助') return { ok: true, name: 'help', argv: [], raw: text }
  if (!Object.hasOwn(COMMANDS, name)) {
    const near = Object.keys(COMMANDS).find((c) => c.startsWith(name.slice(0, 2)))
    return { ok: false, reason: 'unknown', error: `不认识命令「${head}」。${near ? `你是想发「${near}」吗？` : ''}发送 help 查看完整语法。` }
  }
  if (name === 'model' && !rest.length) return { ok: true, name: 'models', argv: [], raw: text }
  const spec = COMMANDS[name]
  if (name === 'ls') {
    const args = [...rest]
    const nIdx = args.findIndex((a, i) => i > 0 && /^\d+$/.test(a))
    const n = nIdx >= 0 ? Number(args.splice(nIdx, 1)[0]) : null
    if (args.length === 0) return { ok: false, reason: 'args', error: 'ls 需要一个工作区参数，例如：ls minha（工作区别名见 ws 命令）。' }
    return { ok: true, name, argv: args, n, raw: text }
  }
  if (name === 'log') {
    const args = [...rest]
    const pIdx = args.findIndex((a, i) => i > 0 && /^\d+$/.test(a))
    const page = pIdx >= 0 ? Number(args.splice(pIdx, 1)[0]) : 1
    if (args.length === 0) return { ok: false, reason: 'args', error: 'log 需要一个会话 ID 参数（短 ID 即可），例如：log 0a4f322f。会话 ID 见 ls 命令输出。' }
    return { ok: true, name, argv: args, page, raw: text }
  }
  if ((name === 'new' || name === 'send' || name === 'answer') ) {
    // 任务正文 = 命令名与首参之后的全部剩余文本（保留多行）。
    const m = new RegExp(`^\\s*${name}\\s+(\\S+)\\s*([\\s\\S]*)$`, 'i').exec(text)
    if (!m || !m[1]) return { ok: false, reason: 'args', error: `命令「${name}」缺少参数，用法：${spec.usage}` }
    const body = (m[2] ?? '').trim()
    if (!body) return { ok: false, reason: 'args', error: `「${name}」需要在参数之后写正文，用法：${spec.usage}` }
    return { ok: true, name, argv: [m[1]], body, raw: text }
  }
  if ((name === 'stop' || name === 'ok' || name === 'yes' || name === 'no') && rest.length === 0) {
    return { ok: false, reason: 'args', error: `命令「${name}」缺少参数，用法：${spec.usage}` }
  }
  return { ok: true, name, argv: rest, raw: text }
}
