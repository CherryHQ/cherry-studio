import type { PermissionModeApplication, RuntimeEffortControl } from '@cherrystudio/agent-runtime'
import {
  isAgentFullAccessMode,
  requiresPermissionConfirmation,
  selectedPermissionMode
} from '@cherrystudio/agent-runtime/cli'
import {
  AGENT_INSTRUCTIONS_MAX_BYTES,
  type AgentLocalRuntimeSummary,
  type AgentPermissionChoice,
  type AgentPermissionControl,
  type RemoteAgentPermissionMode,
  type RemoteAgentType,
  type RemoteLocalAgentProtocol,
  type RemoteLocalModelSelectionStatus,
  type RemoteModelCapability,
  type RemoteModelOption,
  type RemoteModelSummary,
  type RemoteReasoningEffortOption,
  type RemoteServiceTierSelection,
  type RemoteSessionConfigChoice,
  type RemoteSessionConfigOption,
  type RemoteSessionControls,
  type RemoteSessionEffortControl
} from '@cherrystudio/remote-protocol/agent'
import { AGENT_RUNTIME_CAPABILITIES } from '@shared/ai/agentRuntimeCapabilities'
import {
  getLocalAgentPreset,
  getLocalAgentProtocol,
  getLocalRuntimeCapabilities,
  type LocalAgentConfigChoice,
  type LocalAgentConfigOption,
  type LocalAgentModelCatalog,
  type LocalAgentProtocol,
  type LocalAgentRuntime,
  type LocalAgentSelection,
  type LocalAgentSessionInfo
} from '@shared/ai/localAgent'
import { deriveThinkingOptions, getDefaultReasoningEffort } from '@shared/ai/reasoning'
import type { AgentPermissionMode } from '@shared/data/api/schemas/agents'
import { resolveLocalAgentIconId } from '@shared/data/presets/localAgents'
import type { AgentType } from '@shared/data/types/agent'
import {
  type Model,
  type ModelCapability,
  type ServiceTierSelection,
  parseUniqueModelId
} from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import type { ReasoningEffortOption } from '@shared/types/aiSdk'

import { assertNever } from './agentHandlerContext'
import { supportsLocalAgentGatewayModels } from './localAgentModels'

const SESSION_CONTROLS_MAX_BYTES = 6_144
const MAX_CONFIG_OPTIONS = 16
const MAX_CONFIG_CHOICES = 32
const MAX_EFFORT_OPTIONS = 32
const MAX_CAPABILITIES = 32

const utf8Encoder = new TextEncoder()

export function wireText(raw: string, maxLength: number): string {
  return raw
    .slice(0, maxLength)
    .replace(/[\uD800-\uDBFF]$/, '')
    .toWellFormed()
    .trim()
}

export function wireLabelText(raw: string, fallback: string, maxLength: number): string {
  return wireText(raw, maxLength) || wireText(fallback, maxLength)
}

export function truncateUtf8(
  raw: string,
  maxBytes = AGENT_INSTRUCTIONS_MAX_BYTES
): { text: string; truncated: boolean } {
  const wellFormed = raw.toWellFormed()
  if (utf8Encoder.encode(wellFormed).length <= maxBytes) {
    return { text: wellFormed, truncated: false }
  }
  let end = 0
  let bytes = 0
  for (const ch of wellFormed) {
    const chBytes = utf8Encoder.encode(ch).length
    if (bytes + chBytes > maxBytes) break
    bytes += chBytes
    end += ch.length
  }
  return { text: wellFormed.slice(0, end), truncated: true }
}

const AGENT_TYPE_MAP = {
  'claude-code': 'claude-code',
  'pi-durable': 'pi-durable',
  local: 'local'
} as const satisfies Record<AgentType, RemoteAgentType>

export function mapAgentType(type: AgentType): RemoteAgentType {
  return AGENT_TYPE_MAP[type]
}

const PERMISSION_MODE_MAP = {
  default: 'default',
  acceptEdits: 'acceptEdits',
  bypassPermissions: 'bypassPermissions',
  plan: 'plan',
  auto: 'auto'
} as const satisfies Record<AgentPermissionMode, RemoteAgentPermissionMode>

export function mapPermissionMode(mode: AgentPermissionMode): RemoteAgentPermissionMode {
  return PERMISSION_MODE_MAP[mode]
}

const PERMISSION_MODE_LABELS = {
  default: 'Default',
  acceptEdits: 'Accept Edits',
  bypassPermissions: 'Full Access',
  plan: 'Plan',
  auto: 'Auto'
} as const satisfies Record<AgentPermissionMode, string>

const REASONING_EFFORT_MAP = {
  default: 'default',
  none: 'none',
  minimal: 'minimal',
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  max: 'max',
  ultra: 'ultra',
  auto: 'auto'
} as const satisfies Record<ReasoningEffortOption, RemoteReasoningEffortOption>

export function mapReasoningEffort(effort: ReasoningEffortOption): RemoteReasoningEffortOption {
  return REASONING_EFFORT_MAP[effort]
}

const SERVICE_TIER_MAP = {
  standard: 'standard',
  auto: 'auto',
  fast: 'fast',
  flex: 'flex'
} as const satisfies Record<ServiceTierSelection, RemoteServiceTierSelection>

export function mapServiceTier(tier: ServiceTierSelection): RemoteServiceTierSelection {
  return SERVICE_TIER_MAP[tier]
}

const LOCAL_PROTOCOL_MAP = {
  acp: 'acp',
  claude: 'claude',
  codex: 'codex',
  cursor: 'cursor'
} as const satisfies Record<LocalAgentProtocol, RemoteLocalAgentProtocol>

export function mapLocalProtocol(protocol: LocalAgentProtocol): RemoteLocalAgentProtocol {
  return LOCAL_PROTOCOL_MAP[protocol]
}

const LOCAL_MODEL_SELECTION_MAP = {
  selectable: 'selectable',
  'current-only': 'current-only',
  empty: 'empty',
  unsupported: 'unsupported',
  'sign-in-required': 'sign-in-required'
} as const satisfies Record<NonNullable<LocalAgentSessionInfo['modelSelection']>, RemoteLocalModelSelectionStatus>

export function mapLocalModelSelectionStatus(
  status: NonNullable<LocalAgentSessionInfo['modelSelection']>
): RemoteLocalModelSelectionStatus {
  return LOCAL_MODEL_SELECTION_MAP[status]
}

const MODEL_CAPABILITY_MAP = {
  'function-call': 'function-call',
  reasoning: 'reasoning',
  'image-recognition': 'image-recognition',
  'image-generation': 'image-generation',
  'audio-recognition': 'audio-recognition',
  'audio-generation': 'audio-generation',
  embedding: 'embedding',
  rerank: 'rerank',
  'audio-transcript': 'audio-transcript',
  'video-recognition': 'video-recognition',
  'video-generation': 'video-generation',
  'structured-output': 'structured-output',
  'file-input': 'file-input',
  'code-execution': 'code-execution',
  'file-search': 'file-search',
  'computer-use': 'computer-use'
} as const satisfies Record<ModelCapability, RemoteModelCapability>

export function mapModelCapabilities(
  capabilities: readonly ModelCapability[] | undefined
): RemoteModelCapability[] | undefined {
  if (!capabilities?.length) return undefined
  const mapped: RemoteModelCapability[] = []
  const seen = new Set<RemoteModelCapability>()
  for (const cap of capabilities) {
    const remote = MODEL_CAPABILITY_MAP[cap]
    if (!seen.has(remote)) {
      seen.add(remote)
      mapped.push(remote)
      if (mapped.length >= MAX_CAPABILITIES) break
    }
  }
  return mapped.length ? mapped : undefined
}

const CONTROL_APPLICATION_MAP = {
  session: 'session',
  'next-turn': 'next-turn',
  reconnect: 'reconnect'
} as const satisfies Record<PermissionModeApplication, 'session' | 'next-turn' | 'reconnect'>

export function mapControlApplication(application: PermissionModeApplication): 'session' | 'next-turn' | 'reconnect' {
  return CONTROL_APPLICATION_MAP[application]
}

export function resolveProviderIconHint(
  provider: Pick<Provider, 'id' | 'presetProviderId' | 'logo'> | undefined
): string | undefined {
  if (!provider) return undefined
  const raw =
    provider.presetProviderId ??
    (provider.logo?.startsWith('icon:') ? provider.logo.slice(5) : undefined) ??
    provider.id
  const sanitized = wireText(raw, 256)
  return sanitized || undefined
}

export function mapCherryModelIconFields(
  identity: { providerId: string; modelId: string },
  model?: Pick<Model, 'id' | 'presetModelId' | 'apiModelId'>,
  provider?: Pick<Provider, 'id' | 'presetProviderId' | 'logo'>
): Pick<RemoteModelSummary, 'source' | 'iconModelId' | 'providerIconHint'> {
  const rawIconModel =
    model?.presetModelId ?? model?.apiModelId ?? (model ? parseUniqueModelId(model.id).modelId : identity.modelId)
  const iconModelId = wireText(rawIconModel, 2048)
  const providerIconHint = resolveProviderIconHint(provider) ?? wireText(identity.providerId, 256)
  return {
    source: 'cherry',
    ...(iconModelId ? { iconModelId } : {}),
    ...(providerIconHint ? { providerIconHint } : {})
  }
}

export function mapCherryModelOptionMetadata(
  model: Model,
  provider?: Pick<Provider, 'id' | 'presetProviderId' | 'logo'>
): Pick<RemoteModelOption, 'source' | 'iconModelId' | 'providerIconHint' | 'effort' | 'serviceTier' | 'capabilities'> {
  const identity = parseUniqueModelId(model.id)
  const iconFields = mapCherryModelIconFields(identity, model, provider)
  const thinkingOptions = deriveThinkingOptions(model)
  const defaultEffort = thinkingOptions?.length ? getDefaultReasoningEffort(model) : undefined
  const effort: RemoteModelOption['effort'] = thinkingOptions?.length
    ? {
        controlId: 'reasoning_effort',
        options: thinkingOptions.slice(0, MAX_EFFORT_OPTIONS).map((value) => {
          const mapped = mapReasoningEffort(value)
          return { value: mapped, name: mapped }
        }),
        ...(defaultEffort ? { defaultValue: mapReasoningEffort(defaultEffort) } : {})
      }
    : undefined
  const rawServiceTier = model.requestControls?.serviceTier
  const serviceTier: RemoteModelOption['serviceTier'] = rawServiceTier
    ? {
        default: mapServiceTier(rawServiceTier.default),
        options: rawServiceTier.options.map(mapServiceTier)
      }
    : undefined
  const capabilities = mapModelCapabilities(model.capabilities)
  return {
    ...iconFields,
    ...(effort ? { effort } : {}),
    ...(serviceTier ? { serviceTier } : {}),
    ...(capabilities ? { capabilities } : {})
  }
}

export function mapLocalNativeModelIconFields(
  binding: Pick<LocalAgentRuntime, 'presetId'>,
  modelId: string,
  catalogModel?: LocalAgentModelCatalog['models'][number]
): Pick<RemoteModelSummary, 'source' | 'iconModelId' | 'providerIconHint'> {
  const rawIconModel = catalogModel?.registryModel?.id ?? catalogModel?.resolvedModel ?? modelId
  const iconModelId = wireText(rawIconModel, 2048)
  const rawProviderHint = resolveLocalAgentIconId(binding.presetId) ?? binding.presetId
  const providerIconHint = rawProviderHint ? wireText(rawProviderHint, 256) : undefined
  return {
    source: 'local-native',
    ...(iconModelId ? { iconModelId } : {}),
    ...(providerIconHint ? { providerIconHint } : {})
  }
}

export function mapLocalNativeModelOptionMetadata(
  binding: Pick<LocalAgentRuntime, 'presetId'>,
  catalogModel: LocalAgentModelCatalog['models'][number]
): Pick<RemoteModelOption, 'source' | 'iconModelId' | 'providerIconHint' | 'effort' | 'capabilities'> {
  const iconFields = mapLocalNativeModelIconFields(binding, catalogModel.id, catalogModel)
  const effortOptions = catalogModel.effort?.options?.slice(0, MAX_EFFORT_OPTIONS).flatMap((option) => {
    const value = wireText(option.value, 128)
    const name = wireLabelText(option.name, option.value, 256)
    if (!value || !name) return []
    const description = option.description ? wireText(option.description, 1024) : undefined
    return [{ value, name, ...(description ? { description } : {}) }]
  })
  const defaultValue = catalogModel.effort?.defaultValue ? wireText(catalogModel.effort.defaultValue, 128) : undefined
  const protocol = getLocalAgentProtocol(binding.presetId)
  const rawControlId =
    catalogModel.effort?.id ??
    (protocol === 'claude' ? 'claude-effort' : protocol === 'codex' ? 'codex-effort' : undefined)
  const controlId = rawControlId ? wireText(rawControlId, 256) : undefined
  const effort: RemoteModelOption['effort'] = effortOptions?.length
    ? {
        ...(controlId ? { controlId } : {}),
        options: effortOptions,
        ...(defaultValue ? { defaultValue } : {})
      }
    : undefined
  const capabilities = mapModelCapabilities(catalogModel.registryModel?.capabilities)
  return {
    ...iconFields,
    ...(effort ? { effort } : {}),
    ...(capabilities ? { capabilities } : {})
  }
}

/** Strict allowlist for Local Agent metadata — never exposes env, args, executableOverride, account, or paths. */
export function mapLocalRuntimeSummary(runtime: LocalAgentRuntime): AgentLocalRuntimeSummary {
  const protocol = mapLocalProtocol(getLocalAgentProtocol(runtime.presetId))
  const preset = getLocalAgentPreset(runtime.presetId)
  const capabilities = getLocalRuntimeCapabilities(runtime.presetId)
  const presetName = preset?.name ? wireText(preset.name, 256) : undefined
  return {
    enabled: runtime.enabled,
    protocol,
    ...(runtime.presetId ? { presetId: runtime.presetId } : {}),
    ...(presetName ? { presetName } : {}),
    supportsGatewayModels: supportsLocalAgentGatewayModels(runtime),
    supportsSessionRestoreCheck: capabilities.supportsSessionRestoreCheck
  }
}

export function mapBuiltinPermissionControl(
  agentType: Exclude<AgentType, 'local'>,
  currentMode: AgentPermissionMode
): AgentPermissionControl {
  const modes = AGENT_RUNTIME_CAPABILITIES[agentType].permissionModes
  const mappedCurrent = mapPermissionMode(currentMode)
  return {
    status: 'available',
    currentMode: mappedCurrent,
    currentValue: mappedCurrent,
    application: 'session',
    options: modes.map((mode) => {
      const mapped = mapPermissionMode(mode)
      return {
        mode: mapped,
        value: mapped,
        name: PERMISSION_MODE_LABELS[mode],
        ...(isAgentFullAccessMode(mode) ? { requiresConfirmation: true } : {})
      }
    })
  }
}

export function mapLocalPermissionChoices(selection: LocalAgentSelection): AgentPermissionChoice[] {
  return selection.options.slice(0, 32).flatMap((choice) => {
    const value = wireText(choice.value, 128)
    const name = wireLabelText(choice.name, choice.value, 256)
    if (!value || !name) return []
    const description = choice.description ? wireText(choice.description, 1024) : undefined
    const mode = choice.permissionMode ? mapPermissionMode(choice.permissionMode) : undefined
    const needsConfirmation = requiresPermissionConfirmation(choice)
    return [
      {
        ...(mode ? { mode } : {}),
        value,
        name,
        ...(description ? { description } : {}),
        ...(needsConfirmation ? { requiresConfirmation: true } : {}),
        ...(choice.requiresReconnect ? { requiresReconnect: true } : {})
      }
    ]
  })
}

export function applySavedPermissionModeToSelection(
  selection: LocalAgentSelection | undefined,
  savedMode: AgentPermissionMode | undefined
): LocalAgentSelection | undefined {
  if (!selection || !savedMode) return selection
  const matched = selection.options.find((choice) => choice.permissionMode === savedMode)
  if (!matched) return selection
  return { ...selection, currentValue: matched.value }
}

export function mapLocalPermissionControl(
  selection: LocalAgentSelection | undefined,
  status: AgentPermissionControl['status'],
  fallbackMode?: AgentPermissionMode
): AgentPermissionControl {
  if (!selection) {
    return {
      status,
      ...(fallbackMode ? { currentMode: mapPermissionMode(fallbackMode) } : {}),
      options: []
    }
  }
  const currentMode = selectedPermissionMode(selection) ?? fallbackMode
  const currentValue = wireText(selection.currentValue, 128)
  return {
    status,
    ...(currentMode ? { currentMode: mapPermissionMode(currentMode) } : {}),
    ...(currentValue ? { currentValue } : {}),
    ...(selection.application ? { application: mapControlApplication(selection.application) } : {}),
    options: mapLocalPermissionChoices(selection)
  }
}

export function mapSessionEffortControl(effort: RuntimeEffortControl): RemoteSessionEffortControl | undefined {
  const controlId = wireText(effort.id, 256)
  const currentValue = wireText(effort.currentValue, 128)
  if (!controlId || !currentValue) return undefined
  const options = effort.options.slice(0, MAX_EFFORT_OPTIONS).flatMap((option) => {
    const value = wireText(option.value, 128)
    const name = wireLabelText(option.name, option.value, 256)
    if (!value || !name) return []
    const description = option.description ? wireText(option.description, 1024) : undefined
    return [{ value, name, ...(description ? { description } : {}) }]
  })
  const modelId = effort.modelId ? wireText(effort.modelId, 2048) : undefined
  return {
    controlId,
    currentValue,
    application: effort.application === 'next-turn' ? 'next-turn' : 'session',
    ...(modelId ? { modelId } : {}),
    options
  }
}

function mapConfigChoice(
  choice: LocalAgentConfigChoice,
  group?: { id: string; name: string }
): RemoteSessionConfigChoice | undefined {
  const value = wireText(choice.value, 128)
  const name = wireLabelText(choice.name, choice.value, 256)
  if (!value || !name) return undefined
  const description = choice.description ? wireText(choice.description, 512) : undefined
  const permissionMode = choice.permissionMode ? mapPermissionMode(choice.permissionMode) : undefined
  const needsConfirmation = requiresPermissionConfirmation(choice)
  return {
    value,
    name,
    ...(description ? { description } : {}),
    ...(group?.id ? { group: group.id } : {}),
    ...(group?.name ? { groupName: group.name } : {}),
    ...(permissionMode ? { permissionMode } : {}),
    ...(needsConfirmation ? { requiresConfirmation: true } : {})
  }
}

export function mapLocalConfigOption(option: LocalAgentConfigOption): RemoteSessionConfigOption | undefined {
  const configId = wireText(option.id, 256)
  const name = wireLabelText(option.name, option.id, 256)
  if (!configId || !name) return undefined
  const description = option.description ? wireText(option.description, 512) : undefined
  const category = option.category ? wireText(option.category, 128) : undefined
  const base = {
    configId,
    name,
    ...(description ? { description } : {}),
    ...(category ? { category } : {}),
    ...(option.role ? { role: option.role } : {}),
    ...(option.application ? { application: mapControlApplication(option.application) } : {}),
    ...(option.liveOnly ? { liveOnly: true } : {})
  }
  switch (option.type) {
    case 'boolean':
      return {
        ...base,
        type: 'boolean',
        currentValue: option.currentValue,
        ...(option.confirmationValue !== undefined ? { confirmationValue: option.confirmationValue } : {})
      }
    case 'select': {
      const currentValue = wireText(option.currentValue, 128)
      if (!currentValue) return undefined
      const choices: RemoteSessionConfigChoice[] = []
      for (const entry of option.options) {
        if (choices.length >= MAX_CONFIG_CHOICES) break
        if ('group' in entry) {
          const groupId = wireText(entry.group, 128)
          const groupName = wireLabelText(entry.name, entry.group, 256)
          for (const nested of entry.options) {
            if (choices.length >= MAX_CONFIG_CHOICES) break
            const mapped = mapConfigChoice(nested, groupId ? { id: groupId, name: groupName } : undefined)
            if (mapped) choices.push(mapped)
          }
        } else {
          const mapped = mapConfigChoice(entry)
          if (mapped) choices.push(mapped)
        }
      }
      return {
        ...base,
        type: 'select',
        currentValue,
        options: choices
      }
    }
    default:
      return assertNever(option, 'Unexpected LocalAgentConfigOption type')
  }
}

export function mapLocalConfigOptions(options: readonly LocalAgentConfigOption[] | undefined): {
  configOptions?: RemoteSessionConfigOption[]
  configOptionsTruncated?: boolean
} {
  if (!options?.length) return {}
  const mapped: RemoteSessionConfigOption[] = []
  let truncated = false
  for (const option of options) {
    if (mapped.length >= MAX_CONFIG_OPTIONS) {
      truncated = true
      break
    }
    const item = mapLocalConfigOption(option)
    if (item) mapped.push(item)
  }
  return {
    ...(mapped.length ? { configOptions: mapped } : {}),
    ...(truncated ? { configOptionsTruncated: true } : {})
  }
}

/** Keeps session.controls within a strict UTF-8 budget so session.updated batches stay well under 16 KiB. */
export function boundSessionControls(controls: RemoteSessionControls): RemoteSessionControls {
  const fits = (candidate: RemoteSessionControls) =>
    utf8Encoder.encode(JSON.stringify(candidate)).length <= SESSION_CONTROLS_MAX_BYTES
  if (fits(controls)) return controls

  let next: RemoteSessionControls = { ...controls }
  if (next.configOptions?.length) {
    // Pass 1: strip verbose descriptions from config options and choices.
    const compactOptions: RemoteSessionConfigOption[] = next.configOptions.map((option) => {
      const { description: _desc, ...rest } = option
      if (rest.type === 'select') {
        return {
          ...rest,
          options: rest.options.map(({ description: _choiceDesc, ...choiceRest }) => choiceRest)
        }
      }
      return rest
    })
    next = { ...next, configOptions: compactOptions }
    if (fits(next)) return next

    // Pass 2: trim config options from the tail until within budget.
    const kept: RemoteSessionConfigOption[] = []
    for (const option of compactOptions) {
      const candidate: RemoteSessionControls = {
        ...next,
        configOptions: [...kept, option],
        configOptionsTruncated: true
      }
      if (!fits(candidate)) break
      kept.push(option)
    }
    const { configOptions: _omitted, ...withoutConfigOptions } = next
    next = {
      ...withoutConfigOptions,
      ...(kept.length ? { configOptions: kept } : {}),
      configOptionsTruncated: true
    }
    if (fits(next)) return next
  }

  // Pass 3: strip descriptions from effort options as a final fallback.
  if (next.effort) {
    next = {
      ...next,
      effort: {
        ...next.effort,
        options: next.effort.options.map(({ description: _desc, ...opt }) => opt)
      }
    }
  }
  return next
}
