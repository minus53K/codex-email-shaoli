/** 从 SessionSummary 的投影提示里取标题（session-title 插件写入的 projection 值）。 */
function titleOf(summary) {
  const values = summary?.projections?.values
  if (!values) return ''
  return typeof values.title === 'string' ? values.title : ''
}

/** 工作区列表（同步、无 IO，见 WorkspaceRegistry.list 的注释）。 */
export function listWorkspaces(ctx) {
  return ctx.workspaceRegistry.list().map((workspace) => ({
    id: String(workspace.id),
    title: workspace.title ?? '',
    path: workspace.path ?? '',
    sessionCount: Array.from(workspace.sessionIds ?? []).length,
  }))
}

/** 从 modelSelection 投影取"人话模型名"：lastUsed 优先（真用过），pending 次之（选了没用），都空回退 default。 */
export function modelOf(item, fallback = '') {
  const sel = item?.projections?.values?.modelSelection ?? {}
  const pick = sel.lastUsed || sel.pending
  return pick ? `${pick.provider}/${pick.model}` : fallback
}

/** 模型目录（sessionController.modelCatalog 容错封装）：失败回 null，调用方自行降级文案。 */
export async function modelCatalog(ctx, timeoutMs = 10_000) {
  try { return await ctx.sessionController.modelCatalog() } catch { return null }
}

/** 会话列表（冷会话只读缓存头，不激活 Agent）。 */
export async function listSessions(ctx, signal) {
  const { items = [] } = await ctx.sessionController.list({}, signal)
  return items.map((item) => ({
    sessionId: String(item.sessionId),
    title: titleOf(item),
    model: modelOf(item),
    running: Boolean(item.running),
    blank: Boolean(item.blank),
    agentAvailable: Boolean(item.agentAvailable),
    cwd: item.cwd ?? '',
    updatedAt: item.updatedAt ?? null,
    origin: item.origin ?? '',
  }))
}

/** 权限档位适配层（dsh-permission-presets + dsh-session 源码核实过的公开面）：
 *  - 一个 preset = 三条持久 session 事件（permission/preset + sandbox/mode + approval/policy），
 *    官方写入口 permissionPresets.set(session, name)，重复选择不动作；
 *  - 服务缺席（profile 没挂 permission）时 available=false，上层全部优雅降级。 */
export function permissionApi(ctx) {
  const svc = ctx.permissionPresets
  const store = ctx.sessions
  const available = !!svc && !!store && typeof svc.set === 'function' && typeof store.get === 'function'
  if (!available) return { available: false, names: () => [], options: () => [], resolve: () => { throw new Error('权限服务不可用') }, byId: () => null, current: () => null, set: () => { throw new Error('权限服务不可用') } }
  return {
    available: true,
    names: () => [...svc.names],
    options: () => svc.names.map((n) => { const o = svc.optionOf(n); return { value: o.value, name: o.name ?? o.value, description: o.description ?? '' } }),
    resolve: (name) => svc.resolve(name),
    byId: (sessionId) => store.get(String(sessionId)) ?? null,
    current: (sessionId) => { const s = store.get(String(sessionId)); return s ? svc.current(s) : null },
    set: (sessionId, name) => {
      const s = store.get(String(sessionId))
      if (!s) throw new Error(`会话不在驻留列表（可能已归档）：${String(sessionId).slice(0, 20)}`)
      svc.set(s, name)
      const spec = svc.resolve(name)
      return { sandbox: spec.sandbox, approval: spec.approval }
    },
  }
}
