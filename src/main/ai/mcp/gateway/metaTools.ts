import type { InputRequiredResult, Tool } from '@modelcontextprotocol/server'

import type { GatewayMappedTool, GatewayToolDescriptor } from './types'

export type GatewayClientCapabilityTier = 'flat' | 'native-ts' | 'on-demand'

export const DEFAULT_META_TOOL_THRESHOLD = 10
export const GATEWAY_TOOL_SEARCH_NAME = 'tool_search'
export const GATEWAY_TOOL_INVOKE_NAME = 'tool_invoke'

const ALWAYS_LOAD_CANONICAL_KEYS = new Set([
  'workspace/memory',
  'knowledge/kb_search',
  'skills/list_skills',
  'skills/read_skill',
  'automation/js'
])

const DEFAULT_SEARCH_LIMIT = 15
const MAX_SEARCH_LIMIT = 50
const CJK_RUN_PATTERN = /[\u3400-\u4dbf\u4e00-\u9fff]+/g
const SINGLE_CJK_CHAR_PATTERN = /[\u3400-\u4dbf\u4e00-\u9fff]/
const ASCII_TOKEN_PATTERN = /[a-z0-9]+/g

/** Attach vendor-standard always-load hints to core gateway tools (preserving provider-set flags). */
export function annotateAlwaysLoadMeta(descriptor: GatewayToolDescriptor, wireTool: Tool): Tool {
  const existing = wireTool._meta
  const alreadySet = existing?.['anthropic/alwaysLoad'] === true || existing?.['antigravity/alwaysLoad'] === true
  if (!alreadySet && !ALWAYS_LOAD_CANONICAL_KEYS.has(descriptor.canonicalKey)) return wireTool
  return {
    ...wireTool,
    _meta: {
      ...existing,
      'anthropic/alwaysLoad': true,
      'antigravity/alwaysLoad': true
    }
  }
}

export function isAlwaysLoadTool(tool: Tool): boolean {
  return tool._meta?.['anthropic/alwaysLoad'] === true || tool._meta?.['antigravity/alwaysLoad'] === true
}

export const GATEWAY_TOOL_SEARCH_TOOL: Tool = {
  name: GATEWAY_TOOL_SEARCH_NAME,
  title: 'Search gateway tools',
  description:
    'Discover Cherry Studio gateway tools by keyword or server name (supports English and Chinese queries). Omit `query` to browse the catalog. Pass a returned `wireName` to `tool_invoke`.',
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Optional search keywords (English, Chinese, or mixed).' },
      server: { type: 'string', description: 'Optional server/domain filter.' },
      limit: { type: 'number', description: 'Maximum results to return (default 15, max 50).' },
      includeSchema: {
        type: 'boolean',
        description: 'Include each matched tool inputSchema when true.'
      }
    }
  },
  annotations: { readOnlyHint: true },
  _meta: { 'anthropic/alwaysLoad': true, 'antigravity/alwaysLoad': true }
}

export const GATEWAY_TOOL_INVOKE_TOOL: Tool = {
  name: GATEWAY_TOOL_INVOKE_NAME,
  title: 'Invoke gateway tool',
  description:
    'Invoke a Cherry Studio gateway tool discovered via `tool_search` by its `wireName` (or canonical key), passing tool arguments in `arguments` (or `params`). All calls pass through the same approval and policy gates as direct calls.',
  inputSchema: {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'Exact `wireName` returned by `tool_search`.' },
      arguments: { type: 'object', description: 'Tool input arguments object.' },
      params: { type: 'object', description: 'Alias for `arguments`.' }
    },
    required: ['name']
  },
  _meta: { 'anthropic/alwaysLoad': true, 'antigravity/alwaysLoad': true }
}

function stemAsciiToken(token: string): string {
  if (token.length < 4) return token
  if (token.endsWith('ing') && token.length >= 6) return token.slice(0, -3)
  if (token.endsWith('es') && token.length >= 5) return token.slice(0, -2)
  if (token.endsWith('ed') && token.length >= 5) return token.slice(0, -2)
  if (token.endsWith('s') && !token.endsWith('ss')) return token.slice(0, -1)
  return token
}

function tokenizeBilingual(raw: string): string[] {
  const lower = raw.toLowerCase()
  const tokens = new Set<string>()
  for (const match of lower.matchAll(ASCII_TOKEN_PATTERN)) {
    const word = match[0]
    if (!word) continue
    tokens.add(word)
    tokens.add(stemAsciiToken(word))
  }
  for (const match of lower.matchAll(CJK_RUN_PATTERN)) {
    const run = match[0]
    for (let i = 0; i < run.length; i += 1) {
      tokens.add(run[i])
      if (i + 1 < run.length) tokens.add(run.slice(i, i + 2))
    }
  }
  return [...tokens]
}

export interface SearchGatewayToolsOptions {
  readonly query?: string
  readonly server?: string
  readonly limit?: number
  readonly includeSchema?: boolean
}

export interface SearchGatewayToolHit {
  readonly wireName: string
  readonly server: string
  readonly tool: string
  readonly description: string
  readonly alwaysLoaded: boolean
  readonly inputSchema?: Tool['inputSchema']
}

function canonicalServerScope(canonicalKey: string): string {
  const slashIndex = canonicalKey.indexOf('/')
  return slashIndex >= 0 ? canonicalKey.slice(0, slashIndex) : canonicalKey
}

function serverIdentifiers(descriptor: GatewayToolDescriptor): string[] {
  const canonicalScope = canonicalServerScope(descriptor.canonicalKey).toLowerCase()
  const ids = [
    (descriptor.serverDisplayName ?? descriptor.wirePrefix).toLowerCase(),
    descriptor.wirePrefix.toLowerCase(),
    canonicalScope
  ]
  if (canonicalScope.startsWith('ext:')) ids.push(canonicalScope.slice(4))
  if (descriptor.target.kind === 'external') {
    ids.push(descriptor.target.serverId.toLowerCase())
    if (descriptor.target.serverName) ids.push(descriptor.target.serverName.toLowerCase())
  } else if (descriptor.target.kind === 'builtin') {
    ids.push(descriptor.target.serverId.toLowerCase())
  }
  return ids
}

export function searchGatewayTools(
  mapped: readonly GatewayMappedTool[],
  options: SearchGatewayToolsOptions = {}
): { readonly total: number; readonly matches: readonly SearchGatewayToolHit[] } {
  const rawLimit =
    typeof options.limit === 'number' && Number.isFinite(options.limit) ? options.limit : DEFAULT_SEARCH_LIMIT
  const limit = Math.max(1, Math.min(MAX_SEARCH_LIMIT, Math.floor(rawLimit)))
  const serverFilter = options.server?.trim().toLowerCase()
  const query = options.query?.trim().toLowerCase() ?? ''
  const queryTokens = query ? tokenizeBilingual(query) : []

  let filtered = mapped
  if (serverFilter) {
    const exactMatches = mapped.filter(({ descriptor }) =>
      serverIdentifiers(descriptor).some((id) => id === serverFilter)
    )
    filtered =
      exactMatches.length > 0
        ? exactMatches
        : mapped.filter(({ descriptor }) => serverIdentifiers(descriptor).some((id) => id.includes(serverFilter)))
  }

  const scored = filtered.map((entry) => {
    const { wireName, descriptor } = entry
    const wireTool = annotateAlwaysLoadMeta(descriptor, { ...descriptor.tool, name: wireName })
    const alwaysLoaded = isAlwaysLoadTool(wireTool)
    if (!query) return { entry, wireTool, alwaysLoaded, score: alwaysLoaded ? 2 : 1 }

    const nameText = [
      wireName,
      descriptor.rawToolName,
      descriptor.displayName ?? '',
      descriptor.serverDisplayName ?? '',
      descriptor.wirePrefix
    ]
      .join(' ')
      .toLowerCase()
    const descText = (descriptor.tool.description ?? '').toLowerCase()
    const haystack = `${nameText} ${descText}`
    let score = 0
    if (nameText.includes(query)) score += 12
    else if (descText.includes(query)) score += 6

    const haystackTokens = new Set(tokenizeBilingual(haystack))
    for (const token of queryTokens) {
      if (token.length === 1 && !SINGLE_CJK_CHAR_PATTERN.test(token)) continue
      if (nameText.includes(token)) score += token.length >= 2 ? 4 : 1
      else if (descText.includes(token) || haystackTokens.has(token)) score += token.length >= 2 ? 2 : 1
    }
    if (score > 0 && alwaysLoaded) score += 1
    return { entry, wireTool, alwaysLoaded, score }
  })

  const matches = scored
    .filter((item) => item.score > 0)
    .sort(
      (a, b) =>
        b.score - a.score || (a.entry.wireName < b.entry.wireName ? -1 : a.entry.wireName > b.entry.wireName ? 1 : 0)
    )

  return {
    total: matches.length,
    matches: matches.slice(0, limit).map(({ entry, wireTool, alwaysLoaded }) => ({
      wireName: entry.wireName,
      server: entry.descriptor.serverDisplayName ?? entry.descriptor.wirePrefix,
      tool: entry.descriptor.rawToolName,
      description: entry.descriptor.tool.description ?? entry.descriptor.displayName ?? '',
      alwaysLoaded,
      ...(options.includeSchema ? { inputSchema: wireTool.inputSchema } : {})
    }))
  }
}

/** Prefix an elicitation prompt with `[<serverName>] ` to prevent downstream prompt spoofing. */
export function prefixElicitationMessage(serverName: string | undefined, message: string): string {
  const cleanServer = serverName?.trim()
  if (!cleanServer) return message
  const prefix = `[${cleanServer}] `
  return message.startsWith(prefix) ? message : `${prefix}${message}`
}

/** Clone an `InputRequiredResult` with `[<serverName>] ` prepended to every embedded elicitation prompt. */
export function prefixInputRequiredResult(
  serverName: string | undefined,
  result: InputRequiredResult
): InputRequiredResult {
  if (!result.inputRequests) return result
  const nextRequests: NonNullable<InputRequiredResult['inputRequests']> = {}
  for (const [key, req] of Object.entries(result.inputRequests)) {
    if (req.method === 'elicitation/create' && req.params && typeof req.params.message === 'string') {
      nextRequests[key] = {
        ...req,
        params: {
          ...req.params,
          message: prefixElicitationMessage(serverName, req.params.message)
        }
      }
    } else {
      nextRequests[key] = req
    }
  }
  return { ...result, inputRequests: nextRequests }
}
