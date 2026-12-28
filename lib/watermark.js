/**
 * IMAP 增量水位（纯状态机，可离线单测）。
 *
 * 铁律：水位只在"该邮件处理完毕"后推进；崩溃重启宁可漏也不重放旧指令。
 * UIDVALIDITY 变更 = 服务器重建了 UID 空间 → 整体重建基线。
 * QQ 返回数字 UID；非数字 UID（Gmail 是字符串）本期拒绝并告警。
 */
export const RECENT_CAP = 200

/**
 * 规划一次轮询动作。
 * @param {object} state - state.json 的 imap 节（就地不改，返回动作）。
 * @param {object} snap - { uidValidity, uidNext, uids: number[] }（uidNext 及以后未含）。
 * @param {object} limits - { maxUidScan }
 * @returns {{action:'baseline', lastUid:number} | {action:'process', uids:number[], backlog:number} | {action:'rebuild-baseline', lastUid:number, skipped:number} | {action:'skip', uids:number[]}}
 */
export function planPoll(state, snap, limits) {
  const imap = state.imap ?? {}
  const maxUid = Math.max(snap.uidNext - 1, ...(snap.uids.length ? snap.uids : [snap.uidNext - 1]))
  if (imap.uidValidity === null || imap.uidValidity === undefined || imap.uidValidity !== snap.uidValidity) {
    return { action: 'baseline', lastUid: maxUid }
  }
  if (imap.lastUid === null || imap.lastUid === undefined) {
    return { action: 'baseline', lastUid: maxUid }
  }
  const fresh = snap.uids.filter((uid) => Number.isFinite(uid) && uid > Number(imap.lastUid))
    .sort((a, b) => a - b)
  if (fresh.length === 0) return { action: 'skip', uids: [] }
  if (fresh.length > limits.maxUidScan) {
    // 积压超窗：跳过全部旧信、重建基线，只处理最新窗口，避免指令轰炸。
    return { action: 'rebuild-baseline', lastUid: maxUid, skipped: fresh.length, uids: fresh.slice(-limits.maxUidScan) }
  }
  return { action: 'process', uids: fresh, backlog: 0 }
}

/** 处理完一封邮件后的水位推进 + 去重登记（就地改 state）。 */
export function markProcessed(state, { uid, messageId, now }) {
  const imap = state.imap
  if (Number.isFinite(uid) && uid > Number(imap.lastUid ?? -1)) imap.lastUid = uid
  if (messageId) {
    imap.recentMessageIds ??= []
    if (!imap.recentMessageIds.includes(messageId)) {
      imap.recentMessageIds.push(messageId)
      if (imap.recentMessageIds.length > RECENT_CAP) imap.recentMessageIds.splice(0, imap.recentMessageIds.length - RECENT_CAP)
    }
  }
  imap.updatedAt = new Date(now).toISOString()
  return state
}

/** 该 messageId 是否刚处理过（重连补报去重）。 */
export function isProcessed(state, messageId) {
  return Boolean(messageId) && (state.imap.recentMessageIds ?? []).includes(messageId)
}

/** 基线动作的统一落账（就地改 state.imap）。 */
export function applyBaseline(state, { lastUid, uidValidity, now, skipped = null }) {
  state.imap = {
    ...state.imap,
    uidValidity,
    lastUid,
    baselineAt: new Date(now).toISOString(),
    recentMessageIds: state.imap.recentMessageIds ?? [],
    backlogSkipped: skipped,
  }
  return state
}
