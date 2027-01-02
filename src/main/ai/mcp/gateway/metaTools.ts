import type { DiscoveryCatalog, DiscoveryNamespace, DiscoveryTool } from '@earendil-works/pi-codemode/discovery'
import type { InputRequiredResult, Tool } from '@modelcontextprotocol/server'

import type { CliMcpToolDiscoveryCapability, CliPresetInfo } from '@cherrystudio/agent-runtime/cli'
import { clampSurrogateBoundary } from '@shared/utils/text'

import { loadPiCodemode } from './piCodemodeLoader'
import type { GatewayInstructionSection, GatewayMappedTool, GatewayToolDescriptor } from './types'

export type GatewayClientCapabilityTier = 'flat' | 'native-ts' | 'on-demand'

export interface ResolveGatewayCapabilityTierOptions {
  /** True when runtime launch env/config explicitly disables the CLI's native tool search. */
  readonly nativeToolSearchDisabled?: boolean
}

export type GatewayPresetDiscoverySource =
  | Pick<CliPresetInfo, 'id' | 'mcpToolDiscovery'>
  | { readonly mcpToolDiscovery: CliMcpToolDiscoveryCapability | undefined }

/**
 * Derive the Session MCP Gateway exposure tier from a runtime preset's declared native MCP tool
 * discovery capability (`mcpToolDiscovery`).
 * - `nativeCodemode: true` -> `'flat'` (expose tools directly so the CLI's native Code Mode wraps them without nesting).
 * - `nativeToolSearch: true` (unless disabled) -> `'native-ts'` (expose tools with alwaysLoad hints for CLI native ToolSearch).
 * - Otherwise -> `'on-demand'` (gateway folds catalogs > `metaToolThreshold` behind `tool_search`, `tool_invoke`, and `codemode`).
 */
export function resolveGatewayCapabilityTier(
  preset?: GatewayPresetDiscoverySource,
  options?: ResolveGatewayCapabilityTierOptions
): GatewayClientCapabilityTier {
  const discovery = preset?.mcpToolDiscovery
  if (discovery?.nativeCodemode) return 'flat'
  if (discovery?.nativeToolSearch && !options?.nativeToolSearchDisabled) return 'native-ts'
  return 'on-demand'
}

export const DEFAULT_META_TOOL_THRESHOLD = 10
export const GATEWAY_TOOL_SEARCH_NAME = 'tool_search'
export const GATEWAY_TOOL_INVOKE_NAME = 'tool_invoke'
export const GATEWAY_CODEMODE_NAME = 'codemode'

const ALWAYS_LOAD_CANONICAL_KEYS = new Set([
  'workspace/memory',
  'knowledge/kb_search',
  'skills/list_skills',
  'skills/read_skill',
  'automation/js'
])

const DEFAULT_SEARCH_LIMIT = 15
const MAX_SEARCH_LIMIT = 50
const DEFAULT_SIGNATURE_MAX_CHARS = 800
const MAX_CODEMODE_INSTRUCTIONS_CHARS = 1500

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
    'Discover Cherry Studio gateway tools with BM25 ranking over tool names, descriptions, and input parameter schemas (supports English and Chinese queries). Omit `query` to browse the catalog. Each match includes a compact TypeScript `signature`; call single tools via `tool_invoke` or orchestrate multiple tools via `codemode`.',
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Optional search keywords (English, Chinese, or mixed).' },
      server: { type: 'string', description: 'Optional server/namespace filter.' },
      namespace: { type: 'string', description: 'Alias for `server` filter.' },
      limit: { type: 'number', description: 'Maximum results to return (default 15, max 50).' },
      includeSchema: {
        type: 'boolean',
        description: 'Include each matched tool raw JSON inputSchema when true.'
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
    'Invoke a single Cherry Studio gateway tool discovered via `tool_search` by its `wireName` (or canonical key), passing tool arguments in `arguments` (or `params`). All calls pass through the same approval, policy, and interactive elicitation gates as direct calls.',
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

const GATEWAY_CODEMODE_DESCRIPTION_SUFFIX =
  'This tool orchestrates Cherry Studio gateway tools in an isolated QuickJS sandbox (use `automation__js` instead for interactive browser DOM automation). Every nested `tools.<name>(args)` call enforces the same approval and policy gates as direct calls; if a tool requires multi-step `input_required` continuation, call it directly via `tool_invoke`. Nested calls resolve to `structuredContent` when present, a plain string for text-only results, a single non-text block (or image array) when no text is present, or `{ text, images?, content }` when a tool returns mixed text and multimedia (`image`, `audio`, `resource`, `resource_link`) — pass PNG/JPEG/GIF/WebP blocks in `result.images` to `image(block)`, and pass `audio`, `resource`, `resource_link`, or non-raster images (e.g. SVG) from `result.content` to `await emitContent(block)`.'

let cachedGatewayCodemodeTool: Tool | undefined

export async function getGatewayCodemodeTool(): Promise<Tool> {
  if (cachedGatewayCodemodeTool) return cachedGatewayCodemodeTool
  const { discovery } = await loadPiCodemode()
  cachedGatewayCodemodeTool = {
    name: GATEWAY_CODEMODE_NAME,
    title: 'Run JavaScript codemode',
    description: `${discovery.CODEMODE_DESCRIPTION}\n${GATEWAY_CODEMODE_DESCRIPTION_SUFFIX}`,
    inputSchema: {
      type: 'object',
      properties: {
        code: {
          type: 'string',
          description:
            'JavaScript async function body (raw source, no markdown fences). Optional first line: `// @options: {"max_output_tokens": 10000, "timeout_ms": 60000}`.'
        },
        description: {
          type: 'string',
          description: 'Optional short summary of what this script does.'
        }
      },
      required: ['code']
    },
    _meta: { 'anthropic/alwaysLoad': true, 'antigravity/alwaysLoad': true }
  }
  return cachedGatewayCodemodeTool
}

function normalizeInstructionLookupKey(label: string): string {
  return label.trim().toLowerCase()
}

/** Convert mapped gateway tools and optional provider instructions into a `pi-codemode` DiscoveryCatalog. */
export function buildGatewayDiscoveryCatalog(
  mapped: readonly GatewayMappedTool[],
  instructionSections?: readonly GatewayInstructionSection[]
): DiscoveryCatalog {
  const instructionsByLabel = new Map<string, string>()
  for (const section of instructionSections ?? []) {
    const key = normalizeInstructionLookupKey(section.label)
    const trimmed = section.text.trim()
    if (!key || !trimmed) continue
    const existing = instructionsByLabel.get(key)
    instructionsByLabel.set(key, existing ? `${existing}\n${trimmed}` : trimmed)
  }

  const namespaceMeta = new Map<
    string,
    {
      displayNames: Set<string>
      aliases: Set<string>
      instructions: Set<string>
    }
  >()

  const tools: DiscoveryTool[] = mapped.map(({ wireName, descriptor }) => {
    const nsName = descriptor.wirePrefix
    let meta = namespaceMeta.get(nsName)
    if (!meta) {
      meta = { displayNames: new Set(), aliases: new Set(), instructions: new Set() }
      namespaceMeta.set(nsName, meta)
    }
    const displayName = descriptor.serverDisplayName?.trim()
    if (displayName) {
      meta.displayNames.add(displayName)
      if (displayName.toLowerCase() !== nsName.toLowerCase()) meta.aliases.add(displayName)
    }
    if (nsName.startsWith('ext_') && nsName.length > 4) {
      meta.aliases.add(nsName.slice(4))
    }
    for (const candidateLabel of [displayName, nsName]) {
      if (!candidateLabel) continue
      const text = instructionsByLabel.get(normalizeInstructionLookupKey(candidateLabel))
      if (text) meta.instructions.add(text)
    }
    return {
      name: wireName,
      namespace: nsName,
      description: descriptor.tool.description ?? descriptor.displayName ?? descriptor.rawToolName,
      inputSchema: descriptor.tool.inputSchema,
      ...(descriptor.tool.outputSchema ? { outputSchema: descriptor.tool.outputSchema } : {})
    }
  })

  const namespaces: DiscoveryNamespace[] = [...namespaceMeta.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, meta]) => {
      const description = [...meta.displayNames].sort().join(', ')
      const aliases = [...meta.aliases].sort()
      const instructions = [...meta.instructions].join('\n\n')
      return {
        name,
        ...(description && description.toLowerCase() !== name.toLowerCase() ? { description } : {}),
        ...(aliases.length > 0 ? { aliases } : {}),
        ...(instructions ? { instructions } : {})
      }
    })

  return { tools, namespaces }
}

/** Build a compact namespace directory for gateway `initialize.instructions` when on-demand mode is active. */
export async function buildGatewayCodemodeInstructions(
  mapped: readonly GatewayMappedTool[],
  instructionSections?: readonly GatewayInstructionSection[],
  maxChars: number = MAX_CODEMODE_INSTRUCTIONS_CHARS
): Promise<string | undefined> {
  if (mapped.length === 0) return undefined
  const { discovery } = await loadPiCodemode()
  const catalog = buildGatewayDiscoveryCatalog(mapped, instructionSections)
  const section = discovery.codemodeSection(catalog, 0)
  if (!section) return undefined
  if (section.length <= maxChars) return section
  return `${section.slice(0, clampSurrogateBoundary(section, Math.max(0, maxChars - 1))).trimEnd()}…`
}

export interface SearchGatewayToolsOptions {
  readonly query?: string
  readonly server?: string
  readonly namespace?: string
  readonly limit?: number
  readonly includeSchema?: boolean
}

export interface SearchGatewayToolHit {
  readonly wireName: string
  readonly namespace: string
  readonly server: string
  readonly tool: string
  readonly description: string
  readonly signature: string
  readonly alwaysLoaded: boolean
  readonly inputSchema?: Tool['inputSchema']
}

function matchesSubstringFallback(entry: GatewayMappedTool, lowerQuery: string): boolean {
  const { wireName, descriptor } = entry
  const haystack = [
    wireName,
    descriptor.rawToolName,
    descriptor.canonicalKey,
    descriptor.displayName ?? '',
    descriptor.serverDisplayName ?? '',
    descriptor.wirePrefix,
    descriptor.tool.description ?? ''
  ]
    .join(' ')
    .toLowerCase()
  return haystack.includes(lowerQuery)
}

function canonicalServerScope(canonicalKey: string): string {
  const slashIndex = canonicalKey.indexOf('/')
  return slashIndex >= 0 ? canonicalKey.slice(0, slashIndex) : canonicalKey
}

function exactServerIdentifiers(descriptor: GatewayToolDescriptor): string[] {
  const canonicalScope = canonicalServerScope(descriptor.canonicalKey).toLowerCase()
  const ids: string[] = [canonicalScope]
  if (descriptor.serverDisplayName) ids.push(descriptor.serverDisplayName.toLowerCase())
  if (canonicalScope.startsWith('ext:')) ids.push(canonicalScope.slice(4))
  if (descriptor.target.kind === 'external') {
    ids.push(descriptor.target.serverId.toLowerCase())
    if (descriptor.target.serverName) ids.push(descriptor.target.serverName.toLowerCase())
  } else if (descriptor.target.kind === 'builtin') {
    ids.push(descriptor.target.serverId.toLowerCase())
  }
  return ids
}

function derivedServerAliases(descriptor: GatewayToolDescriptor): string[] {
  const wirePrefix = descriptor.wirePrefix.toLowerCase()
  const aliases = [wirePrefix]
  if (wirePrefix.startsWith('ext_') && wirePrefix.length > 4) aliases.push(wirePrefix.slice(4))
  return aliases
}

export async function searchGatewayTools(
  mapped: readonly GatewayMappedTool[],
  options: SearchGatewayToolsOptions = {}
): Promise<{ readonly total: number; readonly matches: readonly SearchGatewayToolHit[] }> {
  const { declarations, discovery } = await loadPiCodemode()
  const rawLimit =
    typeof options.limit === 'number' && Number.isFinite(options.limit) ? options.limit : DEFAULT_SEARCH_LIMIT
  const limit = Math.max(1, Math.min(MAX_SEARCH_LIMIT, Math.floor(rawLimit)))
  const serverFilter = (options.server ?? options.namespace)?.trim().toLowerCase()
  const query = options.query?.trim() ?? ''

  let filtered = mapped
  if (serverFilter) {
    // Stable display names, server IDs, and canonical scopes take precedence over truncated wire-prefix aliases.
    const exactMatches = mapped.filter(({ descriptor }) =>
      exactServerIdentifiers(descriptor).some((id) => id === serverFilter)
    )
    if (exactMatches.length > 0) {
      filtered = exactMatches
    } else {
      const aliasMatches = mapped.filter(({ descriptor }) =>
        derivedServerAliases(descriptor).some((alias) => alias === serverFilter)
      )
      filtered =
        aliasMatches.length > 0
          ? aliasMatches
          : mapped.filter(
              ({ descriptor }) =>
                exactServerIdentifiers(descriptor).some((id) => id.includes(serverFilter)) ||
                derivedServerAliases(descriptor).some((alias) => alias.includes(serverFilter))
            )
    }
  }

  const byWireName = new Map<string, GatewayMappedTool>()
  for (const entry of filtered) byWireName.set(entry.wireName, entry)

  let ordered: GatewayMappedTool[]
  if (!query) {
    ordered = [...filtered].sort((a, b) => {
      const aAlways = isAlwaysLoadTool(annotateAlwaysLoadMeta(a.descriptor, { ...a.descriptor.tool, name: a.wireName }))
      const bAlways = isAlwaysLoadTool(annotateAlwaysLoadMeta(b.descriptor, { ...b.descriptor.tool, name: b.wireName }))
      return Number(bAlways) - Number(aAlways) || a.wireName.localeCompare(b.wireName)
    })
  } else {
    const catalog = buildGatewayDiscoveryCatalog(filtered)
    const ranked = discovery.searchCatalog(catalog, query, filtered.length)
    const seen = new Set<string>()
    ordered = []
    for (const hit of ranked) {
      const entry = byWireName.get(hit.name)
      if (!entry || seen.has(entry.wireName)) continue
      seen.add(entry.wireName)
      ordered.push(entry)
    }
    // Complement word-level BM25 with deterministic substring recall (e.g. single CJK char inside a compound word).
    const lowerQuery = query.toLowerCase()
    const fallback = filtered
      .filter((entry) => !seen.has(entry.wireName) && matchesSubstringFallback(entry, lowerQuery))
      .sort((a, b) => a.wireName.localeCompare(b.wireName))
    ordered.push(...fallback)
  }

  return {
    total: ordered.length,
    matches: ordered.slice(0, limit).map((entry) => {
      const wireTool = annotateAlwaysLoadMeta(entry.descriptor, { ...entry.descriptor.tool, name: entry.wireName })
      const alwaysLoaded = isAlwaysLoadTool(wireTool)
      const signature = declarations.renderToolSignature(
        {
          name: entry.wireName,
          inputSchema: wireTool.inputSchema,
          ...(wireTool.outputSchema ? { outputSchema: wireTool.outputSchema } : {})
        },
        { inputMaxChars: DEFAULT_SIGNATURE_MAX_CHARS }
      )
      return {
        wireName: entry.wireName,
        namespace: entry.descriptor.wirePrefix,
        server: entry.descriptor.serverDisplayName ?? entry.descriptor.wirePrefix,
        tool: entry.descriptor.rawToolName,
        description: entry.descriptor.tool.description ?? entry.descriptor.displayName ?? '',
        signature,
        alwaysLoaded,
        ...(options.includeSchema ? { inputSchema: wireTool.inputSchema } : {})
      }
    })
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
