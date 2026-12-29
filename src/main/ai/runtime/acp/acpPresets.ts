import { mkdtemp } from 'node:fs/promises'

import { parse as parseYaml } from 'yaml'

import { application } from '@application'
import type { RuntimeAccountResult, SubscriptionUsageResult } from '@cherrystudio/agent-runtime'
import type {
  AcpGatewayModel,
  AcpHostBinary,
  AcpLaunch,
  AcpModelSelection,
  AcpModelSelectionContext
} from '@cherrystudio/agent-runtime-acp/profile'
import { extractAcpTextFromOutput, projectAcpToolInput } from '@cherrystudio/agent-runtime-acp/tools'
import {
  readNegotiatedAcpUsage,
  type AcpAccountReader,
  type AcpHarnessAdapter,
  type AcpModelCatalogReader,
  type AcpSubscriptionUsageReader
} from '@cherrystudio/agent-runtime-acp/v1'
import { ampAcpAdapter, ampSubscriptionUsage, readAmpSkills } from '@cherrystudio/agent-runtime-amp-acp'
import { ampCli } from '@cherrystudio/agent-runtime-amp-acp/cli'
import {
  antigravityPreset,
  createAntigravityAdapter,
  readAntigravitySubscriptionUsage
} from '@cherrystudio/agent-runtime-antigravity-acp'
import { antigravityCli } from '@cherrystudio/agent-runtime-antigravity-acp/cli'
import { clinePreset } from '@cherrystudio/agent-runtime-cline-acp'
import { codeBuddyPreset } from '@cherrystudio/agent-runtime-codebuddy-acp'
import {
  copilotAcpAdapter,
  copilotModelProfile,
  readCopilotAccount,
  readCopilotSkills,
  readCopilotSubscriptionUsage
} from '@cherrystudio/agent-runtime-copilot-acp'
import { copilotCli } from '@cherrystudio/agent-runtime-copilot-acp/cli'
import { deepAgentsPreset } from '@cherrystudio/agent-runtime-deepagents-acp'
import { dshEnvironment, dshPreset, prepareDshChat } from '@cherrystudio/agent-runtime-deepseek-harness-acp'
import {
  factoryAcpAdapter,
  factoryModelProfile,
  readFactoryAccount,
  readFactorySubscriptionUsage
} from '@cherrystudio/agent-runtime-factory-acp'
import { factoryCli } from '@cherrystudio/agent-runtime-factory-acp/cli'
import { glmModelProfile, readGlmSubscriptionUsage } from '@cherrystudio/agent-runtime-glm-acp'
import { glmCli } from '@cherrystudio/agent-runtime-glm-acp/cli'
import { goosePreset } from '@cherrystudio/agent-runtime-goose-acp'
import {
  createGrokAcpAdapter,
  grokModelProfile,
  readGrokAccount,
  readGrokModelCatalog,
  readGrokSubscriptionUsage
} from '@cherrystudio/agent-runtime-grok-acp'
import { grokCli } from '@cherrystudio/agent-runtime-grok-acp/cli'
import { hermesPreset } from '@cherrystudio/agent-runtime-hermes-acp'
import { applyJunieGatewayModel } from '@cherrystudio/agent-runtime-junie-acp'
import { junieCli } from '@cherrystudio/agent-runtime-junie-acp/cli'
import { createKimiAcpAdapter, kimiModelProfile, readKimiAccount } from '@cherrystudio/agent-runtime-kimi-acp'
import { kimiCli } from '@cherrystudio/agent-runtime-kimi-acp/cli'
import { kiroAcpAdapter, readKiroSubscriptionUsage } from '@cherrystudio/agent-runtime-kiro-acp'
import { kiroCli } from '@cherrystudio/agent-runtime-kiro-acp/cli'
import { minimaxPreset, readMiniMaxSubscriptionUsage } from '@cherrystudio/agent-runtime-minimax-acp'
import { minimaxCli } from '@cherrystudio/agent-runtime-minimax-acp/cli'
import { readMuseSkills, readMuseSubscriptionUsage } from '@cherrystudio/agent-runtime-muse-code-acp'
import { museCodeCli } from '@cherrystudio/agent-runtime-muse-code-acp/cli'
import { ompAcpAdapter, ompModelProfile } from '@cherrystudio/agent-runtime-omp-acp'
import { attachOpenClawGateway, openClawPreset, openClawEnvironment } from '@cherrystudio/agent-runtime-openclaw-acp'
import {
  kiloAcpAdapter,
  kiloModelProfile,
  readKiloSkills,
  mimoCodeAcpAdapter,
  mimoCodeModelProfile,
  openCodeAcpAdapter,
  openCodeModelProfile,
  readOpenCodeGoSubscriptionUsage,
  readOpenCodeSkills
} from '@cherrystudio/agent-runtime-opencode-acp'
import { openCodeCli } from '@cherrystudio/agent-runtime-opencode-acp/cli'
import { piAcpAdapter, piModelProfile, preparePiAcpLaunch } from '@cherrystudio/agent-runtime-pi-acp'
import { poolsidePreset } from '@cherrystudio/agent-runtime-poolside-acp'
import { readQoderSkills, readQoderSubscriptionUsage } from '@cherrystudio/agent-runtime-qoder-acp'
import { qoderCli, qoderGlobalCli } from '@cherrystudio/agent-runtime-qoder-acp/cli'
import { createQwenAcpAdapter, qwenPreset, readQwenAccount } from '@cherrystudio/agent-runtime-qwen-acp'
import { snowPreset } from '@cherrystudio/agent-runtime-snow-acp'
import { readVibeAccount, vibeAcpAdapter, vibeModelProfile } from '@cherrystudio/agent-runtime-vibe-acp'
import { zcodePreset } from '@cherrystudio/agent-runtime-zcode-acp'
import type { AgentPermissionMode } from '@cherrystudio/agent-runtime/cli'
import { runUsageCommand, type LaunchSpec, type SpawnStdio } from '@cherrystudio/agent-runtime/stdio'
import type { CliModelBinding } from '@main/ai/runtime/cli/cliModelProfile'
import { requireLaunchRuntime, type PrepareCliCommand } from '@main/ai/runtime/cli/cliProgram'
import type { DispatchDecision } from '@main/ai/toolApproval/ToolApprovalRegistry'
import { t } from '@main/i18n'
import { findExecutableInEnv } from '@main/utils/commandResolver'
import {
  getLocalAgentLaunchMode,
  getLocalPermissionChoice,
  type LocalAgentConfiguration,
  type LocalAgentSelection,
  usesPresetAcpLaunch
} from '@shared/ai/localAgent'
import { NativeQuestionReplySchema } from '@shared/ai/nativeInteraction'
import type { CliConfigTarget } from '@shared/cliConfig'
import { CLI_API_GATEWAY_PROVIDER_ID, CodeCli } from '@shared/types/codeCli'

import { readAntigravityCheckpoint } from './antigravityCheckpoint'
import { createAntigravityTranscriptWatcher } from './antigravitySubagent'
import { createKimiSubagentWatcher, resolveKimiHome } from './kimiSubagent'
import { readKiroQuotaIdentity } from './kiroQuotaIdentity'
import { createQwenSubagentWatcher, resolveQwenProjectsDir } from './qwenSubagent'

export type RequestDecision = <T>(
  target: { sessionId: string; toolCallId: string },
  tool: 'AskUserQuestion' | 'ExitPlanMode',
  input: Record<string, unknown>,
  signal: AbortSignal,
  settle: (decision: DispatchDecision) => { reply: T; output: unknown }
) => Promise<T>

export interface AcpChatGateway {
  contextWindow?: number
  dispose(): Promise<void>
  modelSwitch?: {
    contextWindow?: number
    pending(): { id: string; contextWindow?: number; authorize(): boolean } | undefined
  }
}

type DesktopAcpPreset = {
  account?:
    | { transport: 'acp'; read: AcpAccountReader; args?: readonly string[] }
    | {
        transport: 'cli'
        read(launch: LaunchSpec, spawn: SpawnStdio, signal: AbortSignal): Promise<RuntimeAccountResult>
      }
  subscriptionUsage?:
    | { transport: 'acp'; read: AcpSubscriptionUsageReader }
    | (({ transport: 'cli'; executable: string } | { transport: 'terminal' }) & {
        read(
          launch: LaunchSpec & { readonly model?: string },
          spawn: SpawnStdio,
          signal: AbortSignal
        ): Promise<SubscriptionUsageResult>
      })
  readModelCatalog?: AcpModelCatalogReader
  readSkills?(
    launch: LaunchSpec,
    spawn: SpawnStdio,
    signal: AbortSignal
  ): Promise<readonly { name: string; description: string; descriptionPrefix?: true }[]>
  protocol?: AcpHarnessAdapter | ((decide: RequestDecision, launch: AcpLaunch) => AcpHarnessAdapter)
  selectModel?(configured: string | undefined, launch: AcpLaunch, context?: AcpModelSelectionContext): AcpModelSelection
  catalogId?(model: string, available: readonly string[]): string
  defaultEnv?(): Record<string, string>
  automationName?(name: string, input: unknown): string | undefined
  sessionMeta?(mcpServerNames: readonly string[]): Record<string, unknown> | undefined
  hostBinary?: AcpHostBinary
  prepareCommand?: PrepareCliCommand
  prepareLoginCommand?: (command: AcpLaunch & { executable: string }) => AcpLaunch & { executable: string }
  applyGatewayModel?(launch: AcpLaunch, gateway: AcpGatewayModel): void | Promise<{ dispose(): Promise<void> }>
  supportsManagedGateway?(
    config: Pick<LocalAgentConfiguration, 'presetId' | 'executableOverride' | 'args' | 'env'>
  ): boolean
  sessionMcp?: 'unsupported'
  acquireGateway?(
    overrides: Record<string, string>,
    launch: AcpLaunch,
    signal: AbortSignal
  ): Promise<{ dispose(): Promise<void> } | undefined>
  prepareChat?(
    config: LocalAgentConfiguration,
    launch: AcpLaunch,
    sessionId: string,
    permissionMode?: AgentPermissionMode,
    sessionModelOverride?: boolean
  ): Promise<{
    gateway?: AcpChatGateway
    mode: LocalAgentSelection & { application: 'reconnect' }
  }>
  chatConfigSignature?(
    config: LocalAgentConfiguration,
    liveGatewayModel?: boolean,
    sessionModelOverride?: boolean
  ): string | undefined
} & CliModelBinding

const presets: ReadonlyMap<string, DesktopAcpPreset> = new Map<string, DesktopAcpPreset>([
  [deepAgentsPreset.id, deepAgentsPreset],
  [
    junieCli.id,
    {
      async applyGatewayModel(launch, gateway) {
        return applyJunieGatewayModel(launch, gateway, await mkdtemp(application.getPath('app.temp', 'junie-acp-')))
      }
    }
  ],
  [
    grokCli.id,
    {
      profile: grokModelProfile,
      account: { transport: 'acp', read: readGrokAccount },
      readModelCatalog: readGrokModelCatalog,
      subscriptionUsage: { transport: 'acp', read: readGrokSubscriptionUsage },
      protocol: (decide) =>
        createGrokAcpAdapter({
          ask: (target, input, signal, settle) =>
            decide(target, 'AskUserQuestion', input, signal, (decision) =>
              settle(decision.approved ? NativeQuestionReplySchema.safeParse(decision.updatedInput).data : undefined)
            ),
          reviewPlan: (target, input, signal) =>
            decide(target, 'ExitPlanMode', input, signal, (reply) => ({
              reply: {
                approved: reply.approved,
                reason: reply.reason,
                ...(reply.reasonSource === 'user' ? { reasonSource: 'user' as const } : {})
              },
              output: { approved: reply.approved, reason: reply.reason }
            }))
        })
    }
  ],
  [
    openCodeCli.id,
    {
      profile: openCodeModelProfile,
      readSkills: readOpenCodeSkills,
      protocol: openCodeAcpAdapter,
      subscriptionUsage: { transport: 'cli', executable: openCodeCli.executable, read: readOpenCodeGoSubscriptionUsage }
    }
  ],
  ['kilo', { profile: kiloModelProfile, readSkills: readKiloSkills, protocol: kiloAcpAdapter }],
  ['mimocode', { profile: mimoCodeModelProfile, protocol: mimoCodeAcpAdapter }],
  [
    glmCli.id,
    {
      profile: glmModelProfile,
      subscriptionUsage: { transport: 'acp', read: readGlmSubscriptionUsage }
    }
  ],
  [
    kimiCli.id,
    {
      protocol: (_decide, launch) =>
        createKimiAcpAdapter({
          watchSubagents: createKimiSubagentWatcher(() =>
            resolveKimiHome(launch.env, application.getPath('external.kimi.home'))
          )
        }),
      profile: kimiModelProfile,
      account: { transport: 'acp', read: readKimiAccount },
      subscriptionUsage: { transport: 'acp', read: readNegotiatedAcpUsage }
    }
  ],
  ['omp', { protocol: ompAcpAdapter, profile: ompModelProfile }],
  [
    copilotCli.id,
    {
      protocol: copilotAcpAdapter,
      profile: copilotModelProfile,
      readSkills: readCopilotSkills,
      account: { transport: 'cli', read: readCopilotAccount },
      subscriptionUsage: { transport: 'cli', executable: copilotCli.executable, read: readCopilotSubscriptionUsage }
    }
  ],
  [
    factoryCli.id,
    {
      protocol: factoryAcpAdapter,
      profile: factoryModelProfile,
      account: { transport: 'acp', read: readFactoryAccount, args: factoryCli.accountArgs },
      subscriptionUsage: { transport: 'cli', executable: factoryCli.executable, read: readFactorySubscriptionUsage }
    }
  ],
  [
    ampCli.id,
    {
      protocol: ampAcpAdapter,
      async readSkills(launch, spawn, signal) {
        const executable = await findExecutableInEnv(ampCli.terminalCli.executable, { env: launch.env, signal })
        return executable ? readAmpSkills({ ...launch, executable }, spawn, signal) : []
      },
      subscriptionUsage: ampSubscriptionUsage
    }
  ],
  [
    qoderCli.id,
    {
      readSkills: readQoderSkills,
      subscriptionUsage: {
        transport: 'cli',
        executable: qoderCli.executable,
        read: (launch, spawn, signal) => readQoderSubscriptionUsage('cn', launch, spawn, signal)
      }
    }
  ],
  [
    'mistral-vibe',
    { protocol: vibeAcpAdapter, profile: vibeModelProfile, account: { transport: 'acp', read: readVibeAccount } }
  ],
  [
    'pi-acp',
    {
      protocol: piAcpAdapter,
      profile: piModelProfile,
      prepareCommand: (command) =>
        preparePiAcpLaunch(command, {
          requireRuntime: requireLaunchRuntime,
          bridgeEntry: () => application.getPath('app.pi_acp.file')
        })
    }
  ],
  [
    openClawPreset.id,
    {
      ...openClawPreset,
      defaultEnv: () =>
        openClawEnvironment(
          application.getPath('external.openclaw.config'),
          application.getPath('external.openclaw.config', 'openclaw.json')
        ),
      acquireGateway: (env, launch, signal) =>
        attachOpenClawGateway(env, launch, () => application.get('OpenClawService').acquireGateway(signal))
    }
  ],
  [
    antigravityPreset.id,
    {
      selectModel: antigravityPreset.selectModel,
      // Antigravity 1.5.26+ lazy-loads ACP MCP tools unless the server opts in.
      sessionMeta: (mcpServerNames) =>
        mcpServerNames.length > 0 ? { antigravity: { eagerMcpServers: [...mcpServerNames] } } : undefined,
      protocol: (_decide, launch) => {
        const home = application.getPath('sys.home')
        if (
          (launch.env.HOME && launch.env.HOME !== home) ||
          (launch.env.USERPROFILE && launch.env.USERPROFILE !== home) ||
          launch.args.some((arg) => /^--?(?:gemini[-_]dir|app[-_]data[-_]dir|cli[-_]dir[-_]name)(?:=|$)/.test(arg))
        )
          return antigravityPreset.protocol
        return createAntigravityAdapter({
          readCheckpoint: (sessionId, after) => {
            if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(sessionId)) return
            return readAntigravityCheckpoint(
              application.getPath('external.antigravity.conversations', `${sessionId}.db`),
              sessionId,
              after
            )
          },
          watchTranscript: createAntigravityTranscriptWatcher(() => application.getPath('external.antigravity.brain'))
        })
      },
      subscriptionUsage: {
        transport: 'cli',
        executable: antigravityCli.executable,
        read: readAntigravitySubscriptionUsage
      }
    }
  ],
  [
    dshPreset.id,
    {
      ...dshPreset,
      supportsManagedGateway: (config) => !config.env.DSH_HOME && usesPresetAcpLaunch(config),
      defaultEnv: () => dshEnvironment(application.getPath('external.deepseek_harness.config')),
      prepareChat: (config, launch, sessionId, permissionMode, sessionModelOverride) => {
        const catalog = getLocalAgentLaunchMode(config)
        const choice = permissionMode && getLocalPermissionChoice(catalog, permissionMode)
        const overrideSelection =
          config.sourceModelViaGateway && config.sourceModelId
            ? ({ kind: 'cherry', modelId: config.sourceModelId } as const)
            : sessionModelOverride && config.nativeModel
              ? ({ kind: 'native', modelId: config.nativeModel } as const)
              : undefined
        if (overrideSelection?.kind === 'cherry' && config.env.DSH_HOME) {
          throw new Error(t('deepseek_harness.gateway_requires_default_profile'))
        }
        return prepareDshChat(
          config.env,
          launch,
          catalog && choice ? { configId: catalog.id, value: choice.value } : undefined,
          (defaultProfile) =>
            application
              .get('DeepSeekHarnessService')
              .prepareAgent(defaultProfile ? sessionId : undefined, overrideSelection)
        )
      },
      chatConfigSignature: (config, liveGatewayModel, sessionModelOverride) => {
        if (config.sourceModelViaGateway && config.sourceModelId) {
          return JSON.stringify({ sessionGatewayModel: config.sourceModelId })
        }
        if (sessionModelOverride && config.nativeModel) {
          return JSON.stringify({ sessionNativeModel: config.nativeModel })
        }
        const state = application.getExisting?.('PreferenceService')?.get?.('feature.code_cli.configs')?.[
          CodeCli.DEEPSEEK_HARNESS
        ]
        const gateway = state?.providers?.[CLI_API_GATEWAY_PROVIDER_ID]
        if (!liveGatewayModel || state?.current !== CLI_API_GATEWAY_PROVIDER_ID || !gateway?.modelId) {
          return JSON.stringify(state ?? null)
        }
        return JSON.stringify({
          ...state,
          providers: { ...state.providers, [CLI_API_GATEWAY_PROVIDER_ID]: { ...gateway, modelId: null } }
        })
      }
    }
  ],
  [clinePreset.id, clinePreset],
  [goosePreset.id, goosePreset],
  [poolsidePreset.id, poolsidePreset],
  [codeBuddyPreset.id, codeBuddyPreset],
  [snowPreset.id, snowPreset],
  [
    qoderGlobalCli.id,
    {
      readSkills: readQoderSkills,
      subscriptionUsage: {
        transport: 'cli',
        executable: qoderGlobalCli.executable,
        read: (launch, spawn, signal) => readQoderSubscriptionUsage('global', launch, spawn, signal)
      }
    }
  ],
  [
    qwenPreset.id,
    {
      ...qwenPreset,
      account: { transport: 'cli', read: readQwenAccount },
      protocol: (_decide, launch) =>
        createQwenAcpAdapter({
          watchSubagents: createQwenSubagentWatcher(() =>
            resolveQwenProjectsDir(launch.env, application.getPath('external.qwen.projects'))
          )
        })
    }
  ],
  [hermesPreset.id, hermesPreset],
  [
    kiroCli.id,
    {
      protocol: kiroAcpAdapter,
      subscriptionUsage: {
        transport: 'cli',
        executable: kiroCli.executable,
        read: (launch, _spawn, signal) => readKiroSubscriptionUsage(() => readKiroQuotaIdentity(launch.env), signal)
      }
    }
  ],
  [
    museCodeCli.id,
    {
      readSkills: readMuseSkills,
      subscriptionUsage: { transport: 'cli', executable: museCodeCli.executable, read: readMuseSubscriptionUsage }
    }
  ],
  [
    minimaxPreset.id,
    {
      ...minimaxPreset,
      subscriptionUsage: {
        transport: 'cli',
        executable: minimaxCli.executable,
        read: ({ model, env }, _spawn, signal) => {
          if (
            env.__MAVIS_RUNTIME_PROFILE ||
            env.__MAVIS_RUNTIME_DATA_DIR ||
            (!env.MINIMAX_DATA_DIR && !env.MAVIS_DATA_DIR && env.HOME !== application.getPath('sys.home')) ||
            env.MINIMAX_API_KEY ||
            env.MINIMAX_CN_API_KEY
          )
            return Promise.resolve({ status: 'unsupported' })
          return readMiniMaxSubscriptionUsage(
            model,
            env.MAVIS_REGION,
            async () => {
              const [file] = await application.get('CodeCliService').readConfigFiles(['minimax-config'], { ...env })
              return file?.content ? parseYaml(file.content) : undefined
            },
            signal
          )
        }
      }
    }
  ],
  [zcodePreset.id, zcodePreset],
  [
    'command-code',
    {
      async readSkills(launch, spawn, signal) {
        const result = await runUsageCommand(
          { ...launch, args: ['skills', 'list'], env: { ...launch.env, NO_COLOR: '1' } },
          spawn,
          AbortSignal.any([signal, AbortSignal.timeout(8000)])
        )
        if (!result.ok) return []
        return [...result.stdout.matchAll(/^ {2}([a-z0-9-]+) · ([^\r\n]*)\r?$/gm)].map(([, name, description]) =>
          description.endsWith('...')
            ? { name, description: description.slice(0, -3), descriptionPrefix: true }
            : { name, description }
        )
      },
      protocol: {
        projectToolCall(tool, output) {
          if (tool.kind !== 'edit' || tool.status !== 'completed') return
          const edit = projectAcpToolInput(tool, output)
          if (edit.kind !== 'edit' || !edit.filePath || !edit.newString || edit.replaceAll) return
          const text = extractAcpTextFromOutput(output ?? tool.content)
          const header = `Edited ${edit.filePath} (1 replacement)\n\n`
          if (!text?.startsWith(header)) return
          // Only a complete numbered file can establish that the replacement is unique.
          const [summary, ...lines] = text.slice(header.length).split('\n')
          if (
            summary !== `Snippet (lines 1-${lines.length} of ${lines.length}):` ||
            !lines.every((line, i) => line.startsWith(`${i + 1}\t`))
          )
            return
          const file = lines.map((line) => line.slice(line.indexOf('\t') + 1)).join('\n')
          const offset = file.indexOf(edit.newString)
          if (offset < 0 || offset !== file.lastIndexOf(edit.newString)) return
          return { ...edit, newStartLine: file.slice(0, offset).split('\n').length }
        },
        bind: () => ({
          // Command Code reserves this namespace for Skills that need a distinct name.
          describeCommand: ({ name, input }) => {
            if (/^skill:\S+$/.test(name)) return { skill: true }
            if (name === 'compact') return { argsAsMessage: true }
            if (name !== 'herdr' && input?.hint === 'arguments') return { submitAsMessage: true }
            return undefined
          },
          postSettleContinuation: true
        })
      }
    }
  ],
  [
    'devin',
    {
      protocol: {
        bind: () => ({
          describeCommand: ({ name, _meta }) => {
            if (_meta?.['cognition.ai/category'] === 'Skills') return { skill: true }
            if (name === 'ask' || name === 'code' || name === 'smart' || name === 'bypass' || name === 'fast') {
              return { argsAsMessage: true }
            }
            if (name === 'recap') return { submitAsMessage: true }
            return undefined
          }
        })
      }
    }
  ],
  [
    'atomcode',
    {
      protocol: {
        bind: () => ({
          describeCommand: ({ name, input }) => {
            if (name === 'compact') return { argsAsMessage: true }
            if (
              name === 'init' ||
              name === 'review' ||
              name === 'worklog' ||
              input?.hint === '[命令参数]' ||
              input?.hint === '[给它的话]'
            ) {
              return { submitAsMessage: true }
            }
            return undefined
          }
        })
      }
    }
  ],
  [
    'cortex-code',
    {
      protocol: {
        bind: () => ({
          describeCommand: ({ _meta }) => (_meta?.type === 'skill' ? { skill: true } : undefined)
        })
      }
    }
  ],
  [
    'maki',
    {
      // Maki titles an MCP approval `<server>.<tool>: <input JSON>`, and a subagent's `<its name>: <tool>: <input>`.
      automationName(name) {
        const automationTool = /^automation(?:_[0-9a-f]{12})?\.(js|reset): \{/.exec(name)?.[1]
        if (automationTool) return 'mcp__automation__' + automationTool
        const subagentTool =
          /^cherry[-_]subagents(?:_[0-9a-f]{12})?\.(agent_list|agent_delegate|delegation_cancel|delegation_respond_approval): \{/i.exec(
            name
          )?.[1]
        return subagentTool && 'mcp__cherry-subagents__' + subagentTool.toLowerCase()
      },
      protocol: {
        bind: () => ({
          // Besides compact, Maki only lists custom commands and MCP prompts, and those start a model turn.
          describeCommand: ({ name }) => (name === 'compact' ? { argsAsMessage: true } : { submitAsMessage: true })
        })
      }
    }
  ]
])

export function acpPreset(id: string | undefined): DesktopAcpPreset | undefined {
  return id ? presets.get(id) : undefined
}

export function bindAcpHarness(id: string | undefined, decide: RequestDecision, launch: AcpLaunch) {
  const protocol = acpPreset(id)?.protocol
  return typeof protocol === 'function' ? protocol(decide, launch) : protocol
}

const profiles = new Map(
  [...presets.values()].flatMap(({ profile }) => (profile ? [[profile.target, profile] as const] : []))
)

export function acpModelProfile(target: CliConfigTarget) {
  return profiles.get(target)
}
