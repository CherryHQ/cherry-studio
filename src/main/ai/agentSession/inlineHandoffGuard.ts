import type { CherryMessagePart } from '@shared/data/types/message'

/**
 * Context-reset / compaction slash commands whose semantics explicitly clear or summarize native
 * context. Inline handoff is suppressed ONLY when the runtime recognizes one of these commands;
 * unrecognized slash-shaped chat messages (e.g. `/model` on Codex) and other recognized prompt
 * commands always preserve cross-agent handoff delivery.
 */
export const MAINTENANCE_SLASH_COMMANDS = new Set(['compact', 'clear'])

/** Single-component POSIX / macOS root directories that must not be mistaken for CLI slash commands. */
export const POSIX_ROOT_DIRS = new Set([
  'applications',
  'bin',
  'boot',
  'dev',
  'etc',
  'home',
  'lib',
  'lib64',
  'library',
  'media',
  'mnt',
  'opt',
  'proc',
  'root',
  'run',
  'sbin',
  'srv',
  'sys',
  'system',
  'tmp',
  'users',
  'usr',
  'var',
  'volumes',
  'workspace'
])

/** Leading `/command` with no second slash (distinguishes `/compact` from POSIX paths like `/usr/bin/node`). */
const LEADING_SLASH_COMMAND = /^\s*\/([^\s/]+)(?:\s|$)/u

/**
 * Any `/command` token at line start, whitespace, or JSON/quote boundaries, excluding multi-segment
 * POSIX paths (`/my.app/config.yaml`, `/v1.0/users`, `/usr/bin/node`) and dot-qualified tokens.
 */
const QUOTED_SLASH_COMMAND = /(?<=^|[\s"'`([{])\/([^\s/"'`)\]},.;:!?]+)(?=[,.;:!?]*(?:[\s"'`)\]}]|$))/gu

export type InlineSlashCommandKind = 'none' | 'maintenance' | 'prompt'

export interface InlineHandoffGuardResult {
  readonly context?: CherryMessagePart[]
  readonly placement: 'prepend' | 'append' | 'suppressed'
  readonly suppressed: boolean
  readonly command?: string
}

export interface InlineHandoffGuardOptions {
  /** Lowercase slash-command names (and aliases) supported by the active runtime session. */
  readonly supportedCommands?: ReadonlySet<string>
  /**
   * Whether recognized `/compact` may suppress inline context (default `true`). Set `false` for
   * one-shot `full` handoffs on brand-new `pending` contexts so `/compact <instructions>` stays at
   * byte 0 while still delivering full history and keeping `handoffStatus: 'delivered'` truthful.
   */
  readonly allowCompactSuppress?: boolean
}

function resolveLeadingSlashCommandToken(
  parts: readonly CherryMessagePart[] | undefined,
  options?: InlineHandoffGuardOptions
): string | undefined {
  for (const part of parts ?? []) {
    if (part.type !== 'text' || typeof part.text !== 'string') continue
    if (part.text.trim().length === 0) continue
    const match = LEADING_SLASH_COMMAND.exec(part.text)
    if (!match) return undefined
    const token = match[1].toLowerCase()
    if (POSIX_ROOT_DIRS.has(token)) return undefined
    if (options?.supportedCommands !== undefined && !options.supportedCommands.has(token)) {
      return undefined
    }
    return token
  }
  return undefined
}

/** Classify the leading user text of an outbound turn for inline CLI handoff placement. */
export function classifyInlineSlashCommand(
  parts: readonly CherryMessagePart[] | undefined,
  options?: InlineHandoffGuardOptions
): InlineSlashCommandKind {
  const token = resolveLeadingSlashCommandToken(parts, options)
  if (!token) return 'none'
  if (token === 'compact' && options?.allowCompactSuppress === false) return 'prompt'
  return MAINTENANCE_SLASH_COMMANDS.has(token) ? 'maintenance' : 'prompt'
}

/**
 * Insert Unicode Word Joiner (U+2060) after `/` on historical slash-command tokens so quoted
 * `/compact` or `/review` text cannot misfire in CLIs that scan prompts for slash commands,
 * while leaving POSIX file paths (`/Users/...`, `/my.app/config.yaml`, `/tmp`, `/etc`, `/home`)
 * and URLs untouched.
 */
export function defangInlineSlashCommands(text: string): string {
  return text.replace(QUOTED_SLASH_COMMAND, (match, token: string) =>
    POSIX_ROOT_DIRS.has(token.toLowerCase()) ? match : `/\u2060${token}`
  )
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
 * - Recognized context-reset/compaction commands (`/clear`, and `/compact` when `allowCompactSuppress !== false`)
 *   suppress inline context.
 * - Other recognized slash commands (`/review`, message-routed ACP commands, or `/compact` on a
 *   brand-new `pending` full handoff) keep the command at byte 0 and append defanged context.
 * - Unrecognized slash-shaped text (when `supportedCommands` is supplied) and ordinary turns
 *   prepend defanged context ahead of the user message so handoff is never silently dropped.
 */
export function applyInlineHandoffGuard(
  outboundParts: readonly CherryMessagePart[] | undefined,
  context: readonly CherryMessagePart[] | undefined,
  options?: InlineHandoffGuardOptions
): InlineHandoffGuardResult {
  if (!context?.length) {
    return { context: undefined, placement: 'prepend', suppressed: false }
  }
  const token = resolveLeadingSlashCommandToken(outboundParts, options)
  const kind: InlineSlashCommandKind = !token
    ? 'none'
    : token === 'compact' && options?.allowCompactSuppress === false
      ? 'prompt'
      : MAINTENANCE_SLASH_COMMANDS.has(token)
        ? 'maintenance'
        : 'prompt'
  if (kind === 'maintenance') {
    return { context: undefined, placement: 'suppressed', suppressed: true, command: token }
  }
  const sanitized = sanitizeInlineHandoffParts(context)
  return {
    context: sanitized,
    placement: kind === 'prompt' ? 'append' : 'prepend',
    suppressed: false
  }
}
