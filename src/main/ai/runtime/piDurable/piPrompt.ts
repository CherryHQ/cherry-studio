import { GEN_UI_TOOL_NAME } from '@cherrystudio/gen-ui-protocol'
import { resolveAgentCapabilities, resolveAgentMcpToolExposure } from '@main/ai/agents/builtin/builtinAgentCapabilities'
import type { BuiltinMcpContext } from '@main/ai/agents/builtin/builtinMcpContext'
import { buildAgentPrompt, type BuildAgentPromptOptions } from '@main/ai/agents/prompt/buildAgentPrompt'
import { MEMORY_TOOL_NAME, isPluginToolEnabled, workspacePlugin } from '@main/services/plugins/builtinAgentPlugins'
import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'
import type { AgentEntity } from '@shared/data/api/schemas/agents'

import { buildPiMcpToolName, isPiToolDisabled } from './piMcpExtension'
import { resolvePiToolCallForm } from './piToolCallForm'

export function buildPiAgentPrompt({
  agent,
  channelLinked,
  genUiEnabled = false,
  builtin,
  disabledTools,
  knowledgeBaseScope,
  toolSearchLoadsMcp = false,
  ...prompt
}: Pick<
  BuildAgentPromptOptions,
  | 'workspacePath'
  | 'workspaceSystemPromptEnabled'
  | 'coordinatorRoot'
  | 'agentDataPath'
  | 'effectiveLanguage'
  | 'modelName'
  | 'instructionsSlot'
  | 'pluginContext'
> & {
  agent: BuildAgentPromptOptions['agent'] & Pick<AgentEntity, 'type'>
  channelLinked: boolean
  /** The `chat.gen_ui.enabled` switch. */
  genUiEnabled?: boolean
  builtin?: BuiltinMcpContext
  disabledTools: ReadonlySet<string>
  knowledgeBaseScope: readonly string[]
  toolSearchLoadsMcp?: boolean
}) {
  const { allowsTool } = builtin ?? resolveAgentMcpToolExposure(agent, { channelLinked, genUiEnabled })
  const genUiName = buildPiMcpToolName(CHERRY_MCP_SERVER.GEN_UI, GEN_UI_TOOL_NAME)
  const genUiOffered =
    allowsTool(CHERRY_MCP_SERVER.GEN_UI, GEN_UI_TOOL_NAME) &&
    !isPiToolDisabled(disabledTools, genUiName, { serverName: CHERRY_MCP_SERVER.GEN_UI, name: GEN_UI_TOOL_NAME })
  return buildAgentPrompt({
    ...prompt,
    agent,
    channelLinked,
    memoryAvailable:
      (builtin?.mounted.has(CHERRY_MCP_SERVER.WORKSPACE) ?? isPluginToolEnabled(workspacePlugin, MEMORY_TOOL_NAME)) &&
      !isPiToolDisabled(disabledTools, buildPiMcpToolName(CHERRY_MCP_SERVER.WORKSPACE, MEMORY_TOOL_NAME), {
        serverName: CHERRY_MCP_SERVER.WORKSPACE,
        name: MEMORY_TOOL_NAME
      }),
    ...resolvePiToolCallForm(disabledTools, { toolSearchLoadsMcp, allowsTool }),
    // Scripts cannot call render_ui, so the name is always the direct one.
    genUiTool: genUiOffered ? `\`${genUiName}\`` : undefined,
    includeKnowledgeCitations: resolveAgentCapabilities(agent).allKnowledgeBases || knowledgeBaseScope.length > 0
  })
}
