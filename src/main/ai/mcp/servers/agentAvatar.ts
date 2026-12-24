import type { McpServer } from '@modelcontextprotocol/server'
import * as z from 'zod'

import { application } from '@application'
import { agentService } from '@data/services/AgentService'
import { generateImagePromptSchema } from '@main/ai/tools/generateImageTool'
import { generateImageFromPrompt, isPaintingError, paintingModelOutput } from '@main/ai/tools/painting'
import { t } from '@main/i18n'
import { agentAvatarService } from '@main/services/AgentAvatarService'
import { AGENT_AVATAR_TOOL_NAME } from '@main/services/plugins/builtin/workspace/plugin'
import { isWorkspaceHostToolEnabled } from '@main/services/plugins/builtinAgentPlugins'
import { buildRawMcpToolName, CHERRY_MCP_SERVER, isAgentMcpToolDisabled } from '@shared/ai/tools/cherryToolIdentity'

import type { AutonomyToolsContext } from './cherryAutonomyTools'
import { assertCurrentSessionIdentity } from './sessionIdentity'

const inputSchema = z.strictObject({
  action: z.enum(['generate', 'restore']),
  target_agent_id: z.string().trim().min(1).optional().describe('Exact Agent ID from agent_list. Omit for yourself.'),
  prompt: generateImagePromptSchema.optional()
})

export function registerAgentAvatarTool(server: McpServer, caller: AutonomyToolsContext, hostCanUpdate: boolean): void {
  if (!caller.selfConfigEnabled && !hostCanUpdate) return
  server.registerTool(
    AGENT_AVATAR_TOOL_NAME,
    {
      description:
        'Generate and apply an image avatar using the configured painting model, or restore the previous avatar.' +
        (caller.selfConfigEnabled ? ' Omit target_agent_id for yourself.' : '') +
        (hostCanUpdate
          ? ' For another Agent, use its exact target_agent_id from agent_list. Clarify ambiguous names first.'
          : ' Only your own avatar can be changed.') +
        ' Provide a prompt only for generate.',
      inputSchema
    },
    async ({ action, target_agent_id, prompt }, ctx) => {
      const signal = ctx.mcpReq.signal
      const targetId = target_agent_id ?? caller.agentId
      // Generation, transcoding and backup reads can outlive the session or a plugin grant.
      const checkAccess = () => {
        signal.throwIfAborted()
        assertCurrentSessionIdentity(caller)
        const current = agentService.getAgent(caller.agentId)
        const enabled = (name: string) => {
          const raw = buildRawMcpToolName(CHERRY_MCP_SERVER.WORKSPACE, name)
          return (
            current &&
            isWorkspaceHostToolEnabled(name) &&
            !caller.isRuntimeToolDisabled?.(CHERRY_MCP_SERVER.WORKSPACE, name) &&
            !isAgentMcpToolDisabled(raw, caller.disabledTools ?? []) &&
            !isAgentMcpToolDisabled(raw, current.disabledTools ?? [])
          )
        }
        const allowed =
          targetId === caller.agentId ? caller.selfConfigEnabled : hostCanUpdate && enabled('update_agent')
        if (!allowed || !enabled(AGENT_AVATAR_TOOL_NAME)) throw new Error(t('agent.avatar_tool.unavailable'))
      }
      checkAccess()
      if (action === 'restore') {
        const name = await agentAvatarService.restoreBackup(targetId, checkAccess)
        return { content: [{ type: 'text', text: t('agent.avatar_tool.restored', { name, id: targetId }) }] }
      }
      if (!prompt) {
        return { isError: true, content: [{ type: 'text', text: t('agent.avatar_tool.prompt_required') }] }
      }
      agentAvatarService.requireToolTarget(targetId)
      const images = await generateImageFromPrompt(
        { prompt, numImages: 1 },
        signal,
        undefined,
        'delete_when_unreferenced'
      )
      if (isPaintingError(images) || images.length === 0) {
        return {
          isError: true,
          content: [{ type: 'text', text: paintingModelOutput(images).value }]
        }
      }
      signal.throwIfAborted()
      const firstImage = images[0]
      const files = application.get('FileManager')
      const retained = files.retainTemporaryEntry(firstImage.id)
      try {
        const { content } = await files.read(firstImage.id, { encoding: 'binary' })
        const name = await agentAvatarService.replaceWithBackup(targetId, content, checkAccess)
        return {
          content: [{ type: 'text', text: t('agent.avatar_tool.applied', { name, id: targetId }) }]
        }
      } finally {
        retained.dispose()
      }
    }
  )
}
