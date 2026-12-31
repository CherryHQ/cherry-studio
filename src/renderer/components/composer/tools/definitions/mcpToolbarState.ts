import { TopicType } from '@renderer/types/topic'

/**
 * Whether the composer MCP toolbar shortcut should show activation feedback.
 * Active when the session's agent has at least one MCP binding.
 */
export function isMcpToolbarActive(options: { scope: TopicType.Session; agent?: { mcps?: string[] } | null }): boolean {
  return options.scope === TopicType.Session && (options.agent?.mcps?.length ?? 0) > 0
}
