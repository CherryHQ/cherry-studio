import type { CherryMessagePart } from '@shared/data/types/message'

/**
 * Context-reset / compaction slash commands whose semantics explicitly clear or summarize native
 * context. Inline handoff is suppressed ONLY when the runtime recognizes one of these commands;
 * unrecognized slash-shaped chat messages (e.g. `/model` on Codex) and other recognized prompt
 * commands always preserve cross-agent handoff delivery.
 */
export const MAINTENANCE_SLASH_COMMANDS = new Set(['compact', 'clear'])

/**
 * Conservative baseline of known CLI slash commands defanged in historical inline handoff text
 * even before a runtime publishes its live command catalog (`supportedCommands`).
 * Directory-like tokens (e.g. `config`, `data`, `scratch`, `build`, `private`, `app`, `work`,
 * `src`, `cache`, `logs`, `run`, `tasks`, `search`, `models`) are intentionally excluded.
 */
export const DEFAULT_INLINE_SLASH_COMMANDS = new Set([
  'clear',
  'compact',
  'context',
  'diff',
  'fork',
  'goal',
  'help',
  'init',
  'mcp',
  'model',
  'new',
  'plan',
  'rename',
  'resume',
  'review',
  'rewind',
  'skills',
  'status',
  'undo',
  'usage'
])

/** Single-component POSIX / macOS root directories that must not be mistaken for CLI slash commands. */
export const POSIX_ROOT_DIRS = new Set([
  'applications',
  'bin',
  'boot',
  'cores',
  'dev',
  'etc',
  'home',
  'lib',
  'lib64',
  'library',
  'media',
  'mnt',
  'opt',
  'private',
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

/** Leading `/command [args]` with no second slash in the command name (distinguishes `/compact` from POSIX paths). */
const LEADING_SLASH_COMMAND = /^\s*\/([^\s/]+)(?:\s+([\s\S]*)|\s*)$/u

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
   * one-shot `full` handoffs on brand-new `pending` contexts so `/compact` falls back to `prepend`,
   * preventing runtimes whose native `/compact` discards arguments (such as Codex) from swallowing
   * the full handoff and attachments while marking `handoffStatus: 'delivered'`.
   */
  readonly allowCompactSuppress?: boolean
}

function resolveLeadingSlashCommand(
  parts: readonly CherryMessagePart[] | undefined,
  options?: InlineHandoffGuardOptions
): { readonly token: string; readonly args: string; readonly hasAttachments: boolean } | undefined {
  const hasAttachments = (parts ?? []).some((part) => part.type === 'file')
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
    return { token, args: (match[2] ?? '').trim(), hasAttachments }
  }
  return undefined
}

function classifyParsedCommand(
  parsed: { readonly token: string; readonly args: string; readonly hasAttachments: boolean } | undefined,
  options?: InlineHandoffGuardOptions
): InlineSlashCommandKind {
  if (!parsed) return 'none'
  if (parsed.token === 'clear') {
    // Only bare argument-free, attachment-free `/clear` is a pure reset command; `/clear` with args
    // or attachments falls through to ordinary model input on Codex and must keep handoff prepended.
    return !parsed.args && !parsed.hasAttachments ? 'maintenance' : 'none'
  }
  if (parsed.token === 'compact') {
    // On one-shot `full` handoffs (empty native context) or attachment-bearing turns, prepend history
    // so drivers whose native `/compact` discards arguments (e.g. Codex) never swallow history or files.
    if (options?.allowCompactSuppress === false || parsed.hasAttachments) return 'none'
    return 'maintenance'
  }
  return 'prompt'
}

/** Classify the leading user text of an outbound turn for inline CLI handoff placement. */
export function classifyInlineSlashCommand(
  parts: readonly CherryMessagePart[] | undefined,
  options?: InlineHandoffGuardOptions
): InlineSlashCommandKind {
  return classifyParsedCommand(resolveLeadingSlashCommand(parts, options), options)
}

/**
 * Insert Unicode Word Joiner (U+2060) after `/` on known built-in (`DEFAULT_INLINE_SLASH_COMMANDS`)
 * or runtime-declared (`supportedCommands`, lowercase) slash-command tokens in historical handoff
 * text so quoted `/compact` or `/review` tokens cannot misfire in CLIs that scan prompts for slash
 * commands, while preserving standard POSIX/macOS root directories (`POSIX_ROOT_DIRS`), arbitrary
 * single-segment absolute paths (`/private`, `/data`, `/scratch`, `/build`), multi-segment/dotted
 * paths, Windows paths, and URLs untouched.
 */
export function defangInlineSlashCommands(text: string, supportedCommands?: ReadonlySet<string>): string {
  return text.replace(QUOTED_SLASH_COMMAND, (match, token: string) => {
    const normalized = token.toLowerCase()
    if (POSIX_ROOT_DIRS.has(normalized)) return match
    const isCommand = DEFAULT_INLINE_SLASH_COMMANDS.has(normalized) || (supportedCommands?.has(normalized) ?? false)
    return isCommand ? `/\u2060${token}` : match
  })
}

/** Defang slash-command tokens inside historical inline handoff text parts without touching file parts. */
export function sanitizeInlineHandoffParts(
  parts: readonly CherryMessagePart[],
  supportedCommands?: ReadonlySet<string>
): CherryMessagePart[] {
  return parts.map((part) => {
    if (part.type !== 'text' || typeof part.text !== 'string') return part
    const sanitized = defangInlineSlashCommands(part.text, supportedCommands)
    return sanitized === part.text ? part : { ...part, text: sanitized }
  })
}

/**
 * Guard inline handoff delivery (`claude-code` / `local`) against CLI slash-command interference:
 * - Bare argument-free, attachment-free `/clear`, and attachment-free delta `/compact`
 *   (`allowCompactSuppress !== false`), suppress inline context.
 * - Full-handoff `/compact`, attachment-bearing `/compact` or `/clear`, `/clear` with arguments,
 *   unrecognized slash-shaped text, and ordinary turns prepend defanged context so drivers whose
 *   native handlers discard arguments (e.g. Codex `/compact`) never drop history or attachments.
 * - Other recognized slash commands (`/review`, message-routed ACP commands) keep the command at
 *   byte 0 and append defanged context.
 */
export function applyInlineHandoffGuard(
  outboundParts: readonly CherryMessagePart[] | undefined,
  context: readonly CherryMessagePart[] | undefined,
  options?: InlineHandoffGuardOptions
): InlineHandoffGuardResult {
  if (!context?.length) {
    return { context: undefined, placement: 'prepend', suppressed: false }
  }
  const parsed = resolveLeadingSlashCommand(outboundParts, options)
  const kind = classifyParsedCommand(parsed, options)
  if (kind === 'maintenance') {
    return { context: undefined, placement: 'suppressed', suppressed: true, command: parsed!.token }
  }
  const sanitized = sanitizeInlineHandoffParts(context, options?.supportedCommands)
  return {
    context: sanitized,
    placement: kind === 'prompt' ? 'append' : 'prepend',
    suppressed: false
  }
}
