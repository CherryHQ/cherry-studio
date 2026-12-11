import path from 'node:path'

import type { PromptSection } from '@earendil-works/pi-durable'

import { application } from '@application'
import { resolveAgentCapabilities } from '@main/ai/agents/builtin/builtinAgentCapabilities'
import {
  getBuiltinAgentPluginDirectory,
  loadBuiltinAgentDefinition
} from '@main/ai/agents/builtin/BuiltinAgentProvisioner'
import type { AgentPromptBlock } from '@main/ai/agents/prompt/buildAgentPrompt'
import { PromptBuilder } from '@main/ai/agents/prompt/promptContext'
import { replacePromptVariables } from '@main/utils/prompt'
import { isEditablePromptSection } from '@shared/ai/agentPromptSections'
import type { AgentEntity } from '@shared/data/api/schemas/agents'
import { AgentLanguageSchema } from '@shared/data/types/agentLanguage'

import { buildPiAgentPrompt } from './piPrompt'
import type { loadPiSdk } from './piSdk'

type PiSdk = Awaited<ReturnType<typeof loadPiSdk>>

/** Workspace-scoped sections kept on isolated subagents; parent persona, skills, and MCP prompt tails stay root-only. */
const CHILD_DESKTOP_SECTION_KEYS = new Set(['project_context', 'cwd'])

interface DurablePromptOptions {
  agent: Pick<AgentEntity, 'name' | 'instructions' | 'configuration' | 'modelName' | 'type'>
  cwd: string
  agentDataPath: string
  effectiveLanguage: string | null
  /** Effective turn model display name for `{{model_name}}`; defaults to `agent.modelName`. */
  modelName?: string | null
  channelLinked: boolean
  /** The `chat.gen_ui.enabled` switch. */
  genUiEnabled?: boolean
  /** Normalized disabled tool IDs. */
  disabledTools: ReadonlySet<string>
  knowledgeBaseScope: readonly string[]
  skillPaths: readonly string[]
  mcpInstructions?: string
  /** Preview only; see `BuildAgentPromptOptions.instructionsSlot`. */
  instructionsSlot?: string
}

export type PromptMode = 'composed' | 'instructions-only'

export function resolvePromptMode(configuration: AgentEntity['configuration']): PromptMode {
  const raw = configuration?.prompt_mode
  return raw === 'instructions-only' ? 'instructions-only' : 'composed'
}

function normalizeLanguage(value: unknown): string | null {
  const parsed = AgentLanguageSchema.safeParse(value)
  return parsed.success ? parsed.data : null
}

export function resolveReplyLanguageOverride(
  configuration: AgentEntity['configuration'],
  inheritedLanguage: () => string | null
): string | null | undefined {
  const replyLanguage = configuration?.reply_language
  if (replyLanguage === undefined) return undefined
  if (replyLanguage === null) return null
  if (typeof replyLanguage === 'string') return normalizeLanguage(replyLanguage)
  if (typeof replyLanguage === 'object' && !Array.isArray(replyLanguage)) {
    const rl = replyLanguage as { mode?: unknown; language?: unknown }
    if (rl.mode === 'off') return null
    if (rl.mode === 'custom') return normalizeLanguage(rl.language)
    if (rl.mode === 'inherit') return inheritedLanguage()
  }
  return undefined
}

function resolveInstructionsOnlyLanguage(
  agent: Pick<AgentEntity, 'configuration'>,
  effectiveLanguage: string | null
): string | null {
  const replyOverride = resolveReplyLanguageOverride(
    agent.configuration,
    () => effectiveLanguage ?? normalizeLanguage(application.get('PreferenceService').get('agent.language'))
  )
  if (replyOverride !== undefined) return replyOverride
  const config = agent.configuration
  if (config?.language === null) return null
  return normalizeLanguage(config?.language) ?? effectiveLanguage
}

/** Cherry's part of a Pi Durable system prompt, shared by the runtime and the prompt preview. */
export async function buildDurablePrompt(pi: PiSdk, options: DurablePromptOptions) {
  const { agent, cwd, agentDataPath } = options
  if (resolvePromptMode(agent.configuration) === 'instructions-only') {
    const resolvedInstructions = agent.instructions?.trim()
      ? await replacePromptVariables(agent.instructions, options.modelName ?? agent.modelName ?? undefined)
      : ''
    const instructionsText = resolvedInstructions.trim()
      ? (options.instructionsSlot ?? resolvedInstructions)
      : options.instructionsSlot
    const language = resolveInstructionsOnlyLanguage(agent, options.effectiveLanguage)
    const languageInstruction = language
      ? `By default, respond in ${language}. If the Agent System Prompt specifies a different language, follow that instruction instead.`
      : ''
    const sections = (
      options.mcpInstructions
        ? [
            {
              key: 'mcp_instructions',
              render: () => ({ text: options.mcpInstructions!, source: { kind: 'mcp-instructions' as const } })
            }
          ]
        : []
    ) satisfies PromptSection[]
    const childSections: typeof sections = []
    const blocks: AgentPromptBlock[] = []
    if (instructionsText) blocks.push({ key: 'instructions', kind: 'instructions', text: instructionsText })
    if (languageInstruction) blocks.push({ key: 'language', kind: 'setting', text: languageInstruction })
    return {
      sections,
      childSections,
      skillPaths: [] as string[],
      instructions: [instructionsText, languageInstruction].filter(Boolean).join('\n\n'),
      blocks
    }
  }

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
    toolSearchLoadsMcp: true,
    disabledTools: options.disabledTools,
    knowledgeBaseScope: options.knowledgeBaseScope
  })
  const agentDir = application.getPath('feature.agents.pi.root')
  const sealed = resolveAgentCapabilities(agent).environment === 'sealed'
  const role = agent.configuration?.builtin_role
  const pluginDir = role && getBuiltinAgentPluginDirectory(role)
  const bundledSkills =
    role && pluginDir
      ? (loadBuiltinAgentDefinition(role)?.skills ?? []).map((name) => path.join(pluginDir, 'skills', name))
      : []
  const skillPaths = sealed ? bundledSkills : [...bundledSkills, ...options.skillPaths]
  const skills = pi.loadSkills({ cwd, agentDir, skillPaths, includeDefaults: false })
  const builder = new PromptBuilder()
  const sections = [
    {
      key: 'agent_identity',
      async render() {
        const { text, resources } = await builder.buildMemoriesContext(agentDataPath)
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
      render: () =>
        options.mcpInstructions ? { text: options.mcpInstructions, source: { kind: 'mcp-instructions' } } : undefined
    },
    { key: 'cwd', render: () => cwd.replaceAll('\\', '/') }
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
    blocks: prompt.blocks
  }
}
