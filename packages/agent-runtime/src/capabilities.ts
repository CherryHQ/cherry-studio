import * as z from 'zod'

import type { RuntimeError } from './contracts'

/**
 * Declarative native fork support level of a runtime or harness preset.
 *
 * - `'available'`: natively supported by the runtime protocol/SDK.
 * - `'if-advertised'`: discovered dynamically at handshake or turn time
 *   (e.g. ACP `sessionCapabilities.fork`, `cursor_update`, or harness extensions).
 * - `'unavailable'`: runtime protocol/SDK exposes no native fork API.
 */
export const RuntimeForkSupportSchema = z.enum(['available', 'if-advertised', 'unavailable'])
export type RuntimeForkSupport = z.infer<typeof RuntimeForkSupportSchema>

/**
 * Declarative split between session-head native cloning (`fork`) and
 * turn-bounded truncation (`forkTurn`, enabling arbitrary historical forks and
 * native in-place edit-and-resend).
 */
export const RuntimeForkCapabilitiesSchema = z.strictObject({
  fork: RuntimeForkSupportSchema,
  forkTurn: RuntimeForkSupportSchema
})
export type RuntimeForkCapabilities = z.infer<typeof RuntimeForkCapabilitiesSchema>

export type RuntimeSessionOptionKey =
  | 'cwd'
  | 'model'
  | 'mcpServers'
  | 'mcpServerCredentials'
  | 'systemPrompt'
  | 'additionalDirectories'
  | 'permissionMode'
  | 'effort'

/** Session options refused before native open/create, mapped to human-readable reasons. */
export type RefusedRuntimeOptions = Readonly<Partial<Record<RuntimeSessionOptionKey, string>>>

/** Measured MCP server restoration semantics on a live or shared process. */
export type McpResumeBehavior = 'replace' | 'merge' | 'reuse'

export interface ResumeOptionSemantics {
  /** When a supplied value different from the saved/live value takes effect. */
  readonly provided: 'immediate' | 'next-compaction' | 'fresh-process'
  /** Behavior when the option is omitted on resume. */
  readonly omitted: 'saved' | 'default' | 'fresh-process'
}

export type ResumedRuntimeOptions = Readonly<Partial<Record<RuntimeSessionOptionKey, ResumeOptionSemantics>>> & {
  /** Measured MCP restoration behavior on an already-live or shared process. */
  readonly mcpServersMode?: McpResumeBehavior
}

export type McpTransport = 'stdio' | 'http'

/** Measured response of a running session to `notifications/tools/list_changed`. */
export type McpToolsListChanged = 'full' | 'additions' | 'none'

/** Narrow, measured runtime capabilities. Omitted fields are unverified, never assumed supported. */
export interface RuntimeCapabilities {
  readonly refusedOptions?: RefusedRuntimeOptions
  readonly resumeSemantics?: ResumedRuntimeOptions
  readonly mcpTransports?: readonly McpTransport[]
  readonly mcpToolsListChanged?: McpToolsListChanged
}

type KeyValueList = readonly { readonly name: string; readonly value: string }[]
type KeyValueMap = Readonly<Record<string, string>>

export interface RuntimeMcpServerLike {
  readonly name: string
  readonly type?: string
  readonly url?: string
  readonly command?: string
  readonly args?: readonly string[]
  readonly headers?: KeyValueList | KeyValueMap
  readonly env?: KeyValueList | KeyValueMap
}

export interface McpServerSetDiff {
  readonly hadMcp: boolean
  readonly hasMcp: boolean
  readonly changed: boolean
  readonly removedOrRenamed: boolean
}

function normalizeEntries(entries: KeyValueList | KeyValueMap | undefined): readonly [string, string][] {
  if (!entries) return []
  const pairs: [string, string][] = Array.isArray(entries)
    ? entries.map((entry) => [entry.name, entry.value])
    : Object.entries(entries)
  return pairs.sort(([aKey, aVal], [bKey, bVal]) => aKey.localeCompare(bKey) || aVal.localeCompare(bVal))
}

function fingerprintMcpServer(server: RuntimeMcpServerLike): string {
  return JSON.stringify({
    name: server.name,
    type: server.type ?? (server.url !== undefined ? 'http' : 'stdio'),
    url: server.url,
    command: server.command,
    args: server.args ?? [],
    headers: normalizeEntries(server.headers),
    env: normalizeEntries(server.env)
  })
}

export function hasMcpServerCredentials(server: RuntimeMcpServerLike): boolean {
  return normalizeEntries(server.headers).length > 0 || normalizeEntries(server.env).length > 0
}

function isOptionPresent(key: Exclude<RuntimeSessionOptionKey, 'mcpServerCredentials'>, value: unknown): boolean {
  if (value === undefined || value === null) return false
  if (key === 'mcpServers' || key === 'additionalDirectories') return Array.isArray(value) && value.length > 0
  if (typeof value === 'string') return value.trim().length > 0
  return true
}

/** Validate supplied options against declared `refusedOptions` before native dispatch. */
export function findRefusedRuntimeOption(
  capabilities: RuntimeCapabilities | undefined,
  operation: string,
  options: Partial<Record<Exclude<RuntimeSessionOptionKey, 'mcpServerCredentials'>, unknown>>
): RuntimeError | undefined {
  const refused = capabilities?.refusedOptions
  if (!refused) return undefined
  const keys: readonly Exclude<RuntimeSessionOptionKey, 'mcpServerCredentials'>[] = [
    'cwd',
    'model',
    'mcpServers',
    'systemPrompt',
    'additionalDirectories',
    'permissionMode',
    'effort'
  ]
  for (const key of keys) {
    const value = options[key]
    if (!isOptionPresent(key, value)) continue
    const reason = refused[key]
    if (reason) return { operation, code: `unsupported-option:${key}`, message: reason }
    if (
      key === 'mcpServers' &&
      refused.mcpServerCredentials &&
      Array.isArray(value) &&
      value.some((server) => typeof server === 'object' && server !== null && hasMcpServerCredentials(server))
    ) {
      return {
        operation,
        code: 'unsupported-option:mcpServerCredentials',
        message: refused.mcpServerCredentials
      }
    }
  }
  return undefined
}

export function compareMcpServerSets(
  previous: readonly RuntimeMcpServerLike[] | undefined,
  next: readonly RuntimeMcpServerLike[] | undefined
): McpServerSetDiff {
  const prevList = previous ?? []
  const nextList = next ?? []
  const prevByName = new Map(prevList.map((server) => [server.name, fingerprintMcpServer(server)]))
  const nextByName = new Map(nextList.map((server) => [server.name, fingerprintMcpServer(server)]))
  let removedOrRenamed = false
  for (const name of prevByName.keys()) {
    if (!nextByName.has(name)) {
      removedOrRenamed = true
      break
    }
  }
  let changed = prevByName.size !== nextByName.size || removedOrRenamed
  if (!changed) {
    for (const [name, fp] of prevByName) {
      if (nextByName.get(name) !== fp) {
        changed = true
        break
      }
    }
  }
  return {
    hadMcp: prevList.length > 0,
    hasMcp: nextList.length > 0,
    changed,
    removedOrRenamed
  }
}

/**
 * Determine whether an existing live/shared process can safely restore a session
 * with `next` MCP servers after previously running with `previous` MCP servers.
 */
export function canReuseProcessOnResume(
  capabilities: RuntimeCapabilities | undefined,
  previous: readonly RuntimeMcpServerLike[] | undefined,
  next: readonly RuntimeMcpServerLike[] | undefined
): boolean {
  const diff = compareMcpServerSets(previous, next)
  if (!diff.changed) return true
  const mode = capabilities?.resumeSemantics?.mcpServersMode
  if (mode === 'replace') return true
  if (mode === 'merge') return !diff.removedOrRenamed
  return false
}
