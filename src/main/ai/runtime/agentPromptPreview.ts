import { mkdir, stat } from 'node:fs/promises'

import { application } from '@application'
import { agentService } from '@data/services/AgentService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { modelService } from '@data/services/ModelService'
import { agentDataDirectoryPath } from '@main/ai/agents/agentDataDirectory'
import { resolveAutomationAccess, resolveAgentMcpToolExposure } from '@main/ai/agents/builtin/builtinAgentCapabilities'
import { loadBuiltinAgentDefinition } from '@main/ai/agents/builtin/BuiltinAgentProvisioner'
import { isAutomationSkillAvailable } from '@main/ai/skills/automationSkills'
import { skillService } from '@main/ai/skills/SkillService'
import { getEffectiveAgentLanguage } from '@main/ai/utils/agentLanguage'
import { resolveKnowledgeBaseScope } from '@main/ai/utils/knowledgeScope'
import { automationPreferences, genUiPlugin, allowsBuiltinSkill } from '@main/services/plugins/builtinAgentPlugins'
import { replacePromptVariables } from '@main/utils/prompt'
import { AGENT_INSTRUCTIONS_SLOT } from '@shared/ai/agentPromptSections'
import { normalizePiDisabledToolId } from '@shared/ai/piBuiltinTools'
import { getSessionWorkingDirectory, type AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import { AGENT_WORKSPACE_TYPE, type AgentWorkspaceType } from '@shared/data/api/schemas/agentWorkspaces'
import type {
  AgentPromptBlockPreview,
  AgentPromptInstructionsDraft,
  AgentSystemPromptDraft,
  AgentSystemPromptPreview
} from '@shared/ipc/schemas/agent'

import { buildClaudeAgentPrompt } from './claudeCode'
import { buildDurablePrompt, isCoordinatorSession } from './piDurable/durablePrompt'
import { loadPiSdk } from './piDurable/piSdk'

/** A new Agent has no ID yet; its data directory is shown with this placeholder. */
const NEW_AGENT_ID = '{agent-id}'

function getPreviewSession(agentId: string | undefined, sessionId: string) {
  const session = agentSessionService.getById(sessionId)
  if (!agentId || session.agentId !== agentId) throw new Error('Session does not belong to the Agent')
  return session
}

/** Resolve raw draft text without assembling workspace, skill, or runtime sections. */
export function resolveAgentPromptInstructions({
  agentId,
  sessionId,
  instructions,
  modelId
}: AgentPromptInstructionsDraft) {
  let modelName: string | undefined
  if (instructions.includes('{{model_name}}')) {
    const sessionModel = sessionId ? getPreviewSession(agentId, sessionId).model : undefined
    const effectiveModel = sessionModel ?? modelId
    if (effectiveModel) {
      modelName = modelService
        .getNamesByUniqueIdsTx(application.get('DbService').getDb(), [effectiveModel])
        .get(effectiveModel)
    }
  }
  return replacePromptVariables(instructions, modelName)
}

async function resolvePreviewWorkspace(
  agentId: string | undefined,
  session: AgentSessionEntity | undefined
): Promise<{ cwd: string; workspaceType: AgentWorkspaceType }> {
  if (session) {
    return { cwd: getSessionWorkingDirectory(session), workspaceType: session.workspace.type }
  }

  const latestSession = agentId ? agentSessionService.getLatestActive({ agentId }) : null
  const latest = latestSession ? getSessionWorkingDirectory(latestSession) : undefined
  if (latestSession && latest && (await stat(latest).catch(() => undefined))?.isDirectory()) {
    return { cwd: latest, workspaceType: latestSession.workspace.type }
  }
  const root = application.getPath('feature.agents.system_workspaces')
  await mkdir(root, { recursive: true })
  return { cwd: root, workspaceType: AGENT_WORKSPACE_TYPE.SYSTEM }
}

export async function previewAgentSystemPrompt(draft: AgentSystemPromptDraft): Promise<AgentSystemPromptPreview> {
  const stored = draft.agentId ? agentService.getAgent(draft.agentId) : null
  if (draft.agentId && !stored) throw new Error(`Agent not found: ${draft.agentId}`)

  const agent = {
    name: stored?.name ?? '',
    type: stored?.type ?? draft.agentType ?? 'pi-durable',
    disabledTools: draft.disabledTools,
    knowledgeBaseIds: draft.knowledgeBaseIds,
    instructions: draft.instructions,
    modelName: stored?.modelName ?? null,
    configuration: {
      ...stored?.configuration,
      language: draft.language,
      claude_code_native_prompt_enabled:
        draft.claudeCodeNativePromptEnabled ?? stored?.configuration?.claude_code_native_prompt_enabled,
      prompt_overrides: undefined
    }
  }
  const session = draft.sessionId ? getPreviewSession(stored?.id, draft.sessionId) : undefined
  const { cwd, workspaceType } = await resolvePreviewWorkspace(stored?.id, session)
  const agentDataPath = agentDataDirectoryPath(application.getPath('feature.agents.data'), stored?.id ?? NEW_AGENT_ID)
  const builtinRole = stored?.configuration?.builtin_role
  const builtinInstructions = builtinRole ? loadBuiltinAgentDefinition(builtinRole)?.instructions : undefined
  const options = {
    agent,
    agentDataPath,
    effectiveLanguage: getEffectiveAgentLanguage(agent),
    genUiEnabled: application.get('PreferenceService').get(genUiPlugin.preference),
    instructionsSlot: AGENT_INSTRUCTIONS_SLOT
  }
  if (agent.type === 'claude-code') {
    const { blocks } = await buildClaudeAgentPrompt({ ...options, cwd, workspaceType })
    return {
      blocks: blocks.some((block) => block.key === 'cwd')
        ? blocks
        : [{ key: 'cwd', kind: 'live', text: cwd }, ...blocks],
      builtinInstructions
    }
  }

  const piOptions = {
    ...options,
    channelLinked: false,
    disabledTools: new Set(draft.disabledTools.map(normalizePiDisabledToolId)),
    knowledgeBaseScope: resolveKnowledgeBaseScope(draft.knowledgeBaseIds, undefined)
  }

  const access = resolveAutomationAccess(
    { configuration: agent.configuration, disabledTools: draft.disabledTools },
    {
      channelLinked: false,
      ...automationPreferences()
    }
  )
  const { hostTools } = resolveAgentMcpToolExposure(agent, { channelLinked: false })
  const selectedSkillIds = new Set(draft.skillIds)
  const [skills, workspaceSkillPaths, pi] = await Promise.all([
    skillService.list(),
    skillService.listLocalSkillPaths(cwd),
    loadPiSdk()
  ])
  // A new Agent starts with every builtin skill enabled; the create form lists only the user's picks.
  const enabledSkills = skills.filter(
    (skill) =>
      skill.isGlobalEnabled &&
      (selectedSkillIds.has(skill.id) || (!stored && skill.source === 'builtin')) &&
      allowsBuiltinSkill(skill, draft.disabledTools, hostTools) &&
      isAutomationSkillAvailable(skill, access)
  )
  const prompt = await buildDurablePrompt(pi, {
    ...piOptions,
    coordinatorRoot: !!stored && !!session && isCoordinatorSession(stored, session.id),
    cwd,
    workspaceType,
    skillPaths: [
      ...enabledSkills.map((skill) => skillService.getInstalledSkillDirectory(skill)),
      ...workspaceSkillPaths
    ]
  })
  // The harness sends its sections before the instructions; they follow memory, files, skills, and MCP servers.
  const live: AgentPromptBlockPreview[] = []
  for (const section of prompt.sections) {
    const content = await section.render()
    const text = typeof content === 'object' ? content.text : content
    const untagged = 'tag' in section && section.tag === false
    if (text !== undefined && (!untagged || text.length > 0)) {
      live.push({ key: section.key, kind: 'live', text })
    }
  }
  return { blocks: [...live, ...prompt.blocks], builtinInstructions }
}
