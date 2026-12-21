import { createHash } from 'node:crypto'

import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'

/**
 * Claim readable mounted-server names in mount order. Comparison uses the Pi-sanitized form
 * (non `[A-Za-z0-9_]` becomes `_`), so an external `cherry_tools` cannot normalize onto the
 * reserved built-in `cherry-tools` and force its tools into hash-suffixed names that approval
 * policies no longer match. Built-in names are reserved; a colliding mount gets a short
 * id-hash suffix, and re-claiming the same server id returns its first claim.
 */
export function createMountedServerNameClaimer(): (name: string, serverId: string) => string {
  const normalize = (value: string) => value.replace(/[^A-Za-z0-9_]/g, '_')
  const used = new Set(Object.values(CHERRY_MCP_SERVER).map(normalize))
  const claimed = new Map<string, string>()
  return (name, serverId) => {
    const existing = claimed.get(serverId)
    if (existing !== undefined) return existing
    let candidate = name
    if (used.has(normalize(candidate))) {
      const suffix = createHash('sha256').update(serverId).digest('hex').slice(0, 8)
      candidate = `${name}-${suffix}`
      for (let attempt = 2; used.has(normalize(candidate)); attempt++) candidate = `${name}-${suffix}-${attempt}`
    }
    used.add(normalize(candidate))
    claimed.set(serverId, candidate)
    return candidate
  }
}
