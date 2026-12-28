import { createHash } from 'node:crypto'

import { CHERRY_MCP_SERVER, LEGACY_CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'

/**
 * Claim readable mounted-server names in mount order. Comparison uses the Pi-sanitized form
 * (non `[A-Za-z0-9_]` becomes `_`), so an external `web_search` cannot normalize onto the
 * reserved built-in `web-search` and force its tools into hash-suffixed names that approval
 * policies no longer match. Built-in names are reserved, as are the Claude Agent SDK's
 * reserved MCP server names (`__proto__` and friends, rejected as SDK registration keys);
 * a colliding mount gets a short id-hash suffix, and re-claiming the same server id
 * returns its first claim.
 *
 * A name whose sanitized form would be unreadable or ambiguous in the runtime form
 * `mcp__<server>__<tool>` — containing `__`, starting/ending with `_`, carrying no ASCII
 * alphanumerics at all (e.g. a purely Chinese name), or longer than 32 chars — is claimed
 * as a slug instead: runs of non-alphanumerics collapse to one `-`, overlong slugs keep
 * head and tail around an id hash, and a name with no slug at all falls back to
 * `server-<hash>`. So `docs__report` claims `docs-report` (no collapse onto
 * `docs`/`report__list`), `Tavily (MCP)` claims `Tavily-MCP`, and
 * `@modelcontextprotocol/server-filesystem` claims a capped readable slug.
 */
const SDK_RESERVED_SERVER_NAMES = [
  '__proto__',
  '__defineGetter__',
  '__defineSetter__',
  '__lookupGetter__',
  '__lookupSetter__'
]

const MAX_CLAIMED_NAME_LENGTH = 32

export function createMountedServerNameClaimer(): (name: string, serverId: string) => string {
  const normalize = (value: string) => value.replace(/[^A-Za-z0-9_]/g, '_')
  const used = new Set<string>()
  for (const reserved of [
    ...Object.values(CHERRY_MCP_SERVER),
    ...Object.values(LEGACY_CHERRY_MCP_SERVER),
    ...SDK_RESERVED_SERVER_NAMES
  ]) {
    used.add(reserved)
    used.add(normalize(reserved))
  }
  const claimed = new Map<string, string>()
  return (name, serverId) => {
    const existing = claimed.get(serverId)
    if (existing !== undefined) return existing
    const suffix = createHash('sha256').update(serverId).digest('hex').slice(0, 8)
    const normalized = normalize(name)
    const unreadable =
      normalized.includes('__') ||
      normalized.startsWith('_') ||
      normalized.endsWith('_') ||
      !/[A-Za-z0-9]/.test(name) ||
      name.length > MAX_CLAIMED_NAME_LENGTH
    let candidate = name
    if (unreadable && !SDK_RESERVED_SERVER_NAMES.includes(name)) {
      const slug = name.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
      candidate =
        slug.length === 0
          ? `server-${suffix}`
          : slug.length > MAX_CLAIMED_NAME_LENGTH
            ? `${slug.slice(0, 12).replace(/-+$/, '')}-${slug.slice(-10).replace(/^-+/, '')}-${suffix}`
            : slug
    }
    // A slug and its normalized form are both claimed: `docs-report` (from `docs__report`)
    // must also block `docs--report` and `docs_report`, whose runtime forms collapse onto it.
    if (used.has(candidate) || used.has(normalize(candidate))) {
      const base = candidate.slice(0, MAX_CLAIMED_NAME_LENGTH - suffix.length - 1).replace(/-+$/, '')
      candidate = `${base}-${suffix}`
      for (let attempt = 2; used.has(candidate) || used.has(normalize(candidate)); attempt++)
        candidate = `${base}-${suffix}-${attempt}`
    }
    used.add(candidate)
    used.add(normalize(candidate))
    claimed.set(serverId, candidate)
    return candidate
  }
}
