// 少鵹自己发起的回合使用统一默认值。桌面队列由持有会话的客户端决定。
const labels = {
  none: '无', minimal: '极低', low: '低', medium: '中', high: '高',
  xhigh: '超高', max: '最高', ultra: '极高', persistent: '持续',
}

export function parseEffort(value) {
  const key = String(value).toLowerCase()
  return Object.hasOwn(labels, key) ? key : Object.keys(labels).find(k => labels[k] === key)
}

export function effortText(value) {
  return labels[value] ? labels[value] + '（' + value + '）' : value || '模型默认'
}

export function defaultEffort(model) {
  if (model.efforts?.includes('medium')) return 'medium'
  return model.defaultEffort || model.efforts?.[0]
}

export function modelHints(cat) {
  if (!cat) return '暂时无法读取模型清单，请稍后发 models 重试。'
  const groups = new Map()
  for (const g of cat.providers) for (const m of g.models) {
    const options = (m.efforts || []).map(e => e === defaultEffort(m) ? e + '★' : e)
    const key = options.join(' / ') || '模型默认'
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(m.id)
  }
  const rows = [...groups].map(([key, ids]) => ids.join('、') + '\n  ' + key)
  return [
    '思考强度 · ★ 为少鵹默认，支持中档的模型均用中（medium）。',
    ...rows,
    '强度可写中文或英文。只写模型名会恢复默认档位。',
    Object.entries(labels).filter(([key]) => cat.providers.some(g => g.models.some(m => m.efforts?.includes(key))))
      .map(([key, label]) => key + ' ' + label).join(' · '),
  ].join('\n')
}

export function followupHint(sid) {
  return '↩ 保留主题里的 [sha-ref:…]，在引用上方写两行：\n#k:你的任务口令\n请继续上一步\n'
    + '另起邮件时，第二行写 send ' + sid + ' 你的要求。'
}
