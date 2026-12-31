import { ContentBlockSchema } from '@modelcontextprotocol/core'
import type * as z from 'zod'

import type { McpServer } from '@cherrystudio/protocol/domain/mcp'
import { type Assistant, DEFAULT_MCP_MODE, type McpMode } from '@shared/data/types/assistant'

export const MCP_SERVER_INSTRUCTIONS_MAX_CHARS = 32_768
export const MCP_EVENTS_CIRCUIT_BREAKER_LIMIT = 15

type ContentBlock = z.infer<typeof ContentBlockSchema>

export function mcpToolTitle(tool: { title?: string; annotations?: { title?: string } }): string | undefined {
  return tool.title?.trim() || tool.annotations?.title?.trim() || undefined
}

export const BuiltinMcpServerNames = {
  flomo: '@cherry/flomo',
  qveris: '@cherry/qveris',
  empiriolabs: '@cherry/empiriolabs',
  kling: '@cherry/kling',
  klingCn: '@cherry/kling-cn',
  hypepaper: '@cherry/hypepaper',
  supabird: '@cherry/supabird',
  mcpAutoInstall: '@cherry/mcp-auto-install',
  memory: '@cherry/memory',
  sequentialThinking: '@cherry/sequentialthinking',
  braveSearch: '@cherry/brave-search',
  fetch: '@cherry/fetch',
  filesystem: '@cherry/filesystem',
  difyKnowledge: '@cherry/dify-knowledge',
  python: '@cherry/python',
  didiMcp: '@cherry/didi-mcp',
  cloudbase: '@cherry/cloudbase',
  browser: '@cherry/browser',
  nowledgeMem: '@cherry/nowledge-mem',
  hub: '@cherry/hub'
} as const

export type BuiltinMcpServerName = (typeof BuiltinMcpServerNames)[keyof typeof BuiltinMcpServerNames]

export const BuiltinMcpServerNamesArray = Object.values(BuiltinMcpServerNames)

export const isBuiltinMcpServerName = (name: string): name is BuiltinMcpServerName => {
  return BuiltinMcpServerNamesArray.some((n) => n === name)
}

export const isInMemoryBuiltinMcpServerName = (name: string): name is BuiltinMcpServerName => {
  return (
    isBuiltinMcpServerName(name) &&
    name !== BuiltinMcpServerNames.empiriolabs &&
    name !== BuiltinMcpServerNames.kling &&
    name !== BuiltinMcpServerNames.klingCn &&
    name !== BuiltinMcpServerNames.hypepaper &&
    name !== BuiltinMcpServerNames.supabird
  )
}

export type BuiltinMcpServer = McpServer & {
  type: 'inMemory' | 'stdio'
  name: BuiltinMcpServerName
}

export function isHostedMcpServer(server: Pick<McpServer, 'type' | 'installSource' | 'sourcePluginId'>): boolean {
  return server.type === 'inMemory' && (server.installSource === 'plugin' || !!server.sourcePluginId)
}

// Only an explicit Agent selection can authorize a hosted server.
export function canSelectMcpServer(server: McpServer, target: 'agent' | 'assistant' | 'auto'): boolean {
  return !isBrowserMcpServer(server) && (target === 'agent' || !isHostedMcpServer(server))
}

export const isInMemoryBuiltinMcpServer = (server: McpServer): server is BuiltinMcpServer & { type: 'inMemory' } => {
  return !isHostedMcpServer(server) && server.type === 'inMemory' && isInMemoryBuiltinMcpServerName(server.name)
}

/** `settings.mcpMode` if set; else the shared default ('manual' — only linked
 *  servers; with zero links that resolves to no tools, same as 'disabled'). */
export function getEffectiveMcpMode(assistant: Pick<Assistant, 'settings'>): McpMode {
  return assistant.settings?.mcpMode ?? DEFAULT_MCP_MODE
}

export const isBrowserMcpServer = (server: Pick<McpServer, 'type' | 'name'>): boolean =>
  server.type === 'inMemory' && server.name === BuiltinMcpServerNames.browser

/**
 * Spec-aligned guard for a single MCP `CallToolResult` content block
 * (text / image / audio / resource_link / embedded resource).
 */
export const isMcpContentBlock = (value: unknown): value is ContentBlock => {
  return ContentBlockSchema.safeParse(value).success
}

/**
 * Whether the assistant can contribute MCP function tools to a request. Main resolves Manual mode with
 * no linked servers to an empty set, so it is not a tool signal (same as disabled). Main also only
 * serves active, non-browser servers, so pass `activeServers` (all active servers) once loaded to
 * match it: Auto with none, or Manual with none of its links active, is no signal. Omit it while
 * loading to stay conservative (assume tools).
 */
export function hasMcpToolSignals(
  assistant: Pick<Assistant, 'settings' | 'mcpServerIds'>,
  activeServers?: ReadonlyArray<Pick<McpServer, 'id' | 'type' | 'name'>>
): boolean {
  const mode = assistant.settings?.mcpMode ?? DEFAULT_MCP_MODE
  if (mode === 'disabled') return false
  const linked = mode === 'manual' ? new Set(assistant.mcpServerIds ?? []) : null
  if (linked && linked.size === 0) return false
  if (!activeServers) return true
  return activeServers.some((server) => !isBrowserMcpServer(server) && (!linked || linked.has(server.id)))
}
