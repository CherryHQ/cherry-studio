import type { PromptSection } from '@earendil-works/pi-durable'

import { application } from '@application'
import { shouldSuppressInheritedUserProfile } from '@main/ai/agents/bootstrap'
import { resolveAgentCapabilities } from '@main/ai/agents/builtin/builtinAgentCapabilities'
import type { BuiltinMcpContext } from '@main/ai/agents/builtin/builtinMcpContext'
import { collectAgentPluginContext } from '@main/ai/agents/prompt/pluginContext'
import { PromptBuilder } from '@main/ai/agents/prompt/promptContext'
import { agentHasChannelBinding } from '@main/ai/runtime/linkedNotifyChannel'
import { piRoleSkillPaths } from '@main/ai/skills/piSessionSkills'
import { DOCTOR_TOOL_NAMES } from '@main/ai/toolApproval/assistantToolNames'
import { getAppLanguage } from '@main/i18n'
import {
  allowsMcpTool,
  appMcp,
  appPlugin,
  doctorInstructions,
  isBuiltinEnabled
} from '@main/services/plugins/builtinAgentPlugins'
import { isEditablePromptSection } from '@shared/ai/agentPromptSections'
import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'
import type { AgentEntity } from '@shared/data/api/schemas/agents'
import { AGENT_WORKSPACE_TYPE, type AgentWorkspaceType } from '@shared/data/api/schemas/agentWorkspaces'

import { buildPiMcpToolName, isPiToolDisabled } from './piMcpExtension'
import { buildPiAgentPrompt } from './piPrompt'
import type { loadPiSdk } from './piSdk'

type PiSdk = Awaited<ReturnType<typeof loadPiSdk>>

/** Sections kept on isolated subagents: the workspace and the date; parent persona, skills, and MCP prompt tails stay root-only. */
const CHILD_DESKTOP_SECTION_KEYS = new Set(['project_context', 'cwd', 'current_date'])
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

/** The user's local date, which changes at most once a day so the harness re-sends it rarely. */
function describeCurrentDate(now = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, '0')
  const offset = -now.getTimezoneOffset()
  const utcOffset = `UTC${offset < 0 ? '-' : '+'}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
  const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
  return `Today is ${date} (${WEEKDAYS[now.getDay()]}) in the user's time zone, ${zone} (${utcOffset}).`
}

interface DurablePromptOptions {
  agent: Pick<AgentEntity, 'id' | 'name' | 'instructions' | 'configuration' | 'modelName' | 'type'>
  cwd: string
  workspaceType?: AgentWorkspaceType
  agentDataPath: string
  effectiveLanguage: string | null
  /** Effective turn model display name for `{{model_name}}`; defaults to `agent.modelName`. */
  modelName?: string | null
  channelLinked: boolean
  /** The `chat.gen_ui.enabled` switch. */
  genUiEnabled?: boolean
  builtin?: BuiltinMcpContext
  /** Normalized disabled tool IDs. */
  disabledTools: ReadonlySet<string>
  knowledgeBaseScope: readonly string[]
  skillPaths: readonly string[]
  mcpInstructions?: string
  /** Preview only; see `BuildAgentPromptOptions.instructionsSlot`. */
  instructionsSlot?: string
}

/** Cherry's part of a Pi Durable system prompt, shared by the runtime and the prompt preview. */
export async function buildDurablePrompt(pi: PiSdk, options: DurablePromptOptions) {
  const { agent, cwd, agentDataPath } = options
  const overrides = agent.configuration?.prompt_overrides
  const prompt = await buildPiAgentPrompt({
    workspacePath: cwd,
    agentDataPath,
    agent,
    effectiveLanguage: options.effectiveLanguage,
    modelName: options.modelName,
    instructionsSlot: options.instructionsSlot,
    channelLinked: options.channelLinked,
    genUiEnabled: options.genUiEnabled,
    builtin: options.builtin,
    toolSearchLoadsMcp: true,
    disabledTools: options.disabledTools,
    knowledgeBaseScope: options.knowledgeBaseScope,
    pluginContext: null
  })
  const agentDir = application.getPath('feature.agents.pi.root')
  const capabilities = resolveAgentCapabilities(agent)
  const disabledList = [...options.disabledTools]
  const doctorToolAvailable = DOCTOR_TOOL_NAMES.some(
    (tool) =>
      allowsMcpTool(appPlugin, appMcp, tool, disabledList) &&
      !isPiToolDisabled(options.disabledTools, buildPiMcpToolName(CHERRY_MCP_SERVER.APP, tool), {
        serverName: CHERRY_MCP_SERVER.APP,
        serverId: CHERRY_MCP_SERVER.APP,
        name: tool
      })
  )
  const mcpInstructions = [
    options.mcpInstructions,
    !options.channelLinked &&
    capabilities.hostTools?.doctor &&
    (options.builtin?.mounted.has(CHERRY_MCP_SERVER.APP) ?? isBuiltinEnabled(appPlugin.id)) &&
    doctorToolAvailable
      ? doctorInstructions(getAppLanguage())
      : undefined
  ]
    .filter(Boolean)
    .join('\n\n')
  const sealed = capabilities.environment === 'sealed'
  const isSystemWorkspace = options.workspaceType === AGENT_WORKSPACE_TYPE.SYSTEM
  const bundledSkills = piRoleSkillPaths(agent)
  const skillPaths = sealed ? bundledSkills : [...bundledSkills, ...options.skillPaths]
  const skills = pi.loadSkills({ cwd, agentDir, skillPaths, includeDefaults: false })
  const builder = new PromptBuilder()
  const sections = [
    {
      key: 'agent_identity',
      async render() {
        // Channel-linked sessions — and every session of a currently
        // channel-bound Agent, whose headless runs can deliver output to
        // channel subscribers — never receive an inherited-but-unconfirmed
        // user profile (#25615).
        const inheritedProfileMaySuppress =
          Boolean(agent.configuration?.shared_user_profile_source_agent_id) &&
          agent.configuration?.bootstrap_completed !== true &&
          agent.configuration?.bootstrap_disabled !== true
        const { text, resources } = await builder.buildMemoriesContext(agentDataPath, {
          includeUserProfile: !shouldSuppressInheritedUserProfile(
            agent.configuration,
            options.channelLinked || (inheritedProfileMaySuppress && agentHasChannelBinding(agent.id))
          )
        })
        return { text, source: { kind: 'memory-files', resources } }
      }
    },
    {
      key: 'project_context',
      render() {
        if (sealed) return undefined
        const files = pi.loadProjectContextFiles({ cwd, agentDir })
        if (!files.length) return undefined
        const entries = files.map((file) => ({
          ...file,
          text: `<project_instructions path="${file.path}">\n${file.content}\n</project_instructions>`
        }))
        return {
          text: ['Project-specific instructions and guidelines:', ...entries.map((entry) => entry.text)].join('\n\n'),
          source: {
            kind: 'memory-files',
            resources: entries.map((entry) => ({
              id: entry.path,
              name: entry.path,
              source: entry.path,
              characters: entry.text.length
            }))
          }
        }
      }
    },
    {
      key: 'skills',
      render: () => ({
        text: pi.formatSkillsForPrompt(skills.skills),
        source: { kind: 'skills', resources: pi.skillPromptResources(skills.skills) }
      })
    },
    {
      key: 'mcp_instructions',
      render: () => (mcpInstructions ? { text: mcpInstructions, source: { kind: 'mcp-instructions' } } : undefined)
    },
    { key: 'cwd', render: () => cwd.replaceAll('\\', '/') },
    {
      key: 'plugin_context',
      tag: false,
      // Skip system sandboxes like sealed Agents; keep '' on open user workspaces so absent↔present diffs patch only this slot.
      render: async () => (sealed || isSystemWorkspace ? undefined : ((await collectAgentPluginContext(cwd)) ?? ''))
    },
    { key: 'current_date', render: () => describeCurrentDate() }
  ] satisfies PromptSection[]

  // An Agent's text replaces a section only when the section renders. It keeps the section's kind for Context
  // Usage but none of the files it displaced, which were not sent.
  const resolvedSections = sections.map((section) => {
    const text = isEditablePromptSection(section.key) ? overrides?.[section.key] : undefined
    if (text === undefined) return section
    return {
      key: section.key,
      async render() {
        const content = await section.render()
        if (content === undefined) return undefined
        return typeof content === 'object' ? { text, source: { kind: content.source.kind } } : text
      }
    }
  }) satisfies PromptSection[]
  return {
    sections: resolvedSections,
    childSections: resolvedSections.filter((section) => CHILD_DESKTOP_SECTION_KEYS.has(section.key)),
    skillPaths,
    instructions: [prompt.base.kind === 'custom' ? prompt.base.content : undefined, prompt.append]
      .filter(Boolean)
      .join('\n\n'),
    mcpGuidance: prompt.mcpInstructions,
    mcpGuidanceByServer: prompt.mcpInstructionsByServer,
    blocks: prompt.blocks
  }
}
