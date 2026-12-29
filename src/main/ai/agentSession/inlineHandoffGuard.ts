import type { CherryMessagePart } from '@shared/data/types/message'

export const MAINTENANCE_SLASH_COMMANDS = new Set([
  'compact',
  'clear',
  'context',
  'cost',
  'status',
  'help',
  'doctor',
  'model'
])

/** Leading `/command` with no second slash (distinguishes `/compact` from POSIX paths like `/usr/bin/node`). */
const LEADING_SLASH_COMMAND = /^\s*\/([^\s/]+)(?:\s|$)/u

/** Any `/command` token at line start, whitespace, or JSON/quote boundaries, excluding paths with a second slash. */
const QUOTED_SLASH_COMMAND = /(?<=^|[\s"'`([{])\/(?=[^\s/"'`)\]}]+(?:[\s"'`)\]}]|$))/gu

export type InlineSlashCommandKind = 'none' | 'maintenance' | 'prompt'

export interface InlineHandoffGuardResult {
  readonly context?: CherryMessagePart[]
  readonly placement: 'prepend' | 'append' | 'suppressed'
  readonly suppressed: boolean
}

/** Classify the leading user text of an outbound turn for inline CLI handoff placement. */
export function classifyInlineSlashCommand(parts: readonly CherryMessagePart[] | undefined): InlineSlashCommandKind {
  for (const part of parts ?? []) {
    if (part.type !== 'text' || typeof part.text !== 'string') continue
    if (part.text.trim().length === 0) continue
    const match = LEADING_SLASH_COMMAND.exec(part.text)
    if (!match) return 'none'
    return MAINTENANCE_SLASH_COMMANDS.has(match[1].toLowerCase()) ? 'maintenance' : 'prompt'
  }
  return 'none'
}

/**
 * Insert Unicode Word Joiner (U+2060) after `/` on historical slash-command tokens so quoted
 * `/compact` or `/review` text cannot misfire in CLIs that scan prompts for slash commands,
 * while leaving POSIX file paths (`/Users/...`) and URLs untouched.
 */
export function defangInlineSlashCommands(text: string): string {
  return text.replace(QUOTED_SLASH_COMMAND, '/\u2060')
}

/** Defang slash-command tokens inside historical inline handoff text parts without touching file parts. */
export function sanitizeInlineHandoffParts(parts: readonly CherryMessagePart[]): CherryMessagePart[] {
  return parts.map((part) => {
    if (part.type !== 'text' || typeof part.text !== 'string') return part
    const sanitized = defangInlineSlashCommands(part.text)
    return sanitized === part.text ? part : { ...part, text: sanitized }
  })
}

/**
 * Guard inline handoff delivery (`claude-code` / `local`) against CLI slash-command interference:
 * - Maintenance commands (`/compact`, `/clear`, etc.) suppress inline context completely.
 * - Prompt slash commands (`/review`, etc.) keep the command at byte 0 and append defanged context.
 * - Ordinary turns prepend defanged context ahead of the user message.
 */
export function applyInlineHandoffGuard(
  outboundParts: readonly CherryMessagePart[] | undefined,
  context: readonly CherryMessagePart[] | undefined
): InlineHandoffGuardResult {
  if (!context?.length) {
    return { context: undefined, placement: 'prepend', suppressed: false }
  }
  const kind = classifyInlineSlashCommand(outboundParts)
  if (kind === 'maintenance') {
    return { context: undefined, placement: 'suppressed', suppressed: true }
  }
  const sanitized = sanitizeInlineHandoffParts(context)
  return {
    context: sanitized,
    placement: kind === 'prompt' ? 'append' : 'prepend',
    suppressed: false
  }
}
