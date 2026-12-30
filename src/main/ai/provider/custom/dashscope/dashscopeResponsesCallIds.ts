import { createHash } from 'node:crypto'

const MAX_CALL_ID_LENGTH = 64

export function normalizeDashScopeResponsesCallIds(body: BodyInit | null | undefined): BodyInit | null | undefined {
  if (typeof body !== 'string') return body

  try {
    const json = JSON.parse(body) as Record<string, unknown>
    if (!Array.isArray(json.input) || json.previous_response_id || json.conversation) return body

    const items = json.input as Array<{ type?: string; call_id?: unknown } | null>
    const usedIds = new Set(
      items.flatMap((item) =>
        (item?.type === 'function_call' || item?.type === 'function_call_output') && typeof item.call_id === 'string'
          ? [item.call_id]
          : []
      )
    )
    const aliases = new Map<string, string>()
    for (const item of items) {
      if (item?.type !== 'function_call' || typeof item.call_id !== 'string') continue
      const id = item.call_id
      if ((id.length > 0 && id.length <= MAX_CALL_ID_LENGTH) || aliases.has(id)) continue

      let alias = createHash('sha256').update(id).digest('hex')
      let attempt = 0
      while (usedIds.has(alias)) {
        alias = createHash('sha256')
          .update(JSON.stringify([id, ++attempt]))
          .digest('hex')
      }
      usedIds.add(alias)
      aliases.set(id, alias)
    }
    if (aliases.size === 0) return body

    // Only rewrite IDs from locally replayed calls. An output can reference provider-owned history.
    return JSON.stringify({
      ...json,
      input: items.map((item) => {
        if (item?.type !== 'function_call' && item?.type !== 'function_call_output') return item
        const alias = typeof item.call_id === 'string' ? aliases.get(item.call_id) : undefined
        return alias ? { ...item, call_id: alias } : item
      })
    })
  } catch {
    return body
  }
}
