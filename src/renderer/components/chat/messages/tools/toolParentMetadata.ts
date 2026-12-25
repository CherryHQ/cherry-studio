import type { CherryMessagePart } from '@shared/data/types/message'
import { isPlainRecord } from '@shared/utils/type'

function getMetadataRecord(part: CherryMessagePart, field: string): Record<string, unknown> | undefined {
  const value = (part as unknown as Record<string, unknown>)[field]
  return isPlainRecord(value) ? value : undefined
}

/** Metadata namespaces that may carry parent linkage: claude's own, then the runtime-neutral one. */
const PARENT_METADATA_NAMESPACES = ['claude-code', 'cherry'] as const

function getParentMetadata(part: CherryMessagePart): Record<string, unknown> | undefined {
  for (const field of ['providerMetadata', 'callProviderMetadata', 'resultProviderMetadata']) {
    const metadata = getMetadataRecord(part, field)
    if (!metadata) continue
    for (const namespace of PARENT_METADATA_NAMESPACES) {
      const entry = metadata[namespace]
      if (isPlainRecord(entry) && (entry.parentToolCallId !== undefined || entry.parentToolUseId !== undefined)) {
        return entry
      }
    }
  }
  return undefined
}

export function getPartParentToolCallId(part: CherryMessagePart): string | undefined {
  const direct = (part as unknown as { parentToolUseId?: unknown }).parentToolUseId
  if (typeof direct === 'string' && direct) return direct

  const parent = getParentMetadata(part)
  const parentToolCallId = parent?.parentToolCallId ?? parent?.parentToolUseId
  return typeof parentToolCallId === 'string' && parentToolCallId ? parentToolCallId : undefined
}

export function hasPartParentToolCallId(part: CherryMessagePart): boolean {
  return !!getPartParentToolCallId(part)
}

function stripParentFields(metadata: Record<string, unknown>, stripSubagentMessage: boolean): Record<string, unknown> {
  let next: Record<string, unknown> | undefined
  for (const namespace of PARENT_METADATA_NAMESPACES) {
    const entry = metadata[namespace]
    if (!isPlainRecord(entry)) continue
    const nextEntry = { ...entry }
    delete nextEntry.parentToolCallId
    delete nextEntry.parentToolUseId
    if (stripSubagentMessage) delete nextEntry.subagentMessage
    next ??= { ...metadata }
    if (Object.keys(nextEntry).length === 0) {
      delete next[namespace]
    } else {
      next[namespace] = nextEntry
    }
  }
  return next ?? metadata
}

export function stripPartParentToolMetadata(
  part: CherryMessagePart,
  options?: { stripSubagentMessage?: boolean }
): CherryMessagePart {
  const source = part as unknown as Record<string, unknown>
  let next: Record<string, unknown> | undefined

  if ('parentToolUseId' in source) {
    next ??= { ...source }
    delete next.parentToolUseId
  }

  for (const field of ['providerMetadata', 'callProviderMetadata', 'resultProviderMetadata']) {
    const metadata = getMetadataRecord(part, field)
    if (!metadata || !PARENT_METADATA_NAMESPACES.some((namespace) => isPlainRecord(metadata[namespace]))) continue
    next ??= { ...source }
    const cleaned = stripParentFields(metadata, Boolean(options?.stripSubagentMessage))
    if (Object.keys(cleaned).length === 0) {
      delete next[field]
    } else {
      next[field] = cleaned
    }
  }

  return (next ?? source) as unknown as CherryMessagePart
}
