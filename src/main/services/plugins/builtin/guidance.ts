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
  askTool?: string
}
