import fs from 'node:fs'
import path from 'node:path'

import {
  extractAcpToolCommand,
  extractAcpToolPaths as extractRawInputPaths
} from '@cherrystudio/agent-runtime-acp/tools'
import { hasPermissionModeChoices, selectedPermissionMode } from '@cherrystudio/agent-runtime/cli'
import {
  LOCAL_AGENT_SUBAGENT_AUTO_APPROVED_TOOLS,
  matchLocalSubagentToolName
} from '@shared/ai/agentSubagentDelegation'
import {
  getLocalAgentLaunchMode,
  getLocalAgentPreset,
  type LocalAgentConfiguration,
  type LocalAgentRuntime,
  type LocalAgentSelection,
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
  context: { isOrdinaryConversation: boolean; isConnecting: boolean }
): Pick<
  Extract<LocalAgentSessionView, { info: null }>,
  'connecting' | 'permissionUnavailable' | 'idleMode' | 'idleHostPermission' | 'idleLaunchPermission'
> {
  if (context.isOrdinaryConversation) {
    return {
      permissionUnavailable: true,
      ...(context.isConnecting && { connecting: true as const })
    }
  }
  const idleMode = getLocalAgentLaunchMode(config)
  const idleHostPermission = getAcpHostPermissionModeSelection(idleMode)
  const idleLaunchPermission = getAcpLaunchBypassArgs(config)
    ? getAcpLaunchPermission(idleHostPermission ?? idleMode, false)
    : undefined
  return {
    ...(context.isConnecting && { connecting: true as const }),
    idleMode,
    idleHostPermission,
    idleLaunchPermission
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

/**
 * Symlink-aware containment check (walks missing suffix up to the deepest existing ancestor).
 * Fails closed on dangling symlinks or filesystem errors.
 */
function canonicalPathForContainment(candidatePath: string): string | undefined {
  let current = path.resolve(candidatePath)
  const missingSuffix: string[] = []

  while (true) {
    try {
      return path.resolve(fs.realpathSync.native(current), ...missingSuffix)
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') {
        return undefined
      }
    }

    try {
      fs.lstatSync(current)
      return undefined
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') {
        return undefined
      }
    }

    const parent = path.dirname(current)
    if (parent === current) return undefined
    missingSuffix.unshift(path.basename(current))
    current = parent
  }
}

const AMBIGUOUS_HOME_PATH_PATTERN = /^~(?:$|[\\/]|[^\\/]+[\\/])/
const URI_SCHEME_PATH_PATTERN = /^(?:file:|[a-zA-Z][a-zA-Z0-9+.-]*:\/\/)/i
const WINDOWS_DRIVE_RELATIVE_PATH_PATTERN = /^[a-zA-Z]:(?![\\/])/

export function isPathWithinWorkspace(targetPath: string, cwd: string): boolean {
  if (!targetPath || !cwd || targetPath !== targetPath.trim() || cwd !== cwd.trim()) return false
  if (
    AMBIGUOUS_HOME_PATH_PATTERN.test(targetPath) ||
    URI_SCHEME_PATH_PATTERN.test(targetPath) ||
    (process.platform === 'win32' && WINDOWS_DRIVE_RELATIVE_PATH_PATTERN.test(targetPath))
  ) {
    return false
  }

  const resolvedCwd = path.resolve(cwd)
  const resolvedTarget = path.resolve(resolvedCwd, targetPath)
  const canonicalCwd = canonicalPathForContainment(resolvedCwd)
  const canonicalTarget = canonicalPathForContainment(resolvedTarget)
  if (!canonicalCwd || !canonicalTarget) return false

  const relative = path.relative(canonicalCwd, canonicalTarget)
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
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
  return (tool.name || tool.title)?.trim().toLowerCase() || undefined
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

const INJECTED_ACP_AUTOMATION_TOOL_PATTERN =
  /^(?:mcp__automation__(?:js|reset)|mcp_automation\.(?:js|reset)|automation(?:__|\s*:\s*|\/|-|_)(?:js|reset))$/i

export function isInjectedAcpAutomationTool(tool: AcpPermissionToolLike, presetId: string | undefined): boolean {
  if (classifyAcpToolKind(tool) !== 'other') return false
  const name = (tool.name ?? tool.title ?? '').trim()
  if (INJECTED_ACP_AUTOMATION_TOOL_PATTERN.test(name)) return true
  const native = acpPreset(presetId)?.automationName?.(name, tool.rawInput)
  return !!native && INJECTED_ACP_AUTOMATION_TOOL_PATTERN.test(native)
}

export function isAutoApprovedAcpSubagentTool(tool: AcpPermissionToolLike): boolean {
  if (classifyAcpToolKind(tool) !== 'other') return false
  const matched =
    matchLocalSubagentToolName(tool.name ?? undefined) ?? matchLocalSubagentToolName(tool.title ?? undefined)
  return Boolean(matched && LOCAL_AGENT_SUBAGENT_AUTO_APPROVED_TOOLS.includes(matched))
}
