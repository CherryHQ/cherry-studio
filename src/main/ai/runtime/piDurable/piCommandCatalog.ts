import { application } from '@application'
import { type RuntimeSkillCommand, skillCommand } from '@cherrystudio/agent-runtime'
import { resolveAgentCapabilities } from '@main/ai/agents/builtin/builtinAgentCapabilities'
import { listPiSessionSkillSources } from '@main/ai/skills/piSessionSkills'
import { skillService } from '@main/ai/skills/SkillService'

import { resolveLinkedNotifyChannel } from '../linkedNotifyChannel'
import type { RuntimeCommandContext } from '../types'
import { loadPiSdk } from './piSdk'

export async function listPiSkillCommands({ agent, session }: RuntimeCommandContext): Promise<RuntimeSkillCommand[]> {
  if (agent.type === 'pi-durable' && resolveAgentCapabilities(agent).environment === 'sealed') return []

  const cwd = session.workspace.path
  const { enabledSkills, workspaceSkillPaths } = await listPiSessionSkillSources(
    agent,
    session,
    resolveLinkedNotifyChannel(session.id, agent.id) !== null
  )
  const skillPaths = [
    ...enabledSkills.map((skill) => skillService.getInstalledSkillDirectory(skill)),
    ...workspaceSkillPaths
  ]
  if (skillPaths.length === 0) return []
  const { loadSkills } = await loadPiSdk()
  return loadSkills({
    cwd,
    agentDir: application.getPath('feature.agents.pi.root'),
    skillPaths,
    includeDefaults: false
  }).skills.flatMap((skill) => {
    const command = skillCommand(skill)
    return command ? [command] : []
  })
}

export function piCommandCapabilities(context: RuntimeCommandContext) {
  return {
    listOffline: () => (context.session.workspace?.path ? listPiSkillCommands(context) : Promise.resolve([]))
  }
}
