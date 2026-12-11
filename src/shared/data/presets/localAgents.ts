import * as z from 'zod'

import type { AcpCliOptions } from '@cherrystudio/agent-runtime-acp/profile'
import { ampCli } from '@cherrystudio/agent-runtime-amp-acp/cli'
import { antigravityCli } from '@cherrystudio/agent-runtime-antigravity-acp/cli'
import { claudeCli } from '@cherrystudio/agent-runtime-claude-code/cli'
import { clineCli } from '@cherrystudio/agent-runtime-cline-acp/cli'
import { codeBuddyCli } from '@cherrystudio/agent-runtime-codebuddy-acp/cli'
import { codexCli } from '@cherrystudio/agent-runtime-codex/cli'
import { copilotCli } from '@cherrystudio/agent-runtime-copilot-acp/cli'
import { cursorPreset } from '@cherrystudio/agent-runtime-cursor/cli'
import { deepAgentsCli } from '@cherrystudio/agent-runtime-deepagents-acp/cli'
import { dshCli } from '@cherrystudio/agent-runtime-deepseek-harness-acp/cli'
import { dimcodeCli } from '@cherrystudio/agent-runtime-dimcode-acp/cli'
import { factoryCli } from '@cherrystudio/agent-runtime-factory-acp/cli'
import { glmCli } from '@cherrystudio/agent-runtime-glm-acp/cli'
import { gooseCli } from '@cherrystudio/agent-runtime-goose-acp/cli'
import { grokCli } from '@cherrystudio/agent-runtime-grok-acp/cli'
import { hermesCli } from '@cherrystudio/agent-runtime-hermes-acp/cli'
import { junieCli } from '@cherrystudio/agent-runtime-junie-acp/cli'
import { kimiCli } from '@cherrystudio/agent-runtime-kimi-acp/cli'
import { kiroCli } from '@cherrystudio/agent-runtime-kiro-acp/cli'
import { minimaxCli } from '@cherrystudio/agent-runtime-minimax-acp/cli'
import { museCodeCli } from '@cherrystudio/agent-runtime-muse-code-acp/cli'
import { ompCli } from '@cherrystudio/agent-runtime-omp-acp/cli'
import { openClawCli } from '@cherrystudio/agent-runtime-openclaw-acp/cli'
import { openCodeCli } from '@cherrystudio/agent-runtime-opencode-acp/cli'
import { piCli } from '@cherrystudio/agent-runtime-pi-acp/cli'
import { poolsideCli } from '@cherrystudio/agent-runtime-poolside-acp/cli'
import { qoderCli, qoderGlobalCli } from '@cherrystudio/agent-runtime-qoder-acp/cli'
import { qwenCli } from '@cherrystudio/agent-runtime-qwen-acp/cli'
import { snowCli } from '@cherrystudio/agent-runtime-snow-acp/cli'
import { traeCli } from '@cherrystudio/agent-runtime-trae-acp/cli'
import { vibeCli } from '@cherrystudio/agent-runtime-vibe-acp/cli'
import { zcodeCli } from '@cherrystudio/agent-runtime-zcode-acp/cli'
import {
  type CliAccountProbe,
  type CliPreset,
  type CliPresetOptions,
  parseBooleanLoginStatus,
  type RuntimePreset
} from '@cherrystudio/agent-runtime/cli'
import type { CompactionSummaryCapability } from '@shared/ai/compaction'
import type { PromptSuggestionCapability } from '@shared/ai/promptSuggestion'

import { CODE_CLI_TOOL_PRESETS } from './codeCliTools'

export type LocalAgentProtocol = 'acp' | 'claude' | 'codex' | 'cursor'

export const LocalRuntimeModelPickerCapabilitiesSchema = z.strictObject({
  hideWhenCurrentOnly: z.boolean().optional(),
  ignoreLiveModelsInCatalogPicker: z.boolean().optional()
})

export const LocalRuntimeCapabilitiesSchema = z.strictObject({
  requiresActiveSessionLease: z.boolean(),
  supportsSessionRestoreCheck: z.boolean(),
  defersModelCatalogToSession: z.boolean(),
  supportsProtocolAuth: z.boolean(),
  supportsLogout: z.boolean(),
  requiresPresetLaunchForSubscriptionUsage: z.boolean(),
  requiresActiveModelForSubscriptionUsage: z.boolean().optional(),
  modelPicker: LocalRuntimeModelPickerCapabilitiesSchema.optional()
})
export type LocalRuntimeCapabilities = z.infer<typeof LocalRuntimeCapabilitiesSchema>

export const PROTOCOL_CAPABILITIES = {
  acp: {
    requiresActiveSessionLease: true,
    supportsSessionRestoreCheck: true,
    defersModelCatalogToSession: true,
    supportsProtocolAuth: true,
    supportsLogout: true,
    requiresPresetLaunchForSubscriptionUsage: true
  },
  claude: {
    requiresActiveSessionLease: false,
    supportsSessionRestoreCheck: false,
    defersModelCatalogToSession: false,
    supportsProtocolAuth: false,
    supportsLogout: false,
    requiresPresetLaunchForSubscriptionUsage: false
  },
  codex: {
    requiresActiveSessionLease: false,
    supportsSessionRestoreCheck: false,
    defersModelCatalogToSession: false,
    supportsProtocolAuth: false,
    supportsLogout: false,
    requiresPresetLaunchForSubscriptionUsage: false
  },
  cursor: {
    requiresActiveSessionLease: false,
    supportsSessionRestoreCheck: true,
    defersModelCatalogToSession: false,
    supportsProtocolAuth: false,
    supportsLogout: false,
    requiresPresetLaunchForSubscriptionUsage: false
  }
} as const satisfies Record<LocalAgentProtocol, LocalRuntimeCapabilities>

type LocalAgentCliOptions = CliPresetOptions & AcpCliOptions

export type LocalCliAgentPreset = CliPreset<Exclude<LocalAgentProtocol, 'cursor'>> & AcpCliOptions

type CursorPreset = RuntimePreset<'cursor'> & { id: 'cursor' } & {
  [K in keyof LocalAgentCliOptions]?: never
}

type LocalAgentSkillCommands =
  | { source: 'acp' | 'cli' | 'sdk' | 'workspace'; invocation: 'slash' | 'namespaced' | 'skill-tool' }
  | { source: 'unavailable' | 'retired'; reason: string }

export const LocalAgentSlashCommandIconSchema = z.enum([
  'book-open',
  'calendar-clock',
  'clipboard-list',
  'globe',
  'lightbulb',
  'message-square-plus',
  'messages-square',
  'network',
  'settings-2',
  'shrink',
  'target',
  'users-round',
  'workflow',
  'zap'
])
export type LocalAgentSlashCommandIcon = z.infer<typeof LocalAgentSlashCommandIconSchema>

export const LocalAgentSlashCommandPresentationSchema = z.strictObject({
  titleKey: z.string(),
  descriptionKey: z.string(),
  icon: LocalAgentSlashCommandIconSchema
})
export type LocalAgentSlashCommandPresentation = z.infer<typeof LocalAgentSlashCommandPresentationSchema>

export const LocalAgentSlashCommandUiSchema = z.strictObject({
  hidePlanWhenModeTogglePresent: z.boolean().optional(),
  presentations: z.record(z.string(), LocalAgentSlashCommandPresentationSchema).optional()
})
export type LocalAgentSlashCommandUi = z.infer<typeof LocalAgentSlashCommandUiSchema>

export type LocalAgentPreset = (LocalCliAgentPreset | CursorPreset) & {
  skillCommands: LocalAgentSkillCommands
  compactionSummary: CompactionSummaryCapability
  promptSuggestion: PromptSuggestionCapability
  runtimeCapabilities?: Partial<LocalRuntimeCapabilities>
  slashCommandUi?: LocalAgentSlashCommandUi
}

const ACP_PROMPT_SUGGESTION_UNAVAILABLE = {
  source: 'unavailable',
  reason: 'ACP exposes no native prompt suggestion method'
} as const satisfies PromptSuggestionCapability

const RETIRED_PROMPT_SUGGESTION = {
  source: 'retired',
  reason: 'Retired preset'
} as const satisfies PromptSuggestionCapability

export const LOCAL_AGENT_PRESETS: readonly LocalAgentPreset[] = [
  {
    ...claudeCli,
    compactionSummary: 'available',
    skillCommands: { source: 'sdk', invocation: 'slash' },
    promptSuggestion: { source: 'sdk' }
  },
  {
    ...codexCli,
    compactionSummary: 'unavailable',
    skillCommands: { source: 'sdk', invocation: 'slash' },
    promptSuggestion: {
      source: 'unavailable',
      reason: 'Codex App Server exposes no native prompt suggestion protocol'
    }
  },
  {
    ...copilotCli,
    compactionSummary: 'if-reported',
    skillCommands: { source: 'cli', invocation: 'slash' },
    promptSuggestion: ACP_PROMPT_SUGGESTION_UNAVAILABLE
  },
  {
    ...minimaxCli,
    compactionSummary: 'if-reported',
    skillCommands: { source: 'acp', invocation: 'slash' },
    promptSuggestion: ACP_PROMPT_SUGGESTION_UNAVAILABLE,
    runtimeCapabilities: { requiresActiveModelForSubscriptionUsage: true }
  },
  {
    ...cursorPreset,
    compactionSummary: 'available',
    skillCommands: { source: 'workspace', invocation: 'namespaced' },
    promptSuggestion: { source: 'unavailable', reason: 'Cursor SDK exposes no native prompt suggestion API' }
  },
  {
    ...kimiCli,
    compactionSummary: 'if-reported',
    skillCommands: { source: 'acp', invocation: 'namespaced' },
    promptSuggestion: ACP_PROMPT_SUGGESTION_UNAVAILABLE
  },
  {
    ...qwenCli,
    compactionSummary: 'if-reported',
    skillCommands: { source: 'acp', invocation: 'slash' },
    promptSuggestion: { source: 'acp' },
    runtimeCapabilities: {
      modelPicker: { hideWhenCurrentOnly: true, ignoreLiveModelsInCatalogPicker: true }
    }
  },
  {
    ...openCodeCli,
    compactionSummary: 'available',
    skillCommands: { source: 'cli', invocation: 'skill-tool' },
    promptSuggestion: ACP_PROMPT_SUGGESTION_UNAVAILABLE
  },
  {
    ...openClawCli,
    compactionSummary: 'if-reported',
    skillCommands: { source: 'unavailable', reason: 'Gateway ACP exposes no verified Skill command identity' },
    promptSuggestion: ACP_PROMPT_SUGGESTION_UNAVAILABLE
  },
  {
    ...dshCli,
    compactionSummary: 'if-reported',
    skillCommands: { source: 'unavailable', reason: 'ACP does not publish a verified Skill command catalog' },
    promptSuggestion: ACP_PROMPT_SUGGESTION_UNAVAILABLE
  },
  {
    ...kiroCli,
    compactionSummary: 'if-reported',
    skillCommands: { source: 'acp', invocation: 'slash' },
    promptSuggestion: ACP_PROMPT_SUGGESTION_UNAVAILABLE
  },
  {
    ...qoderGlobalCli,
    compactionSummary: 'if-reported',
    skillCommands: { source: 'cli', invocation: 'slash' },
    promptSuggestion: ACP_PROMPT_SUGGESTION_UNAVAILABLE
  },
  {
    ...qoderCli,
    compactionSummary: 'if-reported',
    skillCommands: { source: 'cli', invocation: 'slash' },
    promptSuggestion: ACP_PROMPT_SUGGESTION_UNAVAILABLE
  },
  {
    ...traeCli,
    compactionSummary: 'if-reported',
    skillCommands: { source: 'unavailable', reason: 'ACP Skill identity requires an authenticated session to verify' },
    promptSuggestion: ACP_PROMPT_SUGGESTION_UNAVAILABLE
  },
  {
    ...hermesCli,
    compactionSummary: 'if-reported',
    skillCommands: { source: 'unavailable', reason: 'ACP publishes controls without verified Skill command entries' },
    promptSuggestion: ACP_PROMPT_SUGGESTION_UNAVAILABLE
  },
  {
    ...clineCli,
    compactionSummary: 'if-reported',
    skillCommands: { source: 'unavailable', reason: 'ACP did not publish a Skill command catalog' },
    promptSuggestion: ACP_PROMPT_SUGGESTION_UNAVAILABLE
  },
  {
    id: 'kilo',
    compactionSummary: 'if-reported',
    skillCommands: { source: 'cli', invocation: 'slash' },
    promptSuggestion: ACP_PROMPT_SUGGESTION_UNAVAILABLE,
    permissionMode: {
      values: { code: 'default', plan: 'plan' },
      workflowValues: { ask: 'read-only', debug: 'work', orchestrator: 'work' }
    },
    terminalArgs: [],
    name: 'Kilo',
    protocol: 'acp',
    executable: 'kilo',
    args: ['acp'],
    helpUrl: 'https://kilo.ai/'
  },
  {
    ...gooseCli,
    compactionSummary: 'if-reported',
    skillCommands: { source: 'unavailable', reason: 'ACP session creation did not expose a catalog' },
    promptSuggestion: ACP_PROMPT_SUGGESTION_UNAVAILABLE
  },
  {
    ...codeBuddyCli,
    compactionSummary: 'if-reported',
    skillCommands: { source: 'acp', invocation: 'slash' },
    promptSuggestion: {
      source: 'unavailable',
      reason: 'CodeBuddy --acp uses the headless bundle where PromptSuggestionStopHook is not loaded'
    }
  },
  {
    id: 'auggie',
    compactionSummary: 'if-reported',
    skillCommands: { source: 'unavailable', reason: 'ACP did not publish a Skill command catalog' },
    promptSuggestion: ACP_PROMPT_SUGGESTION_UNAVAILABLE,
    terminalArgs: [],
    loginArgs: ['auth', 'login'],
    npmPackage: '@augmentcode/auggie',
    minimumAcpVersion: '1.0.0',
    name: 'Auggie CLI',
    protocol: 'acp',
    executable: 'auggie',
    args: ['--acp'],
    env: {
      AUGMENT_DISABLE_AUTO_UPDATE: '1'
    },
    helpUrl: 'https://www.augmentcode.com/'
  },
  {
    ...junieCli,
    compactionSummary: 'if-reported',
    skillCommands: {
      source: 'unavailable',
      reason: 'ACP interleaves Skills and custom commands without typed identity'
    },
    promptSuggestion: ACP_PROMPT_SUGGESTION_UNAVAILABLE
  },
  {
    ...factoryCli,
    compactionSummary: 'if-reported',
    skillCommands: { source: 'unavailable', reason: 'ACP did not publish a Skill command catalog' },
    promptSuggestion: ACP_PROMPT_SUGGESTION_UNAVAILABLE
  },
  {
    id: 'devin',
    compactionSummary: 'if-reported',
    skillCommands: { source: 'acp', invocation: 'slash' },
    promptSuggestion: ACP_PROMPT_SUGGESTION_UNAVAILABLE,
    permissionMode: {
      values: { 'accept-edits': 'default', smart: 'auto', plan: 'plan', bypass: 'bypassPermissions' },
      workflowValues: { ask: 'read-only' },
      nativePermissionNames: true
    },
    terminalArgs: [],
    loginArgs: ['auth', 'login'],
    accountProbe: {
      args: ['auth', 'status'],
      signedOutExitCode: 1,
      parse(output) {
        if (/^Not logged in\b/im.test(output)) return { status: 'signed-out' }
        if (!/^Logged in\b/im.test(output)) return { status: 'unknown' }
        const email = /^\s*Email:[ \t]*(\S+)/im.exec(output)?.[1]
        const displayName = /^\s*Name:[ \t]*([^\r\n]+)/im.exec(output)?.[1]?.trim()
        return { status: 'signed-in', ...(email || displayName ? { account: { email, displayName } } : {}) }
      }
    } satisfies CliAccountProbe,
    name: 'Devin',
    protocol: 'acp',
    executable: 'devin',
    args: ['acp'],
    helpUrl: 'https://docs.devin.ai/cli'
  },
  {
    ...antigravityCli,
    compactionSummary: 'available',
    skillCommands: { source: 'acp', invocation: 'slash' },
    promptSuggestion: ACP_PROMPT_SUGGESTION_UNAVAILABLE,
    slashCommandUi: {
      hidePlanWhenModeTogglePresent: true,
      presentations: {
        '/agy-customizations': {
          titleKey: 'chat.input.slash_commands.antigravity.customizations_title',
          descriptionKey: 'chat.input.slash_commands.antigravity.customizations',
          icon: 'settings-2'
        },
        '/antigravity-guide': {
          titleKey: 'chat.input.slash_commands.antigravity.guide_title',
          descriptionKey: 'chat.input.slash_commands.antigravity.guide',
          icon: 'book-open'
        },
        '/boost': {
          titleKey: 'chat.input.slash_commands.antigravity.boost_title',
          descriptionKey: 'chat.input.slash_commands.antigravity.boost',
          icon: 'zap'
        },
        '/browser': {
          titleKey: 'chat.input.slash_commands.antigravity.browser_title',
          descriptionKey: 'chat.input.slash_commands.antigravity.browser',
          icon: 'globe'
        },
        '/btw': {
          titleKey: 'chat.input.slash_commands.antigravity.btw_title',
          descriptionKey: 'chat.input.slash_commands.antigravity.btw',
          icon: 'message-square-plus'
        },
        '/compact': {
          titleKey: 'chat.input.slash_commands.antigravity.compact_title',
          descriptionKey: 'chat.input.slash_commands.commands.compact',
          icon: 'shrink'
        },
        '/goal': {
          titleKey: 'chat.input.slash_commands.antigravity.goal_title',
          descriptionKey: 'chat.input.slash_commands.antigravity.goal',
          icon: 'target'
        },
        '/grill-me': {
          titleKey: 'chat.input.slash_commands.antigravity.grill_me_title',
          descriptionKey: 'chat.input.slash_commands.antigravity.grill_me',
          icon: 'messages-square'
        },
        '/learn': {
          titleKey: 'chat.input.slash_commands.antigravity.learn_title',
          descriptionKey: 'chat.input.slash_commands.antigravity.learn',
          icon: 'lightbulb'
        },
        '/plan': {
          titleKey: 'chat.input.slash_commands.commands.plan_title',
          descriptionKey: 'chat.input.slash_commands.antigravity.plan',
          icon: 'clipboard-list'
        },
        '/run-workflow': {
          titleKey: 'chat.input.slash_commands.antigravity.workflow_title',
          descriptionKey: 'chat.input.slash_commands.antigravity.workflow',
          icon: 'workflow'
        },
        '/schedule': {
          titleKey: 'chat.input.slash_commands.antigravity.schedule_title',
          descriptionKey: 'chat.input.slash_commands.antigravity.schedule',
          icon: 'calendar-clock'
        },
        '/swarm': {
          titleKey: 'chat.input.slash_commands.antigravity.swarm_title',
          descriptionKey: 'chat.input.slash_commands.antigravity.swarm',
          icon: 'network'
        },
        '/teamwork': {
          titleKey: 'chat.input.slash_commands.antigravity.teamwork_title',
          descriptionKey: 'chat.input.slash_commands.antigravity.teamwork',
          icon: 'users-round'
        }
      }
    }
  },
  {
    ...vibeCli,
    compactionSummary: 'if-reported',
    skillCommands: { source: 'acp', invocation: 'slash' },
    promptSuggestion: ACP_PROMPT_SUGGESTION_UNAVAILABLE
  },
  {
    ...ampCli,
    compactionSummary: 'if-reported',
    skillCommands: { source: 'cli', invocation: 'skill-tool' },
    promptSuggestion: ACP_PROMPT_SUGGESTION_UNAVAILABLE
  },
  {
    ...piCli,
    compactionSummary: 'available',
    skillCommands: { source: 'acp', invocation: 'namespaced' },
    promptSuggestion: ACP_PROMPT_SUGGESTION_UNAVAILABLE
  },
  {
    ...ompCli,
    compactionSummary: 'if-reported',
    skillCommands: { source: 'acp', invocation: 'namespaced' },
    promptSuggestion: ACP_PROMPT_SUGGESTION_UNAVAILABLE
  },
  {
    ...snowCli,
    compactionSummary: 'if-reported',
    skillCommands: { source: 'unavailable', reason: 'ACP did not publish a Skill command catalog' },
    promptSuggestion: ACP_PROMPT_SUGGESTION_UNAVAILABLE
  },
  {
    ...zcodeCli,
    compactionSummary: 'if-reported',
    skillCommands: { source: 'acp', invocation: 'slash' },
    promptSuggestion: ACP_PROMPT_SUGGESTION_UNAVAILABLE
  },
  {
    ...deepAgentsCli,
    compactionSummary: 'if-reported',
    skillCommands: { source: 'unavailable', reason: 'ACP publishes controls without verified Skill command entries' },
    promptSuggestion: ACP_PROMPT_SUGGESTION_UNAVAILABLE
  },
  {
    ...glmCli,
    retired: true,
    compactionSummary: 'unavailable',
    skillCommands: { source: 'retired', reason: 'Retired preset' },
    promptSuggestion: RETIRED_PROMPT_SUGGESTION
  },
  {
    ...grokCli,
    compactionSummary: 'if-reported',
    skillCommands: { source: 'acp', invocation: 'slash' },
    promptSuggestion: { source: 'acp' }
  },
  {
    id: 'command-code',
    compactionSummary: 'if-reported',
    skillCommands: { source: 'cli', invocation: 'namespaced' },
    promptSuggestion: ACP_PROMPT_SUGGESTION_UNAVAILABLE,
    name: 'Command Code',
    protocol: 'acp',
    account: { methods: [] },
    accountProbe: {
      args: ['status', '--json'],
      signedOutExitCode: 1,
      parse: (output) => parseBooleanLoginStatus(output, 'authenticated')
    },
    executable: 'command-code',
    npmPackage: 'command-code',
    args: ['acp'],
    terminalArgs: [],
    loginArgs: ['login'],
    credentialEnvironment: ['COMMAND_CODE_API_KEY'],
    helpUrl: 'https://commandcode.ai/docs/acp'
  },
  {
    id: 'atomcode',
    compactionSummary: 'if-reported',
    skillCommands: { source: 'unavailable', reason: 'No verified runtime Skill catalog' },
    promptSuggestion: ACP_PROMPT_SUGGESTION_UNAVAILABLE,
    permissionMode: {
      values: {
        build: 'default',
        accept_edits: 'acceptEdits',
        bypass: 'bypassPermissions',
        plan: 'plan'
      }
    },
    name: 'AtomCode',
    protocol: 'acp',
    executable: 'atomcode',
    npmPackage: '@atomgit.com/atomcode',
    args: ['acp'],
    terminalArgs: [],
    loginArgs: ['login'],
    accountProbe: {
      args: ['status'],
      parse(output) {
        if (/^\s*Not logged in\b/im.test(output)) return { status: 'signed-out' }
        const loggedIn = /^\s*Logged in as:[ \t]*(\S+)(?:[ \t]+\(([^)\r\n]+)\))?/im.exec(output)
        if (!loggedIn) return { status: 'unknown' }
        const id = loggedIn[2]?.trim() || loggedIn[1]
        const email = /^\s*Email:[ \t]*(\S+)/im.exec(output)?.[1]
        const displayName = /^\s*Name:[ \t]*([^\r\n]+)/im.exec(output)?.[1]?.trim() || loggedIn[1]
        return {
          status: 'signed-in',
          account: { ...(id ? { id } : {}), ...(email ? { email } : {}), ...(displayName ? { displayName } : {}) }
        }
      }
    } satisfies CliAccountProbe,
    helpUrl: 'https://atomgit.com/atomgit_atomcode/atomcode'
  },
  {
    ...dimcodeCli,
    compactionSummary: 'if-reported',
    skillCommands: {
      source: 'unavailable',
      reason: 'ACP requires a configured session before Skill capabilities can be verified'
    },
    promptSuggestion: ACP_PROMPT_SUGGESTION_UNAVAILABLE
  },
  {
    ...museCodeCli,
    compactionSummary: 'if-reported',
    skillCommands: { source: 'cli', invocation: 'slash' },
    promptSuggestion: ACP_PROMPT_SUGGESTION_UNAVAILABLE
  },
  {
    id: 'cortex-code',
    compactionSummary: 'if-reported',
    skillCommands: { source: 'acp', invocation: 'slash' },
    promptSuggestion: ACP_PROMPT_SUGGESTION_UNAVAILABLE,
    permissionMode: { values: { standard: 'default', plan: 'plan', bypass: 'bypassPermissions' } },
    name: 'Cortex Code',
    protocol: 'acp',
    executable: 'cortex',
    args: ['acp', 'serve'],
    helpUrl: 'https://docs.snowflake.com/en/user-guide/cortex-code/cortex-code'
  },
  {
    ...poolsideCli,
    retired: true,
    compactionSummary: 'unavailable',
    skillCommands: { source: 'retired', reason: 'Retired preset' },
    promptSuggestion: RETIRED_PROMPT_SUGGESTION
  }
]

export function getLocalAgentPreset(presetId: string | undefined): LocalAgentPreset | undefined {
  return LOCAL_AGENT_PRESETS.find((preset) => preset.id === presetId)
}

export function resolveLocalAgentIconId(presetId: string | undefined): string | undefined {
  const preset = getLocalAgentPreset(presetId)
  if (preset) return CODE_CLI_TOOL_PRESETS.find((tool) => tool.executable === preset.executable)?.id ?? preset.id
  return undefined
}
