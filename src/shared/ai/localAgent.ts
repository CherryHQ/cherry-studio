import * as z from 'zod'

import type { RuntimeEffortControl, RuntimeModelOption } from '@cherrystudio/agent-runtime'
import type { PermissionModeApplication, PermissionModeChoice } from '@cherrystudio/agent-runtime/cli'
import { type AgentEntity, type AgentPermissionMode } from '@shared/data/api/schemas/agents'
import {
  getLocalAgentPreset,
  LOCAL_AGENT_PRESETS,
  type LocalAgentPreset,
  type LocalAgentProtocol,
  type LocalCliAgentPreset,
  type LocalRuntimeCapabilities
} from '@shared/data/presets/localAgents'
import { ModelSchema, UniqueModelIdSchema } from '@shared/data/types/model'

export const LocalAgentBrowserControlModeSchema = z.enum(['inherit', 'readonly', 'disabled'])
export type LocalAgentBrowserControlMode = z.infer<typeof LocalAgentBrowserControlModeSchema>

export {
  getLocalAgentCliToolId,
  getLocalAgentPreset,
  LOCAL_AGENT_PRESETS,
  LocalRuntimeCapabilitiesSchema,
  LocalRuntimeModelPickerCapabilitiesSchema,
  type LocalAgentPreset,
  type LocalAgentProtocol,
  type LocalCliAgentPreset,
  type LocalRuntimeCapabilities
} from '@shared/data/presets/localAgents'

export function isSelectableAgent(agent: Pick<AgentEntity, 'type' | 'localRuntime'>): boolean {
  if (agent.type !== 'local') return true
  const runtime = agent.localRuntime
  return (
    !!runtime?.enabled && (!runtime.presetId || LOCAL_AGENT_PRESETS.some((preset) => preset.id === runtime.presetId))
  )
}

export type LocalAgentIdentityLike = {
  type?: AgentEntity['type']
  configuration?: Pick<NonNullable<AgentEntity['configuration']>, 'local_profile'> | null
  localRuntime?: unknown
}

/** True for user-created Agent profiles backed by a shared local runtime provider. */
export function isCustomLocalAgent(agent: LocalAgentIdentityLike | null | undefined): boolean {
  return (agent?.type === 'local' || Boolean(agent?.localRuntime)) && agent?.configuration?.local_profile === true
}

/** True for the built-in singleton entry representing a local CLI/runtime itself. */
export function isBaseLocalAgent(agent: LocalAgentIdentityLike | null | undefined): boolean {
  return (agent?.type === 'local' || Boolean(agent?.localRuntime)) && agent?.configuration?.local_profile !== true
}

/** Locate the base runtime Agent entry that owns a local runtime binding (by providerId, falling back to presetId). */
export function resolveBaseLocalRuntimeAgent<
  T extends LocalAgentIdentityLike & {
    id: string
    localRuntime?: { providerId?: string; presetId?: string } | null
  }
>(agents: readonly T[], localRuntime: { providerId?: string; presetId?: string } | null | undefined): T | undefined {
  if (!localRuntime) return undefined
  if (localRuntime.providerId) {
    const byProvider = agents.find(
      (candidate) => isBaseLocalAgent(candidate) && candidate.localRuntime?.providerId === localRuntime.providerId
    )
    if (byProvider) return byProvider
  }
  if (localRuntime.presetId) {
    return agents.find(
      (candidate) => isBaseLocalAgent(candidate) && candidate.localRuntime?.presetId === localRuntime.presetId
    )
  }
  return undefined
}

export function getLocalAgentPresetByCliTool(tool: string): LocalAgentPreset | undefined {
  return LOCAL_AGENT_PRESETS.find(
    (preset) =>
      preset.id === tool ||
      ('legacyCliId' in preset && preset.legacyCliId === tool) ||
      preset.modelConfig?.tool === tool
  )
}

export function usesPresetAcpLaunch(config: Pick<LocalAgentConfiguration, 'presetId' | 'executableOverride' | 'args'>) {
  const preset = getLocalAgentPreset(config.presetId)
  return (
    preset?.protocol === 'acp' &&
    config.executableOverride === undefined &&
    (config.args.length === 0 ||
      (config.args.length === preset.args.length && config.args.every((arg, i) => arg === preset.args[i])))
  )
}

export function getLocalAgentProtocol(presetId: string | undefined): LocalAgentProtocol {
  if (presetId === undefined) return 'acp'
  const preset = getLocalAgentPreset(presetId)
  if (!preset) throw new Error('Invalid local agent preset')
  return preset.protocol
}

export function isAcpLocalAgentProtocol(presetId: string | undefined): boolean {
  return getLocalAgentProtocol(presetId) === 'acp'
}

export function getLocalRuntimeCapabilities(presetId: string | undefined): LocalRuntimeCapabilities {
  const preset = getLocalAgentPreset(presetId)
  const protocol = getLocalAgentProtocol(presetId)
  const acpOrCursor = protocol === 'acp' || protocol === 'cursor'
  return {
    supportsSessionRestoreCheck: preset?.supportsSessionRestoreCheck ?? acpOrCursor,
    ...(preset?.requiresActiveModelForSubscriptionUsage !== undefined
      ? { requiresActiveModelForSubscriptionUsage: preset.requiresActiveModelForSubscriptionUsage }
      : {}),
    ...(preset?.modelPicker !== undefined ? { modelPicker: preset.modelPicker } : {})
  }
}

export function supportsPresetSubscriptionUsage(
  config: Pick<LocalAgentConfiguration, 'presetId' | 'executableOverride' | 'args'>
): boolean {
  return isAcpLocalAgentProtocol(config.presetId) ? usesPresetAcpLaunch(config) : true
}

export const LocalAgentConfigurationSchema = z.strictObject({
  presetId: z.enum(LOCAL_AGENT_PRESETS.map(({ id }) => id)).optional(),
  enabled: z.boolean().default(false),
  executableOverride: z.string().trim().min(1).optional(),
  args: z.array(z.string()).default([]),
  env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string()).default({}),
  nativeModel: z.string().min(1).optional(),
  sourceModelId: UniqueModelIdSchema.optional(),
  sourceModelViaGateway: z.boolean().optional(),
  browserControl: LocalAgentBrowserControlModeSchema.optional()
})
export type LocalAgentConfiguration = z.infer<typeof LocalAgentConfigurationSchema>

export const LocalAgentModelSelectionSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('native-default') }),
  z.strictObject({ kind: z.literal('native'), modelId: z.string().min(1) }),
  z.strictObject({ kind: z.literal('cherry'), modelId: UniqueModelIdSchema })
])
export type LocalAgentModelSelection = z.infer<typeof LocalAgentModelSelectionSchema>

export function getLocalAgentModelSelection(config: LocalAgentConfiguration): LocalAgentModelSelection {
  if (config.sourceModelViaGateway && config.sourceModelId) return { kind: 'cherry', modelId: config.sourceModelId }
  if (config.nativeModel) return { kind: 'native', modelId: config.nativeModel }
  return { kind: 'native-default' }
}

export function localAgentModelConfig(selection: LocalAgentModelSelection) {
  return {
    nativeModel: selection.kind === 'native' ? selection.modelId : undefined,
    sourceModelId: selection.kind === 'cherry' ? selection.modelId : undefined,
    sourceModelViaGateway: selection.kind === 'cherry' ? true : undefined
  }
}

export const LocalAgentAccountSchema = z.strictObject({
  methodId: z.string().min(1),
  service: z.string().min(1).optional(),
  region: z.string().min(1).optional(),
  accountId: z.string().min(1).optional(),
  profileRef: z.string().min(1).optional()
})
export type LocalAgentAccount = z.infer<typeof LocalAgentAccountSchema>

export const LocalAgentRuntimeSchema = LocalAgentConfigurationSchema.extend({
  enabled: LocalAgentConfigurationSchema.shape.enabled.removeDefault(),
  args: LocalAgentConfigurationSchema.shape.args.removeDefault(),
  env: LocalAgentConfigurationSchema.shape.env.removeDefault(),
  providerId: z.string(),
  providerCatalogFingerprint: z.string().optional(),
  account: LocalAgentAccountSchema.optional()
})
export type LocalAgentRuntime = z.infer<typeof LocalAgentRuntimeSchema>

export const StoredLocalAgentConfigurationSchema = LocalAgentConfigurationSchema.refine(
  ({ presetId, executableOverride }) => presetId !== undefined || executableOverride !== undefined,
  { path: ['executableOverride'], error: 'A custom ACP agent requires an executable' }
)

/** Custom third-party executables default to opt-in (`disabled`); built-in presets inherit Browser settings. */
export function resolveLocalAgentBrowserControl(
  config: Pick<LocalAgentConfiguration, 'presetId' | 'browserControl'>
): LocalAgentBrowserControlMode {
  return config.browserControl ?? (config.presetId === undefined ? 'disabled' : 'inherit')
}

export const LocalAgentLaunchSettingsSchema = LocalAgentConfigurationSchema.pick({
  executableOverride: true,
  args: true,
  env: true
})
export type LocalAgentLaunchSettings = z.infer<typeof LocalAgentLaunchSettingsSchema>

export const LOCAL_CLI_AGENT_PRESETS = LOCAL_AGENT_PRESETS.filter((preset) => preset.protocol !== 'cursor')

export const localCliPresetById: ReadonlyMap<string, LocalCliAgentPreset> = new Map(
  LOCAL_CLI_AGENT_PRESETS.map((preset) => [preset.id, preset])
)

const placeholderTitles = LOCAL_CLI_AGENT_PRESETS.flatMap(({ id, placeholderTitle }) =>
  placeholderTitle ? [{ id, pattern: placeholderTitle }] : []
)

/** Resolve the owner only for a matching native title, including when it requires an archive lookup. */
export function isLocalAgentPlaceholderTitle(
  title: string | null | undefined,
  presetId: () => string | undefined
): boolean {
  return !!title && placeholderTitles.some(({ id, pattern }) => pattern.test(title.trim()) && id === presetId())
}

export interface LocalAgentDetection {
  presetId: string
  source: string
  uncertain?: true
  path?: string
  incompatiblePath?: string
  version?: string
  terminalPath?: string
  missingChatExecutable?: string
}

export const LocalAgentAuthMethodSchema = z.object({
  id: z.string(),
  name: z.string(),
  type: z.enum(['agent', 'terminal']).default('agent'),
  legacy: z.literal(true).optional(),
  description: z.string().optional(),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional()
})
export type LocalAgentAuthMethod = z.infer<typeof LocalAgentAuthMethodSchema>

export const LocalAgentModelCatalogSchema = z.object({
  subscriptionUsage: z.literal(true).optional(),
  logout: z.literal(true).optional(),
  authMethods: z.array(LocalAgentAuthMethodSchema).optional(),
  models: z.array(
    z.object({
      id: z.string().min(1),
      name: z.string(),
      resolvedModel: z.string().min(1).optional(),
      description: z.string().optional(),
      _meta: z.record(z.string(), z.unknown()).optional(),
      registryModel: ModelSchema.pick({ capabilities: true, inputModalities: true })
        .extend({ id: z.string() })
        .optional(),
      effort: z
        .object({
          id: z.string().min(1).optional(),
          options: z.array(z.object({ value: z.string(), name: z.string(), description: z.string().optional() })),
          defaultValue: z.string().optional()
        })
        .optional()
    }) satisfies z.ZodType<RuntimeModelOption>
  ),
  activeModel: z.object({ id: z.string(), name: z.string().optional() }).optional()
})
export type LocalAgentModelCatalog = z.infer<typeof LocalAgentModelCatalogSchema>

export const LocalAgentProtocolInfoSchema = z.object({
  protocolVersion: z.number(),
  agent: z.object({ name: z.string(), version: z.string(), title: z.string().optional() }).optional(),
  capabilities: z.record(z.string(), z.unknown()),
  authMethods: z.array(LocalAgentAuthMethodSchema).optional(),
  verified: z.array(z.enum(['handshake', 'session', 'prompt']))
})
export type LocalAgentProtocolInfo = z.infer<typeof LocalAgentProtocolInfoSchema>

export const LocalAgentTerminalLoginSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('default') }),
  z.strictObject({ kind: z.literal('provider'), provider: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/) }),
  z.strictObject({ kind: z.literal('terminal-method'), methodId: z.string().min(1) }),
  z.strictObject({ kind: z.literal('cli-option'), optionId: z.string().min(1) })
])
export type LocalAgentTerminalLogin = z.infer<typeof LocalAgentTerminalLoginSchema>

export interface LocalAgentSelection {
  id: string
  currentValue: string
  application?: PermissionModeApplication
  nativePermissionNames?: true
  hostManaged?: true
  options: Array<
    PermissionModeChoice & {
      description?: string
      usesCanonicalLabel?: true
      requiresReconnect?: true
    }
  >
}

export function getLocalAgentLaunchMode(
  config: Pick<LocalAgentConfiguration, 'presetId' | 'env'>
): LocalAgentSelection | undefined {
  const preset = getLocalAgentPreset(config.presetId)
  const catalog = preset?.modeForLaunch?.(config.env) ?? preset?.defaultMode
  return catalog && { ...catalog, options: [...catalog.options] }
}

export function getLocalPermissionChoice(mode: LocalAgentSelection | undefined, permission: AgentPermissionMode) {
  return mode?.options.find(
    ({ permissionMode, requiresConfirmation }) => permissionMode === permission && !requiresConfirmation
  )
}

export function getLocalSessionPermission(info?: LocalAgentSessionInfo) {
  return info?.launchPermission ?? info?.hostPermission ?? info?.mode
}

export interface LocalAgentSessionOverrides {
  thoughtLevel?: { configId: string; value: string; modelId?: string }
  configOptions?: Record<string, string | boolean>
  updatedAt: number
}

export interface LocalAgentNotice {
  severity: 'info' | 'warning' | 'error'
  title: string
  description?: string
}

export type LocalAgentConfigChoice = PermissionModeChoice & { description?: string | null }

export type LocalAgentConfigOption = {
  /** The option is valid only while its native session is connected. */
  liveOnly?: true
  id: string
  name: string
  description?: string | null
  category?: string | null
  role?: 'mode' | 'reasoning' | 'security'
  application?: PermissionModeApplication
} & (
  | { type: 'boolean'; currentValue: boolean; confirmationValue?: boolean }
  | {
      type: 'select'
      currentValue: string
      options: Array<LocalAgentConfigChoice | { group: string; name: string; options: LocalAgentConfigChoice[] }>
    }
)

export interface LocalAgentSessionInfo extends LocalAgentModelCatalog {
  modelSelection?: 'selectable' | 'current-only' | 'empty' | 'unsupported' | 'sign-in-required'
  configOptions?: LocalAgentConfigOption[]
  mode?: LocalAgentSelection
  hostPermission?: LocalAgentSelection
  launchPermission?: LocalAgentSelection
  thoughtLevel?: RuntimeEffortControl
  protocolInfo?: LocalAgentProtocolInfo
  images: boolean
  audio?: boolean
  resume: boolean
}

export type LocalAgentSessionView = {
  providerId?: string
  presetId?: LocalAgentConfiguration['presetId']
  subscriptionUsage?: true
} & (
  | {
      info: LocalAgentSessionInfo
      cachedInfo?: never
      connecting?: never
      permissionUnavailable?: never
      idleMode?: never
      idleHostPermission?: never
      idleLaunchPermission?: never
    }
  | {
      info: null
      cachedInfo?: LocalAgentSessionInfo
      connecting?: true
      permissionUnavailable?: true
      idleMode?: LocalAgentSelection
      idleHostPermission?: LocalAgentSelection
      idleLaunchPermission?: LocalAgentSelection
    }
)

export const LocalAgentCheckResultSchema = z.object({
  ok: z.boolean(),
  status: z.enum(['ready', 'not-installed', 'authentication-required', 'incompatible', 'failed']),
  error: z.string().optional(),
  protocolInfo: LocalAgentProtocolInfoSchema.optional()
})
export type LocalAgentCheckResult = z.infer<typeof LocalAgentCheckResultSchema>

export const LocalAgentInstallResultSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), reused: z.boolean(), path: z.string() }),
  z.object({
    ok: z.literal(false),
    reason: z.enum([
      'registry',
      'unsupported',
      'missing_runtime',
      'managed_runtime',
      'package_resolution',
      'incompatible_runtime',
      'failed',
      'not_detected',
      'stopping'
    ]),
    manager: z.enum(['npm', 'uv', 'bun']).optional(),
    detail: z.string().optional()
  })
])
export type LocalAgentInstallResult = z.infer<typeof LocalAgentInstallResultSchema>

export const LocalAgentUninstallComponentSchema = z.object({ executable: z.string().min(1), path: z.string().min(1) })
export type LocalAgentUninstallComponent = z.infer<typeof LocalAgentUninstallComponentSchema>

export const LocalAgentUninstallResultSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true) }),
  z.object({
    ok: z.literal(false),
    reason: z.enum(['busy', 'unsupported', 'changed', 'failed', 'partial']),
    detail: z.string().optional(),
    removed: z.array(z.string()).optional(),
    remaining: z.array(z.string()).optional()
  })
])
export type LocalAgentUninstallResult = z.infer<typeof LocalAgentUninstallResultSchema>

export const LocalAgentPlanEntrySchema = z.object({
  id: z.string().optional(),
  content: z.string(),
  priority: z.enum(['high', 'medium', 'low']).optional(),
  status: z.enum(['pending', 'in_progress', 'completed', 'error']),
  activeForm: z.string().optional()
})
export type LocalAgentPlanEntry = z.infer<typeof LocalAgentPlanEntrySchema>

export const LocalAgentPlanSchema = z.object({
  entries: z.array(LocalAgentPlanEntrySchema).optional(),
  markdown: z
    .object({
      content: z.string(),
      path: z.string().optional()
    })
    .optional(),
  removed: z.literal(true).optional()
})
export type LocalAgentPlan = z.infer<typeof LocalAgentPlanSchema>
