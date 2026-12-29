import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { protect, unprotect } from './secrets.js'
import { join } from 'node:path'

/** 取 少鵹用户目录：优先环境变量，回落到当前用户本地应用数据目录。 */
export function resolveHome() {
  const fromEnv = process.env.SHAOLI_HOME
  if (typeof fromEnv === 'string' && fromEnv.trim()) return fromEnv.trim()
  return process.env.LOCALAPPDATA || join(homedir(), '.local', 'share')
}

export function configDir() {
  return join(resolveHome(), 'codex-email-shaoli')
}

export function configPath() {
  return join(configDir(), 'config.json')
}

/**
 * 默认配置（模板值均为"未启用/未配置"，不含凭据）。
 * 字段语义见设计稿 §3–§7。
 */
export const DEFAULTS = {
  _说明: '本文件由 codex-email-shaoli（少鵹）读写。口令字段只存 sha256 摘要；IMAP/SMTP 授权码留本机、日志与回显一律脱敏。',
  enabled: false,
  codex: { workspaces: [], startup: false, includeLocal: false, resetForecast: true, resetLeadMinutes: 0 },
  imap: {
    host: 'imap.qq.com',
    port: 993,
    secure: true,
    rejectUnauthorized: true,
    user: '',
    pass: '',
    mailbox: 'INBOX',
    pollSeconds: 60,
    /** 整轮 tick 的保险丝（秒）：休眠唤醒后的僵尸 TCP 连接可能卡死轮询链，
     *  超时强制弃轮（水位保证不漏不重）并尽快重试。 */
    tickTimeoutSeconds: 180,
  },
  smtp: {
    host: 'smtp.qq.com',
    port: 465,
    secure: true,
    rejectUnauthorized: true,
    allowInsecure: false,
    user: '',
    pass: '',
    from: '',
    fromName: '少鵹 Shaoli',
  },
  operator: {
    /** 发件人白名单（精确地址，小写比较）。 */
    allowFrom: [],
    /** 任务口令的 sha256 十六进制摘要；空串 = 门禁未启用 = 一切执行类指令拒绝。 */
    keyHash: '',
    /** 口令轮换时间（ISO），审计展示用，不参与判定。 */
    keyRotatedAt: '',
  },
  limits: {
    maxPerMinute: 6,
    minIntervalSeconds: 20,
    bodyMaxChars: 4000,
    /** {提问}/{最后回复} 摘录长度（字符）。 */
    excerptChars: 700,
    /** 长文分封的单次最多发几封（预算与上限双保险）。 */
    maxParts: 8,
    /** 每轮收件最多检查的信数；超出窗口要求重建基线（防积压轰炸）。 */
    maxUidScan: 100,
    /** 口令连续失败达到此数则临时锁死执行类指令。 */
    maxKeyFails: 5,
    lockoutMinutes: 15,
  },
  /** L1 正文外发档位：default 或按工作区 id 覆盖，'titles' | 'full' | 'off'。
   *  titles 档可用邮件临时授权（log 回令牌 → 回 ok <令牌>），无需回本机改配置。 */
  logExposure: { default: 'titles', workspaces: {}, grantMinutes: 30 },
  /** 工作区可选 read-only 或 workspace-write。 */
  permissions: { byWorkspace: {} },
  /** P3 执行类命令。空 allowWorkspaces = 不限工作区（口令+白名单已是主闸）。 */
  exec: {
    /** 单任务监视预算（分钟），超时发"仍在跑"提示并停看，不重复发起。 */
    taskTimeoutMinutes: 30,
    /** 允许 new/send 落入的工作区（标题或 id）列表；空 = 全部允许。 */
    allowWorkspaces: [],
    /** stop 属 L3，默认关。 */
    allowStop: false,
    /** P6 邮件批复：approval/request 与界面赛跑，谁先答谁赢。 */
    approvals: { enabled: true, tokenMinutes: 15 },
    /** wait 单片时长（秒）：越长越省调用，越短对超时/取消越灵敏。 */
    watchSliceSeconds: 30,
  },
  /** 系统事件看门狗（P5 启用）。 */
  watchdog: {
    enabled: false,
    pollSeconds: 20,
    onLock: true,
    onUnlock: false,
  },
  /** P4 附件：入站附件落目标工作区 .shaoli/attachments/，并在 prompt 顶部给出可读路径。 */
  attachments: {
    enabled: true,
    /** 单文件字节上限（QQ 附件常见图片/文档，20MB 足够）。 */
    maxBytes: 20 * 1024 * 1024,
    /** 单封最多暂存几个附件。 */
    maxFiles: 5,
    /** 额外黑名单扩展名（在内置可执行黑名单之上）。 */
    blockExt: [],
  },
  /** LLM 工具 shaoli_sendmail：agent 主动给机主发信（收件人硬编码为白名单首位）。 */
  agentTool: {
    enabled: true,
    /** 单会话发信上限（防循环刷屏；全局每分钟上限复用 limits）。 */
    maxPerSession: 30,
    /** 正文最大字符数，超出截断。 */
    maxChars: 8000,
    subjectPrefix: '[agent]',
  },
  /** 离开模式（吸收自 dsh-email-notify；P5 起接管其全部语义）。 */
  awayMode: false,
  /** 出站通知（吸收自 dsh-email-notify）。 */
  notify: {
    enabled: true,
    events: { turnEnd: true, approval: true, question: true },
    /** 子会话（subagent/workflow 子任务）的通知也发？默认只报主对话。 */
    includeSubagents: false,
    /** 自定义模板（占位符兼容 email-notify：{图标}{会话}{状态}{工作区}{时间}{地址}{详情}{最后回复}{回合}{用时}）。 */
    subjectTemplate: '',
    bodyTemplate: '',
    /** {地址} 的取值（邮件里给你留的回窗口链接）。 */
    linkBase: 'http://127.0.0.1:17361',
  },
}

const isPlainObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)

/** 两层深合并：文件值覆盖默认值；未知键原样保留（向前兼容手工添加的键）。 */
export function mergeConfig(defaults, loaded) {
  const out = { ...defaults }
  for (const [key, value] of Object.entries(loaded ?? {})) {
    out[key] = isPlainObject(value) && isPlainObject(defaults[key]) ? mergeConfig(defaults[key], value) : value
  }
  return out
}

/** 读取配置；文件不存在时返回默认值副本（不落盘，落盘交给 ensureConfig）。 */
export function loadConfig() {
  try {
    const raw = readFileSync(configPath(), 'utf8')
    const config = mergeConfig(DEFAULTS, JSON.parse(raw))
    for (const section of [config.smtp, config.imap]) section.pass = unprotect(section.pass)
    return config
  } catch (error) {
    if (error?.code === 'ENOENT') return structuredClone(DEFAULTS)
    throw new Error(`codex-email-shaoli: 配置文件损坏（${configPath()}）：${error.message}`, { cause: error })
  }
}

/** 首次运行落盘模板（带 _说明 注释），已存在则原样返回。 */
export function ensureConfig() {
  const path = configPath()
  if (!existsSync(path)) {
    mkdirSync(configDir(), { recursive: true })
    writeFileSync(path, `${JSON.stringify(DEFAULTS, null, 2)}\n`, 'utf8')
  }
  return loadConfig()
}

/** 原子写回（临时文件 + rename），供后续里程碑的设置更新使用。 */
export function saveConfig(config) {
  mkdirSync(configDir(), { recursive: true })
  const path = configPath()
  const tmp = `${path}.tmp`
  const saved = structuredClone(config)
  for (const section of [saved.smtp, saved.imap]) section.pass = protect(section.pass)
  writeFileSync(tmp, `${JSON.stringify(saved, null, 2)}\n`, 'utf8')
  renameSync(tmp, path)
  return path
}

/** 脱敏视图：任何日志、诊断输出、回显一律走这里，凭据永不见天日。 */
export function publicConfig(config) {
  const mask = (section) => ({
    ...section,
    pass: section.pass ? `(${String(section.pass).length} 字符，已配置)` : '(未配置)',
  })
  return {
    ...config,
    imap: mask(config.imap),
    smtp: mask(config.smtp),
    operator: { ...config.operator, keyHash: config.operator.keyHash ? `(${config.operator.keyHash.slice(0, 8)}…, 已配置)` : '(未生成)' },
  }
}

/** 配置完整度清单：[缺失项描述]，空数组 = 就绪。诊断与"未就绪拒绝"共用。 */
export function describeReadiness(config) {
  const missing = []
  if (!config.enabled) missing.push('enabled=false（主开关未开）')
  if (!config.imap.user) missing.push('imap.user')
  if (!config.imap.pass) missing.push('imap.pass')
  if (!config.smtp.user) missing.push('smtp.user')
  if (!config.smtp.pass) missing.push('smtp.pass')
  if (!config.operator.allowFrom.length) missing.push('operator.allowFrom（白名单为空，一切来信将被忽略）')
  if (!config.operator.keyHash) missing.push('operator.keyHash（口令未生成，执行类指令不可用）')
  return missing
}
