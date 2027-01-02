import type { RuntimeCommand } from '@cherrystudio/agent-runtime'
import { claudeCommandCatalog } from '@cherrystudio/agent-runtime-claude-code/commands'
import { piBuiltinCommands } from '@cherrystudio/agent-runtime-pi-durable/commands'
import type { CliSkillMountMode } from '@cherrystudio/agent-runtime/cli'
import { isPiCompatibleModel } from '@shared/ai/piModelCompatibility'
import type { AgentPermissionMode } from '@shared/data/api/schemas/agents'
import { isManagedCherryAiDefaultModel } from '@shared/data/presets/cherryai'
import { getLocalAgentPreset } from '@shared/data/presets/localAgents'
import type { AgentType } from '@shared/data/types/agent'
import type { Model } from '@shared/data/types/model'
import { parseUniqueModelId } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import { isGatewayRoutableModel, isNonChatModel } from '@shared/utils/model'

import type { SlashCommand } from './slashCommands'

export interface AgentRuntimeCapabilities {
  /** i18n key for runtime selector option. */
  labelKey: string
  labelFallback: string
  /** Cherry permission modes. Native controls come from the connected CLI. */
  permissionModes: readonly AgentPermissionMode[]
  /** plan/small model fields. */
  modelTiers: boolean
  knowledgeBases: boolean
  mcp: boolean
  /** The model can follow resource references after the composer sends a message. */
  mcpResourceRead: boolean
  skills: boolean
  /** Runtime's built-in tools are surfaced in the agent-tools access list (`useAgentTools`) through
   *  the Claude tool-registry pipeline. claude-only today — pi's built-ins come from `builtinTools`
   *  and are not access-controlled ClaudeToolDescriptors, so pi sets this false. */
  claudeRegistryTools: boolean
  slashCommands: readonly SlashCommand[]
  createDefaults: { permissionMode: AgentPermissionMode }
  /** Extra restriction on top of the base agent-friendly filter; null = none. `provider` is
   *  undefined for orphan models — each runtime decides fail-open vs fail-closed there. */
  isModelCompatible: ((provider: Provider | undefined, model: Model) => boolean) | null
  /** providerMetadata.cherry.transport tag stamped by the runtime's stream adapter. */
  transport: string
}

const ALL_PERMISSION_MODES = [
  'default',
  'plan',
  'acceptEdits',
  'auto',
  'bypassPermissions'
] as const satisfies readonly AgentPermissionMode[]

export const AGENT_RUNTIME_BUILTIN_COMMANDS = {
  local: [],
  'claude-code': claudeCommandCatalog.builtinCommands,
  'pi-durable': piBuiltinCommands
} satisfies Record<AgentType, readonly RuntimeCommand[]>

function toSlashCommands(commands: readonly RuntimeCommand[]): SlashCommand[] {
  return commands.map(({ name, description, subcommands, goalStatus }) => ({
    command: `/${name}`,
    description,
    ...(subcommands && { subcommands }),
    ...(goalStatus && { goalStatus })
  }))
}

export const AGENT_RUNTIME_CAPABILITIES = {
  local: {
    labelKey: 'local_agents.title',
    labelFallback: 'Local agents',
    permissionModes: [],
    modelTiers: false,
    knowledgeBases: true,
    mcp: true,
    mcpResourceRead: false,
    skills: true,
    claudeRegistryTools: false,
    slashCommands: [],
    createDefaults: { permissionMode: 'default' },
    isModelCompatible: () => false,
    transport: 'local-agent'
  },
  'claude-code': {
    labelKey: 'library.config.agent.field.runtime.option.claude_code',
    labelFallback: 'Claude Agent',
    permissionModes: ALL_PERMISSION_MODES,
    modelTiers: true,
    knowledgeBases: true,
    mcp: true,
    mcpResourceRead: true,
    skills: true,
    claudeRegistryTools: true,
    slashCommands: toSlashCommands(claudeCommandCatalog.builtinCommands),
    createDefaults: { permissionMode: 'auto' },
    // Claude Code reaches non-native providers through the local API Gateway, so its picker must use
    // the same routability rule as the gateway model catalog.
    isModelCompatible: (_provider, model) => isGatewayRoutableModel(model),
    transport: 'claude-agent'
  },
  'pi-durable': {
    labelKey: 'library.config.agent.field.runtime.option.pi_durable',
    labelFallback: 'Pi Durable',
    // Pi has no plan mode. Its `auto` is Cherry's own rule-based gate in the pi approval extension,
    // not Claude's model-side classifier — same user-facing promise, different mechanism.
    permissionModes: ALL_PERMISSION_MODES.filter((mode) => mode !== 'plan'),
    modelTiers: false,
    knowledgeBases: true,
    // Native Pi MCP tools retain Cherry's approval gate.
    mcp: true,
    mcpResourceRead: false,
    skills: true,
    claudeRegistryTools: false,
    slashCommands: toSlashCommands(piBuiltinCommands),
    createDefaults: { permissionMode: 'auto' },
    // Orphan models are rejected (pre-descriptor behavior): pi needs the provider's endpoint
    // config to resolve a wire protocol, so no provider ⇒ not drivable. The managed CherryAI
    // free-quota default is barred too — like claude, pi must not drive it directly.
    isModelCompatible: (provider, model) =>
      !!provider &&
      isPiCompatibleModel(provider, model) &&
      !isManagedCherryAiDefaultModel(model.providerId, model.apiModelId ?? parseUniqueModelId(model.id).modelId),
    transport: 'pi-agent'
  }
} as const satisfies Record<AgentType, AgentRuntimeCapabilities>

export interface EffectiveLocalRuntimeCapabilities {
  supportsSessionMcp: boolean
  supportsBrowserMcp: boolean
  supportsTurnEnvVars: boolean
  skillMountMode: CliSkillMountMode
}

/** Resolve preset- and binding-specific capability limits for a local CLI or SDK runtime. */
export function resolveEffectiveLocalRuntimeCapabilities(
  localRuntime?: { presetId?: string; browserControl?: 'inherit' | 'readonly' | 'disabled' } | null
): EffectiveLocalRuntimeCapabilities {
  const preset = localRuntime?.presetId ? getLocalAgentPreset(localRuntime.presetId) : undefined
  const supportsSessionMcp = preset?.supportsSessionMcp !== false
  const effectiveBrowserControl = localRuntime?.browserControl ?? (localRuntime?.presetId ? 'inherit' : 'disabled')
  return {
    supportsSessionMcp,
    supportsBrowserMcp: supportsSessionMcp && effectiveBrowserControl !== 'disabled',
    supportsTurnEnvVars: preset?.supportsTurnEnvVars !== false,
    skillMountMode: preset?.skillMount?.mode ?? (supportsSessionMcp ? 'mcp-gateway' : 'none')
  }
}

/**
 * Whether creating a custom local-runtime Agent on this preset can safely default to
 * `bypassPermissions` without failing `applyLocalPermission` at session startup.
 */
export function supportsLocalRuntimeFullAccessDefault(presetId?: string): boolean {
  if (!presetId) return false
  const preset = getLocalAgentPreset(presetId)
  if (!preset || preset.supportsSessionMcp === false) return false
  if (preset.protocol !== 'acp') {
    return Boolean(
      preset.defaultMode?.options.some(
        (option) => option.permissionMode === 'bypassPermissions' && !option.requiresConfirmation
      )
    )
  }
  if (preset.defaultMode) {
    return preset.defaultMode.options.some(
      (option) => option.permissionMode === 'bypassPermissions' && !option.requiresConfirmation
    )
  }
  const pm = preset.permissionMode
  if (pm?.nativeApprovalOnly) return false
  if (pm?.bypassArgs?.length) return true
  const declaredModes = [...Object.values(pm?.values ?? {}), ...Object.values(pm?.labels ?? {})]
  if (declaredModes.includes('bypassPermissions')) return true
  if (pm?.approvalConfigId) return false
  const nonPlanModes = new Set(declaredModes.filter((mode) => mode !== 'plan'))
  return nonPlanModes.size < 2
}

export function isAgentModelSelectable(agentType: AgentType | undefined, model: Model, provider?: Provider): boolean {
  const compatible = agentType ? AGENT_RUNTIME_CAPABILITIES[agentType].isModelCompatible : undefined
  return !isNonChatModel(model) && (compatible?.(provider, model) ?? true)
}
