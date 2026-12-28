/**
 * P4 附件暂存（设计稿 D5 保守路 b）：把来信附件写进目标工作区的
 * `.shaoli/attachments/`，返回可读绝对路径，交给 prompt 正文引用。
 *
 * 安全边界（不指望"路径引用"天然安全）：
 * - 文件名 basename 化 + 控制字符清洗，杜绝 `../` 逃逸；
 * - 可执行/脚本扩展名黑名单默认拦（防"邮件投毒→工作区落地→诱导执行"链路）；
 * - 单文件与单封数量上限，超限逐个降级为"已跳过"并如实回报，绝不整封崩。
 * 落盘失败只记状态不抛异常——附件是增强，不该拖垮主任务。
 */
import { mkdirSync, writeFileSync, realpathSync } from 'node:fs'
import { join, basename, extname, relative, isAbsolute } from 'node:path'

const ATTACH_DIR = join('.shaoli', 'attachments')

/** Windows 可执行/自动运行载体；.js/.sh 不拦（agent 只当文本/图片读，且是常见合法载荷）。 */
const BLOCKED_EXT = new Set([
  'exe', 'dll', 'bat', 'cmd', 'com', 'scr', 'msi', 'msp', 'vbs', 'vbe',
  'jse', 'wsf', 'wsh', 'ps1', 'psm1', 'pif', 'cpl', 'hta', 'lnk', 'jar',
])

const extOf = (name) => extname(name).slice(1).toLowerCase()

export function sanitizeFilename(name, fallback = 'file') {
  // 先剥任何目录成分（同时防 \ 与 /），再去控制字符。
  let base = basename(String(name ?? '').replace(/\\/g, '/'))
  // eslint-disable-next-line no-control-regex
  base = base.replace(/[\u0000-\u001f\u007f]/g, '').trim()
  if (!base || base === '.' || base === '..') base = fallback
  return base.replace(/[<>:"|?*]/g, '_').replace(/[. ]+$/, '_').replace(/\s+/g, '_').slice(0, 140)
}

export function isBlocked(name, extraBlock = []) {
  const e = extOf(name)
  return BLOCKED_EXT.has(e) || extraBlock.map((x) => String(x).toLowerCase().replace(/^\./, '')).includes(e)
}

/**
 * 暂存一批附件到 workspacePath/.shaoli/attachments/。
 * @returns {{ files: Array<{path, filename, bytes, kind}>, skipped: Array<{filename, reason}> }}
 */
export function stageAttachments({ workspacePath, attachments, config, logger, subDir = '' }) {
  const cfg = config.attachments ?? {}
  const files = []
  const skipped = []
  if (!attachments?.length) return { files, skipped }
  if (cfg.enabled === false) return { files, skipped, note: '附件功能未启用' }
  if (!workspacePath) return { files, skipped: attachments.map((a) => ({ filename: a.filename, reason: '目标无可用工作区路径' })) }

  const dir = join(workspacePath, ATTACH_DIR, subDir ? sanitizeFilename(subDir) : '').replace(/[\\/]+$/, '')
  const maxBytes = Number(cfg.maxBytes ?? 20 * 1024 * 1024)
  const maxFiles = Number(cfg.maxFiles ?? 5)
  const used = new Set()

  for (const a of attachments) {
    const safe = sanitizeFilename(a.filename)
    if (files.length >= maxFiles) { skipped.push({ filename: safe, reason: `超过单封上限 ${maxFiles}` }); continue }
    if (isBlocked(safe, cfg.blockExt ?? [])) { skipped.push({ filename: safe, reason: '可执行/脚本类型已拦截' }); continue }
    const bytes = a.content?.length ?? 0
    if (!a.content || bytes === 0) { skipped.push({ filename: safe, reason: '空内容或未随信取回正文' }); continue }
    if (bytes > maxBytes) {
      const cap = maxBytes >= 1024 * 1024 ? `${Math.round(maxBytes / 1024 / 1024)}MB` : `${Math.max(Math.round(maxBytes / 1024), 1)}KB`
      skipped.push({ filename: safe, reason: `超过单文件上限 ${cap}` })
      continue
    }
    // 同目录重名：stem_1.ext 递增，避免互相覆盖。
    const dot = safe.lastIndexOf('.')
    const stem = dot > 0 ? safe.slice(0, dot) : safe
    const ext = dot > 0 ? safe.slice(dot) : ''
    let finalName = safe
    let n = 1
    while (used.has(finalName.toLowerCase())) { finalName = `${stem}_${n}${ext}`; n += 1 }
    used.add(finalName.toLowerCase())
    const target = join(dir, finalName)
    try {
      mkdirSync(dir, { recursive: true })
      const rel = relative(realpathSync(workspacePath), realpathSync(dir))
      if (isAbsolute(rel) || rel.startsWith('..')) throw new Error('工作区路径越界')
      writeFileSync(target, a.content, { flag: 'wx' })
      files.push({ path: target, filename: finalName, bytes, kind: (a.contentType ?? '').startsWith('image/') ? 'image' : 'file' })
    } catch (error) {
      skipped.push({ filename: finalName, reason: `写入失败：${error?.code ?? error?.message ?? error}` })
    }
  }
  if (files.length) logger?.info?.(`[shaoli] 附件落盘 ${files.length} 个 → ${dir}`)
  return { files, skipped }
}

/** 生成贴在 prompt 顶部的附件说明块（明示绝对路径 + 读取指引，不赌 @ 自动展开）。 */
export function attachmentPromptBlock(staged) {
  if (!staged.files.length && !staged.skipped.length) return ''
  const lines = []
  if (staged.files.length) {
    lines.push('📎 以下附件已存到本机工作区，请用 read / read_image 工具读取：')
    for (const f of staged.files) lines.push(`  - ${f.path}（${f.kind === 'image' ? '图片' : '文件'}，${f.bytes} 字节）`)
  }
  if (staged.skipped.length) {
    lines.push('（已跳过：' + staged.skipped.map((s) => `${s.filename}·${s.reason}`).join('；') + '）')
  }
  return lines.join('\n')
}
