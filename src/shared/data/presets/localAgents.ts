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

import { type LocalForkCapabilities, LocalForkSupportSchema } from '../../ai/localForkCapability'
import { CodeCli } from '../../types/codeCli'

export type LocalAgentProtocol = 'acp' | 'claude' | 'codex' | 'cursor'

export const LocalRuntimeModelPickerCapabilitiesSchema = z.strictObject({
  hideWhenCurrentOnly: z.boolean().optional(),
  ignoreLiveModelsInCatalogPicker: z.boolean().optional()
})

export const LocalRuntimeCapabilitiesSchema = z.strictObject({
  supportsSessionRestoreCheck: z.boolean(),
  requiresActiveModelForSubscriptionUsage: z.boolean().optional(),
  modelPicker: LocalRuntimeModelPickerCapabilitiesSchema.optional(),
  fork: LocalForkSupportSchema,
  forkTurn: LocalForkSupportSchema
})
export type LocalRuntimeCapabilities = z.infer<typeof LocalRuntimeCapabilitiesSchema>

type LocalAgentCliOptions = CliPresetOptions & AcpCliOptions

export type LocalCliAgentPreset = CliPreset<Exclude<LocalAgentProtocol, 'cursor'>> & AcpCliOptions

type CursorPreset = RuntimePreset<'cursor'> & { id: 'cursor' } & {
  [K in keyof LocalAgentCliOptions]?: never
}

type LocalAgentSkillCommands =
  | { source: 'acp' | 'cli' | 'sdk' | 'workspace'; invocation: 'slash' | 'namespaced' | 'skill-tool' }
  | { source: 'unavailable' | 'retired'; reason: string }

export type LocalAgentPreset = (LocalCliAgentPreset | CursorPreset) & {
  skillCommands: LocalAgentSkillCommands
  compactionSummary: CompactionSummaryCapability
  promptSuggestion: PromptSuggestionCapability
  forkCapabilities: LocalForkCapabilities
  supportsSessionRestoreCheck?: boolean
  requiresActiveModelForSubscriptionUsage?: boolean
  modelPicker?: z.infer<typeof LocalRuntimeModelPickerCapabilitiesSchema>
}

const NATIVE_TURN_FORK_CAPABILITIES = {
  fork: 'available',
  forkTurn: 'available'
} as const satisfies LocalForkCapabilities

const ACP_FORK_CAPABILITIES = {
  fork: 'if-advertised',
  forkTurn: 'if-advertised'
} as const satisfies LocalForkCapabilities

const FORK_UNAVAILABLE_CAPABILITIES = {
  fork: 'unavailable',
  forkTurn: 'unavailable'
} as const satisfies LocalForkCapabilities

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
    promptSuggestion: { source: 'sdk' },
    forkCapabilities: NATIVE_TURN_FORK_CAPABILITIES,
    supportsSessionRestoreCheck: false
  },
  {
    ...codexCli,
    compactionSummary: 'unavailable',
    skillCommands: { source: 'sdk', invocation: 'slash' },
    promptSuggestion: {
      source: 'unavailable',
      reason: 'Codex App Server exposes no native prompt suggestion protocol'
    },
    forkCapabilities: NATIVE_TURN_FORK_CAPABILITIES,
    supportsSessionRestoreCheck: false
  },
  {
    ...copilotCli,
    compactionSummary: 'if-reported',
    skillCommands: { source: 'cli', invocation: 'slash' },
    promptSuggestion: ACP_PROMPT_SUGGESTION_UNAVAILABLE,
    forkCapabilities: ACP_FORK_CAPABILITIES
  },
  {
    ...minimaxCli,
    compactionSummary: 'if-reported',
    skillCommands: { source: 'acp', invocation: 'slash' },
    promptSuggestion: ACP_PROMPT_SUGGESTION_UNAVAILABLE,
    forkCapabilities: ACP_FORK_CAPABILITIES,
    requiresActiveModelForSubscriptionUsage: true
  },
  {
    ...cursorPreset,
    compactionSummary: 'available',
    skillCommands: { source: 'workspace', invocation: 'namespaced' },
    promptSuggestion: { source: 'unavailable', reason: 'Cursor SDK exposes no native prompt suggestion API' },
    forkCapabilities: FORK_UNAVAILABLE_CAPABILITIES,
    supportsSessionRestoreCheck: true
  },
  {
    ...kimiCli,
    compactionSummary: 'if-reported',
    skillCommands: { source: 'acp', invocation: 'namespaced' },
    promptSuggestion: ACP_PROMPT_SUGGESTION_UNAVAILABLE,
    forkCapabilities: ACP_FORK_CAPABILITIES
  },
  {
    ...qwenCli,
    compactionSummary: 'if-reported',
    skillCommands: { source: 'acp', invocation: 'slash' },
    promptSuggestion: { source: 'acp' },
    forkCapabilities: ACP_FORK_CAPABILITIES,
    modelPicker: { hideWhenCurrentOnly: true, ignoreLiveModelsInCatalogPicker: true }
  },
  {
    ...openCodeCli,
    compactionSummary: 'available',
    skillCommands: { source: 'cli', invocation: 'skill-tool' },
    promptSuggestion: ACP_PROMPT_SUGGESTION_UNAVAILABLE,
    forkCapabilities: ACP_FORK_CAPABILITIES
  },
  {
    ...openClawCli,
    compactionSummary: 'if-reported',
    skillCommands: { source: 'unavailable', reason: 'Gateway ACP exposes no verified Skill command identity' },
    promptSuggestion: ACP_PROMPT_SUGGESTION_UNAVAILABLE,
    forkCapabilities: ACP_FORK_CAPABILITIES
  },
  {
    ...dshCli,
    compactionSummary: 'if-reported',
    skillCommands: { source: 'unavailable', reason: 'ACP does not publish a verified Skill command catalog' },
    promptSuggestion: ACP_PROMPT_SUGGESTION_UNAVAILABLE,
    forkCapabilities: ACP_FORK_CAPABILITIES
  },
  {
    ...kiroCli,
    compactionSummary: 'if-reported',
    skillCommands: { source: 'acp', invocation: 'slash' },
    promptSuggestion: ACP_PROMPT_SUGGESTION_UNAVAILABLE,
    forkCapabilities: ACP_FORK_CAPABILITIES
  },
  {
    ...qoderGlobalCli,
    compactionSummary: 'if-reported',
    skillCommands: { source: 'cli', invocation: 'slash' },
    promptSuggestion: ACP_PROMPT_SUGGESTION_UNAVAILABLE,
    forkCapabilities: ACP_FORK_CAPABILITIES
  },
  {
    ...qoderCli,
    compactionSummary: 'if-reported',
    skillCommands: { source: 'cli', invocation: 'slash' },
    promptSuggestion: ACP_PROMPT_SUGGESTION_UNAVAILABLE,
    forkCapabilities: ACP_FORK_CAPABILITIES
  },
  {
    ...traeCli,
    compactionSummary: 'if-reported',
    skillCommands: { source: 'unavailable', reason: 'ACP Skill identity requires an authenticated session to verify' },
    promptSuggestion: ACP_PROMPT_SUGGESTION_UNAVAILABLE,
    forkCapabilities: ACP_FORK_CAPABILITIES
  },
  {
    ...hermesCli,
    compactionSummary: 'if-reported',
    skillCommands: { source: 'unavailable', reason: 'ACP publishes controls without verified Skill command entries' },
    promptSuggestion: ACP_PROMPT_SUGGESTION_UNAVAILABLE,
    forkCapabilities: ACP_FORK_CAPABILITIES
  },
  {
    ...clineCli,
    compactionSummary: 'if-reported',
    skillCommands: { source: 'unavailable', reason: 'ACP did not publish a Skill command catalog' },
    promptSuggestion: ACP_PROMPT_SUGGESTION_UNAVAILABLE,
    forkCapabilities: ACP_FORK_CAPABILITIES
  },
  {
    id: 'kilo',
    compactionSummary: 'if-reported',
    skillCommands: { source: 'cli', invocation: 'slash' },
    promptSuggestion: ACP_PROMPT_SUGGESTION_UNAVAILABLE,
    forkCapabilities: ACP_FORK_CAPABILITIES,
    modelConfig: { tool: 'kilo', target: 'kilo-config', overrides: ['KILO_CONFIG', 'KILO_CONFIG_CONTENT'] },
    modelSupport: {
      endpoints: ['anthropic-messages', 'google-generate-content', 'openai-chat-completions', 'openai-responses']
    },
    launchBinding: { kind: 'config-content', variable: 'KILO_CONFIG_CONTENT' },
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
    id: 'mimocode',
    compactionSummary: 'if-reported',
    skillCommands: { source: 'cli', invocation: 'slash' },
    promptSuggestion: ACP_PROMPT_SUGGESTION_UNAVAILABLE,
    forkCapabilities: ACP_FORK_CAPABILITIES,
    modelConfig: {
      tool: 'mimocode',
      target: 'mimocode-config',
      overrides: ['MIMOCODE_CONFIG', 'MIMOCODE_CONFIG_DIR', 'MIMOCODE_HOME', 'MIMOCODE_CONFIG_CONTENT']
    },
    modelSupport: {
      endpoints: ['anthropic-messages', 'google-generate-content', 'openai-chat-completions', 'openai-responses']
    },
    launchBinding: { kind: 'config-content', variable: 'MIMOCODE_CONFIG_CONTENT' },
    permissionMode: { values: { build: 'default', plan: 'plan' } },
    terminalArgs: [],
    loginArgs: ['auth', 'login'],
    externalCredentialMethods: ['mimocode-login'],
    name: 'MiMoCode',
    protocol: 'acp',
    executable: 'mimo',
    args: ['acp'],
    npmPackage: '@mimo-ai/cli',
    helpUrl: 'https://platform.xiaomimimo.com'
  },
  {
    ...gooseCli,
    compactionSummary: 'if-reported',
    skillCommands: { source: 'unavailable', reason: 'ACP session creation did not expose a catalog' },
    promptSuggestion: ACP_PROMPT_SUGGESTION_UNAVAILABLE,
    forkCapabilities: ACP_FORK_CAPABILITIES
  },
  {
    ...codeBuddyCli,
    compactionSummary: 'if-reported',
    skillCommands: { source: 'acp', invocation: 'slash' },
    promptSuggestion: {
      source: 'unavailable',
      reason: 'CodeBuddy --acp uses the headless bundle where PromptSuggestionStopHook is not loaded'
    },
    forkCapabilities: ACP_FORK_CAPABILITIES
  },
  {
    id: 'auggie',
    compactionSummary: 'if-reported',
    skillCommands: { source: 'unavailable', reason: 'ACP did not publish a Skill command catalog' },
    promptSuggestion: ACP_PROMPT_SUGGESTION_UNAVAILABLE,
    forkCapabilities: ACP_FORK_CAPABILITIES,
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
    promptSuggestion: ACP_PROMPT_SUGGESTION_UNAVAILABLE,
    forkCapabilities: ACP_FORK_CAPABILITIES
  },
  {
    ...factoryCli,
    compactionSummary: 'if-reported',
    skillCommands: { source: 'unavailable', reason: 'ACP did not publish a Skill command catalog' },
    promptSuggestion: ACP_PROMPT_SUGGESTION_UNAVAILABLE,
    forkCapabilities: ACP_FORK_CAPABILITIES
  },
  {
    id: 'devin',
    compactionSummary: 'if-reported',
    skillCommands: { source: 'acp', invocation: 'slash' },
    promptSuggestion: ACP_PROMPT_SUGGESTION_UNAVAILABLE,
    forkCapabilities: ACP_FORK_CAPABILITIES,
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
    forkCapabilities: ACP_FORK_CAPABILITIES
  },
  {
    ...vibeCli,
    compactionSummary: 'if-reported',
    skillCommands: { source: 'acp', invocation: 'slash' },
    promptSuggestion: ACP_PROMPT_SUGGESTION_UNAVAILABLE,
    forkCapabilities: ACP_FORK_CAPABILITIES
  },
  {
    ...ampCli,
    compactionSummary: 'if-reported',
    skillCommands: { source: 'cli', invocation: 'skill-tool' },
    promptSuggestion: ACP_PROMPT_SUGGESTION_UNAVAILABLE,
    forkCapabilities: ACP_FORK_CAPABILITIES
  },
  {
    ...piCli,
    compactionSummary: 'available',
    skillCommands: { source: 'acp', invocation: 'namespaced' },
    promptSuggestion: ACP_PROMPT_SUGGESTION_UNAVAILABLE,
    forkCapabilities: ACP_FORK_CAPABILITIES
  },
  {
    ...ompCli,
    compactionSummary: 'if-reported',
    skillCommands: { source: 'acp', invocation: 'namespaced' },
    promptSuggestion: ACP_PROMPT_SUGGESTION_UNAVAILABLE,
    forkCapabilities: ACP_FORK_CAPABILITIES
  },
  {
    ...snowCli,
    compactionSummary: 'if-reported',
    skillCommands: { source: 'unavailable', reason: 'ACP did not publish a Skill command catalog' },
    promptSuggestion: ACP_PROMPT_SUGGESTION_UNAVAILABLE,
    forkCapabilities: ACP_FORK_CAPABILITIES
  },
  {
    ...zcodeCli,
    compactionSummary: 'if-reported',
    skillCommands: { source: 'acp', invocation: 'slash' },
    promptSuggestion: ACP_PROMPT_SUGGESTION_UNAVAILABLE,
    forkCapabilities: ACP_FORK_CAPABILITIES
  },
  {
    ...deepAgentsCli,
    compactionSummary: 'if-reported',
    skillCommands: { source: 'unavailable', reason: 'ACP publishes controls without verified Skill command entries' },
    promptSuggestion: ACP_PROMPT_SUGGESTION_UNAVAILABLE,
    forkCapabilities: ACP_FORK_CAPABILITIES
  },
  {
    ...glmCli,
    retired: true,
    compactionSummary: 'unavailable',
    skillCommands: { source: 'retired', reason: 'Retired preset' },
    promptSuggestion: RETIRED_PROMPT_SUGGESTION,
    forkCapabilities: FORK_UNAVAILABLE_CAPABILITIES
  },
  {
    ...grokCli,
    compactionSummary: 'if-reported',
    skillCommands: { source: 'acp', invocation: 'slash' },
    promptSuggestion: { source: 'acp' },
    forkCapabilities: ACP_FORK_CAPABILITIES
  },
  {
    id: 'command-code',
    compactionSummary: 'if-reported',
    skillCommands: { source: 'cli', invocation: 'namespaced' },
    promptSuggestion: ACP_PROMPT_SUGGESTION_UNAVAILABLE,
    forkCapabilities: ACP_FORK_CAPABILITIES,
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
    forkCapabilities: ACP_FORK_CAPABILITIES,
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
    promptSuggestion: ACP_PROMPT_SUGGESTION_UNAVAILABLE,
    forkCapabilities: ACP_FORK_CAPABILITIES
  },
  {
    ...museCodeCli,
    compactionSummary: 'if-reported',
    skillCommands: { source: 'cli', invocation: 'slash' },
    promptSuggestion: ACP_PROMPT_SUGGESTION_UNAVAILABLE,
    forkCapabilities: ACP_FORK_CAPABILITIES
  },
  {
    id: 'cortex-code',
    compactionSummary: 'if-reported',
    skillCommands: { source: 'acp', invocation: 'slash' },
    promptSuggestion: ACP_PROMPT_SUGGESTION_UNAVAILABLE,
    forkCapabilities: ACP_FORK_CAPABILITIES,
    permissionMode: { values: { standard: 'default', plan: 'plan', bypass: 'bypassPermissions' } },
    name: 'Cortex Code',
    protocol: 'acp',
    executable: 'cortex',
    args: ['acp', 'serve'],
    helpUrl: 'https://docs.snowflake.com/en/user-guide/cortex-code/cortex-code'
  },
  {
    id: 'maki',
    compactionSummary: 'if-reported',
    skillCommands: { source: 'unavailable', reason: 'ACP did not publish a Skill command catalog' },
    promptSuggestion: ACP_PROMPT_SUGGESTION_UNAVAILABLE,
    forkCapabilities: ACP_FORK_CAPABILITIES,
    permissionMode: { values: { build: 'default', plan: 'plan' }, legacyPlan: true },
    name: 'Maki',
    protocol: 'acp',
    executable: 'maki',
    args: ['acp'],
    terminalArgs: [],
    loginArgs: ['auth', 'login'],
    helpUrl: 'https://maki.sh/docs/acp/'
  },
  {
    ...poolsideCli,
    retired: true,
    compactionSummary: 'unavailable',
    skillCommands: { source: 'retired', reason: 'Retired preset' },
    promptSuggestion: RETIRED_PROMPT_SUGGESTION,
    forkCapabilities: FORK_UNAVAILABLE_CAPABILITIES
  }
]

export function getLocalAgentPreset(presetId: string | undefined): LocalAgentPreset | undefined {
  return LOCAL_AGENT_PRESETS.find((preset) => preset.id === presetId)
}

const CODE_CLI_VALUES: ReadonlySet<string> = new Set(Object.values(CodeCli))

export function getLocalAgentCliToolId(presetId: string | undefined): CodeCli | undefined {
  const preset = getLocalAgentPreset(presetId)
  if (!preset || !('legacyCliId' in preset) || typeof preset.legacyCliId !== 'string') return undefined
  return CODE_CLI_VALUES.has(preset.legacyCliId) ? (preset.legacyCliId as CodeCli) : undefined
}

export function resolveLocalAgentIconId(presetId: string | undefined): string | undefined {
  return getLocalAgentCliToolId(presetId) ?? getLocalAgentPreset(presetId)?.id
}
