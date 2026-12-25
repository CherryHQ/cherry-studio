import type { SessionUpdate } from '@agentclientprotocol/sdk'

export function updateAcpCompactionSummary(
  previous: string | undefined,
  update: Extract<SessionUpdate, { sessionUpdate: 'compaction_update' | 'compaction_summary_chunk' }>
): string | undefined {
  if (update.sessionUpdate === 'compaction_summary_chunk')
    return update.content.type === 'text' ? (previous ?? '') + update.content.text : previous
  if (update.summary === undefined) return previous
  return update.summary?.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n') || undefined
}
