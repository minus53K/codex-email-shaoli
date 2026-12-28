// Read completed turns without loading the thread or claiming its writer.
export async function notifyDesktopTurns(controller, deps) {
  const config = deps.loadConfig()
  const state = deps.getState()
  const cursor = state.desktopNotifications ??= { since: Math.floor(Date.now() / 1000), seen: {} }
  if (!config.enabled || !config.awayMode || !config.notify.enabled || !config.notify.events.turnEnd) {
    cursor.since = Math.floor(Date.now() / 1000)
    cursor.seen = {}
    deps.saveState(state)
    return
  }
  await controller.refresh()
  const allowed = config.exec.allowWorkspaces
  for (const workspace of controller.workspaces()) {
    if (allowed.length && !allowed.some(id => [workspace.id, workspace.id.slice(0, 8), workspace.title].includes(id))) continue
    for (const id of workspace.sessionIds) {
      const session = controller.db.sessions[id]
      const since = Math.max(cursor.since, cursor.seen[id]?.at || 0)
      try {
        const turns = []
        let pageCursor
        do {
          await controller.rpc.connect()
          const page = await controller.rpc.call('thread/turns/list', {
            threadId: session.threadId, sortDirection: 'desc', limit: 20,
            itemsView: 'full', cursor: pageCursor,
          }, 10000)
          turns.push(...page.data.filter(turn => turn.completedAt >= since))
          pageCursor = page.data.some(turn => turn.completedAt && turn.completedAt < since) ? null : page.nextCursor
        } while (pageCursor)
        for (const turn of turns.reverse()) {
          const checkpoint = cursor.seen[id]
          if (checkpoint?.at === turn.completedAt && checkpoint.ids.includes(turn.id)) continue
          if (!(turn.items || []).some(item => Object.hasOwn(controller.db.requests, item.clientId || ''))) {
            const sent = await deps.notifier.notifyDesktopTurn(config, {
              id, title: session.title, header: { cwd: workspace.path },
            }, turn)
            if (!sent) break
          }
          cursor.seen[id] = {
            at: turn.completedAt, ids: [...(checkpoint?.at === turn.completedAt ? checkpoint.ids : []), turn.id],
          }
          deps.saveState(state)
        }
      } catch (error) {
        deps.logger.warn('读取桌面回合记录失败：' + error.message)
      }
    }
  }
  deps.saveState(state)
}
