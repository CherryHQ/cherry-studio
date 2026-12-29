import {
  extractAcpToolCommand,
  extractAcpToolPaths as extractRawInputPaths
} from '@cherrystudio/agent-runtime-acp/tools'
import { hasPermissionModeChoices, selectedPermissionMode } from '@cherrystudio/agent-runtime/cli'
import { LOCAL_AGENT_SUBAGENT_AUTO_APPROVED_TOOLS } from '@main/ai/agentSession/subagentDelegation'
import { isPathWithinRootSync } from '@main/ai/toolApproval/pathContainment'
import {
  type LocalSubagentToolName,
  matchLocalSubagentToolName,
  unwrapAcpMcpWrapperTarget
} from '@shared/ai/agentSubagentDelegation'
import {
  getLocalAgentLaunchMode,
  getLocalAgentPreset,
  type LocalAgentConfiguration,
  type LocalAgentRuntime,
  type LocalAgentSelection,
  type LocalAgentSessionInfo,
  type LocalAgentSessionView
} from '@shared/ai/localAgent'
import type { AgentPermissionMode } from '@shared/data/api/schemas/agents'

import { acpPreset } from './acpPresets'

export const ACP_HOST_PERMISSION_MODE_ID = 'cherry:host-permissions'
export const ACP_NATIVE_PLAN_VALUE = 'cherry:native-plan'
export const ACP_LAUNCH_PERMISSION_ID = 'cherry:launch-permissions'
export const ACP_LAUNCH_BYPASS_VALUE = 'cherry:launch-bypass'
const acpHostPermissionChoices = [
  { value: 'default', name: 'Ask Before Acting', permissionMode: 'default' },
  { value: 'acceptEdits', name: 'Auto-accept Edits', permissionMode: 'acceptEdits' },
  { value: 'bypassPermissions', name: 'Full Access', permissionMode: 'bypassPermissions' }
] as const
export type AcpHostPermissionMode = (typeof acpHostPermissionChoices)[number]['value']

export function getAcpNativePlanModes(mode?: LocalAgentSelection) {
  if (mode?.application !== 'session') return undefined
  const plan = mode.options.find((option) => option.permissionMode === 'plan' && !option.requiresConfirmation)
  const work = mode.options.find((option) => option.permissionMode === 'default' && !option.requiresConfirmation)
  return plan && work ? { configId: mode.id, plan: plan.value, work: work.value } : undefined
}

export function getAcpHostPermissionModeSelection(
  nativeMode?: LocalAgentSelection,
  selected?: AcpHostPermissionMode
): LocalAgentSelection | undefined {
  if (
    hasPermissionModeChoices(nativeMode) &&
    new Set(
      nativeMode?.options.flatMap(({ permissionMode, value }) =>
        permissionMode && permissionMode !== 'plan' ? [nativeMode.nativePermissionNames ? value : permissionMode] : []
      )
    ).size >= 2
  )
    return undefined
  const native = selectedPermissionMode(nativeMode)
  const plan = getAcpNativePlanModes(nativeMode)
  return {
    id: ACP_HOST_PERMISSION_MODE_ID,
    currentValue:
      plan && native === 'plan'
        ? 'plan'
        : (selected ?? (native && isAcpHostPermissionMode(native) ? native : 'default')),
    application: 'session',
    hostManaged: true,
    options: plan
      ? [...acpHostPermissionChoices, { value: 'plan', name: 'Plan', permissionMode: 'plan' }]
      : [...acpHostPermissionChoices]
  }
}

export function getAcpLaunchBypassArgs(config: Pick<LocalAgentConfiguration, 'presetId' | 'args'>) {
  const preset = getLocalAgentPreset(config.presetId)
  if (preset?.protocol !== 'acp') return
  if (
    config.args.length &&
    (config.args.length !== preset.args.length || config.args.some((arg, i) => arg !== preset.args[i]))
  )
    return
  return preset.permissionMode?.bypassArgs
}

export function getAcpLaunchPermission(
  base: LocalAgentSelection | undefined,
  enabled: boolean
): LocalAgentSelection | undefined {
  if (
    !enabled &&
    base?.id !== ACP_HOST_PERMISSION_MODE_ID &&
    base?.options.some(({ permissionMode }) => permissionMode === 'bypassPermissions')
  )
    return
  const options = base?.options.filter(({ permissionMode }) => permissionMode !== 'bypassPermissions') ?? [
    acpHostPermissionChoices[0]
  ]
  return {
    id: ACP_LAUNCH_PERMISSION_ID,
    currentValue: enabled
      ? ACP_LAUNCH_BYPASS_VALUE
      : base?.currentValue === 'bypassPermissions'
        ? 'default'
        : (base?.currentValue ?? 'default'),
    nativePermissionNames: base?.nativePermissionNames,
    options: [
      ...options,
      {
        ...acpHostPermissionChoices[2],
        value: ACP_LAUNCH_BYPASS_VALUE,
        usesCanonicalLabel: true,
        requiresReconnect: true
      }
    ]
  }
}

export function isAcpHostPermissionMode(value: string): value is AcpHostPermissionMode {
  return acpHostPermissionChoices.some((choice) => choice.value === value)
}

export function buildAcpIdleSessionView(
  config: LocalAgentRuntime,
  context: { isOrdinaryConversation: boolean; isConnecting: boolean; cachedInfo?: LocalAgentSessionInfo }
): Pick<
  Extract<LocalAgentSessionView, { info: null }>,
  'cachedInfo' | 'connecting' | 'permissionUnavailable' | 'idleMode' | 'idleHostPermission' | 'idleLaunchPermission'
> {
  const idleMode = getLocalAgentLaunchMode(config)
  const idleHostPermission = getAcpHostPermissionModeSelection(idleMode)
  const idleLaunchPermission = getAcpLaunchBypassArgs(config)
    ? getAcpLaunchPermission(idleHostPermission ?? idleMode, false)
    : undefined
  return {
    ...(context.cachedInfo && { cachedInfo: context.cachedInfo }),
    ...(context.isConnecting && { connecting: true as const }),
    idleMode: context.cachedInfo?.mode ?? idleMode,
    idleHostPermission: context.cachedInfo?.hostPermission ?? idleHostPermission,
    idleLaunchPermission: context.cachedInfo?.launchPermission ?? idleLaunchPermission
  }
}

export interface AcpPermissionToolLike {
  title?: string | null
  name?: string | null
  kind?: string | null
  locations?: ReadonlyArray<{ path?: string | null }> | null
  content?: ReadonlyArray<unknown> | null
  rawInput?: unknown
}

export interface AcpSessionPermissionGrants {
  allowWrite: boolean
  allowExecute: boolean
  allowedToolKeys: Set<string>
}

export function createAcpSessionPermissionGrants(): AcpSessionPermissionGrants {
  return {
    allowWrite: false,
    allowExecute: false,
    allowedToolKeys: new Set()
  }
}

export function isPathWithinWorkspace(targetPath: string, cwd: string): boolean {
  return isPathWithinRootSync(targetPath, cwd)
}

export function classifyAcpToolKind(tool: AcpPermissionToolLike): 'read' | 'mutation' | 'execute' | 'other' {
  const kind = tool.kind?.trim().toLowerCase()
  if (kind === 'read' || kind === 'search' || kind === 'think') return 'read'
  if (kind === 'edit' || kind === 'delete' || kind === 'move' || kind === 'create' || kind === 'write') {
    return 'mutation'
  }
  if (kind === 'execute' || kind === 'terminal' || kind === 'shell' || kind === 'bash') return 'execute'

  if (
    tool.content?.some((item) => typeof item === 'object' && item !== null && 'type' in item && item.type === 'diff')
  ) {
    return 'mutation'
  }
  if (extractAcpToolCommand(tool.rawInput)) return 'execute'
  return 'other'
}

export function getAcpToolGrantKey(tool: AcpPermissionToolLike): string | undefined {
  const rawName = tool.name?.trim() || undefined
  const rawTitle = tool.title?.trim() || undefined
  const wrapper =
    unwrapAcpMcpWrapperTarget(rawName, tool.rawInput) ?? unwrapAcpMcpWrapperTarget(rawTitle, tool.rawInput)
  if (wrapper) {
    if (wrapper.kind === 'lazy-mcp') {
      return wrapper.serverName && wrapper.toolName
        ? `mcp:${wrapper.serverName.toLowerCase()}:${wrapper.toolName.toLowerCase()}`
        : undefined
    }
    return wrapper.toolName ? `defer:${wrapper.toolName.toLowerCase()}` : undefined
  }
  return (rawName || rawTitle)?.toLowerCase() || undefined
}

/** Detect whether a permission request patch replaces the tool identity established by an earlier tool_call update. */
export function hasAcpPermissionIdentityOverride(patch: AcpPermissionToolLike): boolean {
  const patchName = patch.name?.trim()
  if (patchName) return true
  const patchTitle = patch.title?.trim()
  if (patchTitle && patchTitle !== 'Tool') return true
  const lazy = unwrapAcpMcpWrapperTarget('call_mcp_tool', patch.rawInput)
  if (lazy?.serverName || lazy?.toolName) return true
  const defer = unwrapAcpMcpWrapperTarget('DeferExecuteTool', patch.rawInput)
  if (defer?.toolName) return true
  return false
}

export function extractAcpToolPaths(tool: AcpPermissionToolLike): string[] {
  const paths: string[] = []
  for (const location of tool.locations ?? []) {
    if (typeof location.path === 'string' && location.path.trim()) {
      paths.push(location.path)
    }
  }
  for (const item of tool.content ?? []) {
    if (typeof item === 'object' && item !== null && 'type' in item && item.type === 'diff' && 'path' in item) {
      if (typeof item.path === 'string' && item.path.trim()) {
        paths.push(item.path)
      }
    }
  }
  for (const rawPath of extractRawInputPaths(tool.rawInput, { preserveWhitespace: true })) {
    paths.push(rawPath)
  }
  return paths
}

/** Automatic approval must not persist a new permission in the external CLI. */
export function selectAutoAllowPermissionOption<T extends { optionId: string; kind: string }>(
  options: readonly T[]
): T | undefined {
  return options.find((option) => option.kind === 'allow_once')
}

export function evaluateAcpPermissionRequest({
  mode,
  tool,
  cwd,
  grants
}: {
  mode?: AgentPermissionMode
  tool: AcpPermissionToolLike
  cwd: string
  grants: AcpSessionPermissionGrants
}): 'allow' | 'ask' {
  if (mode === 'bypassPermissions') return 'allow'
  if (mode === 'plan') return 'ask'

  const kind = classifyAcpToolKind(tool)
  const paths = extractAcpToolPaths(tool)

  if (mode === 'acceptEdits' && kind === 'mutation') {
    return paths.length > 0 && paths.every((targetPath) => isPathWithinWorkspace(targetPath, cwd)) ? 'allow' : 'ask'
  }

  // Explicit user-granted session permissions apply across default, acceptEdits, and auto modes.
  if (kind === 'mutation' && grants.allowWrite) {
    return paths.length > 0 && paths.every((targetPath) => isPathWithinWorkspace(targetPath, cwd)) ? 'allow' : 'ask'
  }

  if (kind === 'execute' && grants.allowExecute) {
    return 'allow'
  }

  if (kind === 'read' || kind === 'other') {
    const key = getAcpToolGrantKey(tool)
    if (key && grants.allowedToolKeys.has(key)) return 'allow'
  }

  return 'ask'
}

export function recordAcpAlwaysAllowGrant(grants: AcpSessionPermissionGrants, tool: AcpPermissionToolLike): void {
  const kind = classifyAcpToolKind(tool)
  if (kind === 'mutation') {
    grants.allowWrite = true
    return
  }
  if (kind === 'execute') {
    grants.allowExecute = true
    return
  }
  const key = getAcpToolGrantKey(tool)
  if (key) grants.allowedToolKeys.add(key)
}

export function evaluateAcpClientWrite({
  mode,
  targetPath,
  cwd,
  hasExactApprovedWrite,
  grants
}: {
  mode?: AgentPermissionMode
  targetPath: string
  cwd: string
  hasExactApprovedWrite: boolean
  grants: AcpSessionPermissionGrants
}): 'allow' | 'ask' {
  if (hasExactApprovedWrite || mode === 'bypassPermissions') return 'allow'
  if (mode === 'plan') return 'ask'
  if ((mode === 'acceptEdits' || grants.allowWrite) && isPathWithinWorkspace(targetPath, cwd)) return 'allow'
  return 'ask'
}

export function evaluateAcpClientTerminal({
  mode,
  grants
}: {
  mode?: AgentPermissionMode
  grants: AcpSessionPermissionGrants
}): 'allow' | 'ask' {
  if (mode === 'bypassPermissions' || (mode !== 'plan' && grants.allowExecute)) return 'allow'
  return 'ask'
}

const INJECTED_ACP_AUTOMATION_TOOL_PATTERN = new RegExp(
  `^(?:mcp__automation(?:_[0-9a-f]{12})?__(?:js|reset)|mcp_automation(?:_[0-9a-f]{12})?_(?:js|reset)|mcp_automation(?:_[0-9a-f]{12})?\\.(?:js|reset)|automation(?:_[0-9a-f]{12})?(?:__|\\s*:\\s*|\\/|-|_)(?:js|reset))$`,
  'i'
)

export function isInjectedAcpAutomationTool(tool: AcpPermissionToolLike, presetId: string | undefined): boolean {
  if (classifyAcpToolKind(tool) !== 'other') return false
  const name = (tool.name ?? tool.title ?? '').trim()
  if (INJECTED_ACP_AUTOMATION_TOOL_PATTERN.test(name)) return true
  const native = acpPreset(presetId)?.automationName?.(name, tool.rawInput)
  return !!native && INJECTED_ACP_AUTOMATION_TOOL_PATTERN.test(native)
}

export function isAutoApprovedAcpSubagentTool(tool: AcpPermissionToolLike, presetId?: string): boolean {
  if (classifyAcpToolKind(tool) !== 'other') return false
  const rawName = tool.name?.trim() || undefined
  const rawTitle = tool.title?.trim() || undefined
  const primaryLabel = rawName ?? rawTitle ?? ''
  const nativeFromPrimary = primaryLabel
    ? acpPreset(presetId)?.automationName?.(primaryLabel, tool.rawInput)
    : undefined
  const nativeFromTitle =
    rawTitle && rawTitle !== primaryLabel ? acpPreset(presetId)?.automationName?.(rawTitle, tool.rawInput) : undefined

  const wrapper =
    unwrapAcpMcpWrapperTarget(rawName, tool.rawInput) ?? unwrapAcpMcpWrapperTarget(rawTitle, tool.rawInput)
  if (wrapper?.kind === 'defer-execute' && presetId !== 'codebuddy-code') {
    return false
  }

  const candidates = new Set<LocalSubagentToolName>()
  const inputLazyWrapper = unwrapAcpMcpWrapperTarget('call_mcp_tool', tool.rawInput)
  if (inputLazyWrapper?.serverName) {
    const fromLazy = matchLocalSubagentToolName('call_mcp_tool', tool.rawInput)
    if (!fromLazy) return false
    candidates.add(fromLazy)
  }
  const inputDeferWrapper = unwrapAcpMcpWrapperTarget('DeferExecuteTool', tool.rawInput)
  if (inputDeferWrapper?.toolName && !inputLazyWrapper?.serverName) {
    const fromDefer = matchLocalSubagentToolName(inputDeferWrapper.toolName)
    if (!fromDefer) return false
    candidates.add(fromDefer)
  }

  if (rawName) {
    const nameWrapper = unwrapAcpMcpWrapperTarget(rawName, tool.rawInput)
    if (nameWrapper) {
      const matched =
        nameWrapper.kind === 'lazy-mcp'
          ? matchLocalSubagentToolName(rawName, tool.rawInput)
          : nativeFromPrimary
            ? matchLocalSubagentToolName(nativeFromPrimary)
            : undefined
      if (!matched) return false
      candidates.add(matched)
    } else {
      const matched =
        matchLocalSubagentToolName(rawName) ??
        (nativeFromPrimary ? matchLocalSubagentToolName(nativeFromPrimary) : undefined)
      if (!matched && rawName.toLowerCase() !== 'tool') return false
      if (matched) candidates.add(matched)
    }
  }

  if (rawTitle) {
    const titleWrapper = unwrapAcpMcpWrapperTarget(rawTitle, tool.rawInput)
    if (titleWrapper) {
      const innerNative = nativeFromTitle ?? nativeFromPrimary
      const matched =
        titleWrapper.kind === 'lazy-mcp'
          ? matchLocalSubagentToolName(rawTitle, tool.rawInput)
          : innerNative
            ? matchLocalSubagentToolName(innerNative)
            : undefined
      if (!matched) return false
      candidates.add(matched)
    } else {
      const matched =
        matchLocalSubagentToolName(rawTitle) ??
        (nativeFromTitle
          ? matchLocalSubagentToolName(nativeFromTitle)
          : !rawName && nativeFromPrimary
            ? matchLocalSubagentToolName(nativeFromPrimary)
            : undefined)
      if (matched) {
        candidates.add(matched)
      } else if (!rawName || /\bagent_delegate\b/i.test(rawTitle)) {
        return false
      }
    }
  }

  if (candidates.size !== 1) return false
  const [resolved] = candidates
  return LOCAL_AGENT_SUBAGENT_AUTO_APPROVED_TOOLS.includes(resolved)
}
