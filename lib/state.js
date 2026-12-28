/**
 * 运行状态：~/.dsh/codex-email-shaoli/state.json
 *
 * 存"程序产生的事实"而非用户配置：IMAP UID 水位、门禁计数、线程关联表。
 * 重启后必须存活；损坏时宁可重建（宁可漏处理也不重复执行旧邮件是收信方的铁律）。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { configDir } from './config.js'

export const STATE_VERSION = 1

export function stateDir() {
  return configDir()
}

export function statePath() {
  return join(stateDir(), 'state.json')
}

export const EMPTY_STATE = {
  schemaVersion: STATE_VERSION,
  /** IMAP 水位：按 UID 增量拉取的断点；UIDVALIDITY 变更时整体重建。 */
  imap: { uidValidity: null, lastUid: null, baselineAt: null },
  /** 口令门禁计数（连续失败锁定）。 */
  gate: { keyFails: 0, lastFailAt: null, lockedUntil: null },
  /** 邮件线程 ↔ 会话 关联表：messageId → { sessionId, page, cursor, updatedAt }。 */
  threads: {},
  /** 一次性正文读取令牌：token → { sessionId, operator, expiresAt }。 */
  grants: {},
  /** 在途任务表：taskId → { sessionId, messageId, startedAt, status }。 */
  tasks: {},
  /** 出站节流。 */
  outbox: { lastSentAt: null, minuteCount: 0, minuteSince: null },
  /** 最近一次启动自检报告（JSON 字符串，供诊断与 help 引用）。 */
  lastProbe: null,
}

/** 读取状态；缺失或损坏时回落空态并告警，绝不因状态文件损坏而拒绝启动。 */
export function loadState(logger = console) {
  try {
    const parsed = JSON.parse(readFileSync(statePath(), 'utf8'))
    if (parsed?.schemaVersion !== STATE_VERSION) {
      logger.warn('[shaoli] state.json schemaVersion 不匹配，按空态重建')
      return structuredClone(EMPTY_STATE)
    }
    return parsed
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      logger.warn(`[shaoli] state.json 读取失败（${error.message}），按空态重建`)
    }
    return structuredClone(EMPTY_STATE)
  }
}

/** 原子写（临时文件 + rename）。 */
export function saveState(state) {
  mkdirSync(stateDir(), { recursive: true })
  const path = statePath()
  const tmp = `${path}.tmp`
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
  renameSync(tmp, path)
  return path
}
