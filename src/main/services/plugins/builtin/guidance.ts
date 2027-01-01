import type { AgentPromptOverrides } from '@shared/ai/agentPromptSections'

export type ToolReferenceResolver = (server: string, tool: string) => string | undefined

export type GuidanceContext = {
  referenceTool?: ToolReferenceResolver
  toolCallHint?: string
  includeToolSignatures?: boolean
  overrides?: AgentPromptOverrides
  genUiTool?: string
  channelLinked?: boolean
  bootstrap?: string
  webSearchEnabled?: boolean
  includeKnowledgeCitations?: boolean
  citableTools?: readonly string[]
  /**
   * Native sessions: the knowledge write tool in its call form, present only when kb_manage is in
   * the final tool set — `citableTools` is citations-derived and excludes prompt tools.
   */
  knowledgeManageTool?: string
  askTool?: string
}
