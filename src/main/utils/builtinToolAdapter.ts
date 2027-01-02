import { projectPiToolCall } from '@cherrystudio/agent-runtime-pi-durable/tools'
import type { CanonicalToolCall, GenericToolCall } from '@cherrystudio/agent-runtime/tools'
import {
  AGENT_DELEGATE_TOOL_NAME,
  SESSION_CREATE_TOOL_NAME,
  SESSION_SEND_TOOL_NAME
} from '@shared/ai/agentSessionDelivery'
import {
  GENERATE_IMAGE_TOOL_NAME,
  KB_LIST_TOOL_NAME,
  KB_MANAGE_TOOL_NAME,
  KB_READ_TOOL_NAME,
  KB_SEARCH_TOOL_NAME,
  MCP_RESOURCE_LIST_TOOL_NAME,
  MCP_RESOURCE_READ_TOOL_NAME,
  PROVIDER_WEB_SEARCH_TOOL_NAME,
  REPORT_ARTIFACTS_TOOL_NAME,
  TO_MARKDOWN_TOOL_NAME,
  WEB_FETCH_TOOL_NAME,
  WEB_SEARCH_TOOL_NAME
} from '@shared/ai/builtinTools'
import { PI_NATIVE_BUILTIN_TOOLS } from '@shared/ai/piBuiltinTools'
import {
  buildRawMcpToolName,
  CHERRY_CUSTOM_TOOL_TYPE,
  extractCherryGatewayWireToolName,
  getAutomationReplToolKind,
  isCherryMcpServer,
  isMetaToolName,
  stripCherryBuiltinPrefixes,
  unwrapCherryGatewayToolName
} from '@shared/ai/tools/cherryToolIdentity'
import { asStringArray, isPlainRecord, nonEmptyString } from '@shared/utils/type'

function genericFallback(
  name: string,
  title: string,
  category: GenericToolCall['category'],
  args: unknown,
  output: unknown
): GenericToolCall {
  return {
    kind: 'generic',
    name,
    title,
    category,
    ...(args !== undefined && { args }),
    ...(output !== undefined && { output })
  }
}

const PI_NATIVE_SHELL_TOOL_NAMES = new Set<string>(['bash', 'powershell'])
// Cherry host shell tools exposed to Pi; derive from the catalog so terminal_* and shell_task_* stay covered.
const HOST_SHELL_TOOL_NAMES = new Set<string>(
  PI_NATIVE_BUILTIN_TOOLS.filter((tool) => tool.category === 'shell' && !PI_NATIVE_SHELL_TOOL_NAMES.has(tool.name)).map(
    (tool) => tool.name
  )
)

export function isBuiltinApplicationToolName(toolName: string): boolean {
  return projectBuiltinToolCall(toolName, {}) !== undefined
}

export interface GatewayToolDisplayInfoResolver {
  readonly resolveGatewayToolDisplayInfo?: (
    wireName: string
  ) => { readonly serverName?: string; readonly toolName?: string; readonly displayName?: string } | undefined
}

export function projectBuiltinToolCall(
  rawToolName: string,
  input: unknown,
  output?: unknown,
  options?: GatewayToolDisplayInfoResolver
): CanonicalToolCall | undefined {
  const projected = projectBuiltinToolCallInner(rawToolName, input, output)
  if (projected) return projected
  if (!options?.resolveGatewayToolDisplayInfo) return undefined
  const wireName = extractCherryGatewayWireToolName(rawToolName)
  const info = wireName ? options.resolveGatewayToolDisplayInfo(wireName) : undefined
  if (!info) return undefined
  if (info.serverName && info.toolName && isCherryMcpServer(info.serverName)) {
    const canonical = projectBuiltinToolCallInner(buildRawMcpToolName(info.serverName, info.toolName), input, output)
    if (canonical) return canonical
  }
  const resolvedName =
    info.serverName && info.toolName ? buildRawMcpToolName(info.serverName, info.toolName) : rawToolName
  return genericFallback(resolvedName, info.displayName ?? info.toolName ?? rawToolName, 'other', input, output)
}

function projectBuiltinToolCallInner(
  rawToolName: string,
  input: unknown,
  output?: unknown
): CanonicalToolCall | undefined {
  const toolName = unwrapCherryGatewayToolName(rawToolName)
  const args = isPlainRecord(input) ? input : {}

  if (getAutomationReplToolKind(toolName)) {
    return {
      kind: 'custom',
      customType: CHERRY_CUSTOM_TOOL_TYPE.AUTOMATION_REPL,
      payload: { toolName, input },
      ...(output !== undefined && { output }),
      fallback: genericFallback(toolName, toolName, 'web', input, output)
    }
  }

  if (isMetaToolName(toolName)) {
    return {
      kind: 'custom',
      customType: CHERRY_CUSTOM_TOOL_TYPE.META,
      payload: { toolName, input },
      ...(output !== undefined && { output }),
      fallback: genericFallback(toolName, toolName, 'other', input, output)
    }
  }
  const gatewayMeta = extractCherryGatewayWireToolName(rawToolName)
  if (gatewayMeta && isMetaToolName(gatewayMeta)) {
    return {
      kind: 'custom',
      customType: CHERRY_CUSTOM_TOOL_TYPE.META,
      payload: { toolName: gatewayMeta, input },
      ...(output !== undefined && { output }),
      fallback: genericFallback(gatewayMeta, gatewayMeta, 'other', input, output)
    }
  }

  const baseName = stripCherryBuiltinPrefixes(toolName)

  if (HOST_SHELL_TOOL_NAMES.has(baseName)) {
    return genericFallback(toolName, toolName, 'shell', input, output)
  }

  if (
    baseName === WEB_SEARCH_TOOL_NAME ||
    baseName === PROVIDER_WEB_SEARCH_TOOL_NAME ||
    baseName === 'web_search_preview'
  ) {
    return {
      kind: 'web_search',
      rawName: toolName,
      ...(nonEmptyString(args.query) && { query: nonEmptyString(args.query) }),
      ...(output !== undefined && { output })
    }
  }

  if (baseName === WEB_FETCH_TOOL_NAME) {
    return {
      kind: 'web_fetch',
      rawName: toolName,
      ...(nonEmptyString(args.url) && { url: nonEmptyString(args.url) }),
      ...(asStringArray(args.urls) && { urls: asStringArray(args.urls) }),
      ...(output !== undefined && { output })
    }
  }

  if (baseName === KB_SEARCH_TOOL_NAME) {
    return {
      kind: 'custom',
      customType: CHERRY_CUSTOM_TOOL_TYPE.KB_SEARCH,
      payload: { toolName, input },
      ...(output !== undefined && { output }),
      fallback: genericFallback(toolName, nonEmptyString(args.query) ?? 'Knowledge Search', 'search', input, output)
    }
  }

  if (baseName === GENERATE_IMAGE_TOOL_NAME) {
    return {
      kind: 'custom',
      customType: CHERRY_CUSTOM_TOOL_TYPE.GENERATE_IMAGE,
      payload: { toolName, input },
      ...(output !== undefined && { output }),
      fallback: genericFallback(toolName, nonEmptyString(args.prompt) ?? 'Generate Image', 'other', input, output)
    }
  }

  if (baseName === TO_MARKDOWN_TOOL_NAME) {
    const filePath = nonEmptyString(args.path)
    return {
      kind: 'custom',
      customType: CHERRY_CUSTOM_TOOL_TYPE.TO_MARKDOWN,
      payload: { toolName, input },
      ...(output !== undefined && { output }),
      fallback: {
        ...genericFallback(toolName, filePath ?? 'To Markdown', 'file', input, output),
        ...(filePath && { locations: [{ path: filePath }] })
      }
    }
  }

  if (baseName === REPORT_ARTIFACTS_TOOL_NAME) {
    return {
      kind: 'custom',
      customType: CHERRY_CUSTOM_TOOL_TYPE.REPORT_ARTIFACTS,
      payload: { toolName, input },
      ...(output !== undefined && { output }),
      fallback: genericFallback(toolName, 'Report Artifacts', 'file', input, output)
    }
  }

  if (baseName === SESSION_CREATE_TOOL_NAME) {
    return {
      kind: 'custom',
      customType: CHERRY_CUSTOM_TOOL_TYPE.SESSION_CREATE,
      payload: { toolName, input },
      ...(output !== undefined && { output }),
      fallback: genericFallback(toolName, nonEmptyString(args.name) ?? 'Create Session', 'subagent', input, output)
    }
  }

  if (baseName === SESSION_SEND_TOOL_NAME) {
    return {
      kind: 'custom',
      customType: CHERRY_CUSTOM_TOOL_TYPE.SESSION_SEND,
      payload: { toolName, input },
      ...(output !== undefined && { output }),
      fallback: genericFallback(toolName, 'Send Session Message', 'subagent', input, output)
    }
  }

  switch (baseName) {
    case KB_LIST_TOOL_NAME:
    case KB_READ_TOOL_NAME:
    case KB_MANAGE_TOOL_NAME:
      return genericFallback(toolName, baseName, 'search', input, output)
    case AGENT_DELEGATE_TOOL_NAME:
      return genericFallback(toolName, nonEmptyString(args.task) ?? 'Delegate Agent', 'subagent', input, output)
    case MCP_RESOURCE_LIST_TOOL_NAME:
      return {
        kind: 'generic',
        name: toolName,
        title: 'List MCP Resources',
        category: 'search',
        args: input,
        ...(output !== undefined && { output })
      }
    case MCP_RESOURCE_READ_TOOL_NAME:
      return {
        kind: 'generic',
        name: toolName,
        title: nonEmptyString(args.uri) ?? 'Read MCP Resource',
        category: 'file',
        args: input,
        ...(output !== undefined && { output })
      }
    case 'memory':
      return genericFallback(toolName, 'Memory', 'other', input, output)
    default:
      return undefined
  }
}

/** Resolve canonical tool for Pi Durable without letting `META_TOOL_NAMES` shadow `pi:codemode`. */
export function projectPiCanonicalToolCall(toolName: string, input: unknown, output?: unknown): CanonicalToolCall {
  if (!toolName.startsWith('mcp__')) {
    const piProjected = projectPiToolCall(toolName, input, output)
    if (piProjected.kind !== 'generic') return piProjected
    return projectBuiltinToolCall(toolName, input, output) ?? piProjected
  }
  return projectBuiltinToolCall(toolName, input, output) ?? projectPiToolCall(toolName, input, output)
}
