/**
 * 少鵹通知模板引擎（参照 dsh-email-notify 的 template.js，占位符体系与语义对齐，
 * 这样从旧插件迁移来的自定义模板能直接跑；差异仅两处：默认即详细档、结尾不带自我署名尾注）。
 *
 * 约定：
 * - 中文大括号占位符 {会话}；前后空格也认（{ 会话 }）；
 * - 认不出的占位符渲染成空串（不留 {会化} 残骸），设置页保存前用 unknownPlaceholders 当场提示；
 * - tidyText 压掉空占位符留下的连续空行，所以详情为空时不会撑出白块。
 */

/** 主题（单行）：图标 + 会话 + 状态。 */
export const DEFAULT_SUBJECT = '{图标} {会话} · {状态}'

/**
 * 分事件默认正文——直接是"详细档"（少鵹主打遥控，通知信息量优先）。
 * {详情} 在授权/提问时展开成工具原因/问题选项；完成时留空由 tidyText 收掉。
 */
export const DEFAULT_BODIES = {
  turnEnd: [
    '📁 工作区：{工作区}',
    '💬 会话：{会话}',
    '📊 状态：{状态} · 会话 {短ID} · 用时 {用时}',
    '{模型行}',
    '🕐 时间：{时间} · 离开模式：{离开模式}',
    '{详情}',
    '{提问}',
    '{最后回复}',
    '🔗 仅在运行少鵹的电脑上回窗口：{地址}',
    '↩️ 保留主题里的 [sha-ref:…]，在引用上方写两行：',
    '#k:你的任务口令',
    '请继续上一步',
    '另写邮件可用 send {短ID} <指令> · log {短ID} 看记录 · model {短ID} <模型> [强度] 换模型',
  ].join('\n'),
  approval: [
    '📁 工作区：{工作区}',
    '💬 会话：{会话}',
    '📊 状态：{状态}',
    '🔧 工具：{工具}',
    '🕐 时间：{时间} · 离开模式：{离开模式}',
    '{详情}',
    '🔗 回窗口：{地址}',
    '请先核对操作内容。收到批复令牌后，首行写 #k:你的任务口令，第二行写 yes 令牌 或 no 令牌。桌面端发起的审批请回桌面处理。',
  ].join('\n'),
  question: [
    '📁 工作区：{工作区}',
    '💬 会话：{会话}',
    '📊 状态：{状态}',
    '🕐 时间：{时间} · 离开模式：{离开模式}',
    '{详情}',
    '🔗 回窗口：{地址}',
    '收到提问令牌时，首行写 #k:你的任务口令，第二行写 answer 令牌 答案。无令牌请回桌面处理。',
  ].join('\n'),
}

/** 占位符总表：设置页据此渲染"说明书"，宿主与界面共用一份。 */
export const PLACEHOLDERS = [
  { key: '短ID', desc: '会话短 ID（8 位，可直接用于 send/log 命令）' },
  { key: '模型行', desc: '当前模型整行（如 🧠 模型：openai/gpt-6.2-sol，未知时整行消失）' },
  { key: '图标', desc: '✅ / ⚠️ / ⏹️ / 🔐 / ❓' },
  { key: '会话', desc: '会话名（左侧列表里显示的那个）' },
  { key: '状态', desc: '已完成 / 出错 / 已中止 / 需要你授权 / 等你回答' },
  { key: '工作区', desc: '工作目录完整路径' },
  { key: '项目名', desc: '工作区目录的最后一段名' },
  { key: '详情', desc: '授权的工具与原因 / 问题全文与选项；完成时为空' },
  { key: '摘要', desc: '一行摘要（工具名 / 问题首行）' },
  { key: '提问', desc: '本轮你的提问，值自带「🗣 本轮提问：」前缀，空时整行消失（按摘录长度截断）' },
  { key: '最后回复', desc: '助手最后回复，值自带「🤖 最后回复：」前缀，空时整行消失（按摘录长度截断）' },
  { key: '回合', desc: '回合编号或请求 ID' },
  { key: '用时', desc: '形如 7 分 24 秒' },
  { key: '时间', desc: '形如 12/12 11:08' },
  { key: '工具', desc: '需要授权的工具名（授权事件）' },
  { key: '地址', desc: '少鵹本机设置页（config.notify.linkBase）' },
  { key: '离开模式', desc: '开 / 关' },
  { key: '会话ID', desc: '会话内部 id（一般用不到）' },
]

/** 旧名 → 新名，保证迁移来的老模板不失效。 */
export const PLACEHOLDER_ALIASES = { 结果: '状态', 目录: '工作区' }

export const PLACEHOLDER_KEYS = [...PLACEHOLDERS.map((p) => p.key), ...Object.keys(PLACEHOLDER_ALIASES)]

const PATTERN = /\{([^{}\r\n]*)\}/g

/** 单趟替换：值里带的 {}（如助手回复里的 JSON）不会被二次解析。 */
export function renderTemplate(template, vars) {
  const values = vars ?? {}
  return String(template ?? '').replace(PATTERN, (_m, raw) => {
    const name = String(raw).trim()
    const key = PLACEHOLDER_ALIASES[name] ?? name
    const v = values[key]
    return v === undefined || v === null ? '' : String(v)
  })
}

/** 渲染后整理：并空行、去首尾空行、行尾空白。 */
export function tidyText(text) {
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n')
  const out = []
  for (const raw of lines) {
    const line = raw.replace(/[ \t]+$/, '')
    if (line === '' && (out.length === 0 || out[out.length - 1] === '')) continue
    out.push(line)
  }
  while (out.length && out[out.length - 1] === '') out.pop()
  return out.join('\n')
}

/** 主题按单行处理（换行在邮件主题里会被客户端吃掉）。 */
export function renderSubject(template, vars) {
  return tidyText(renderTemplate(template, vars)).replace(/\s*\n+\s*/g, ' ').replace(/\s{2,}/g, ' ').trim()
}

/** 空串/未配 = 用内置默认，好让将来改进默认能惠及没自定义的人。 */
export function resolveTemplate(configured, fallback) {
  const v = typeof configured === 'string' ? configured : ''
  return v.trim() === '' ? fallback : v
}

/** 找出拼错/不认识的占位符，供设置页保存前提示。 */
export function unknownPlaceholders(template) {
  const seen = new Set()
  const unknown = []
  for (const m of String(template ?? '').matchAll(PATTERN)) {
    const name = String(m[1]).trim()
    if (PLACEHOLDER_KEYS.includes(name) || seen.has(name)) continue
    seen.add(name)
    unknown.push(`{${name}}`)
  }
  return unknown
}
