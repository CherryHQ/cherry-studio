import type { BuildAgentPromptOptions } from '@main/ai/agents/prompt/buildAgentPrompt'

export type GuidanceContext = Pick<
  BuildAgentPromptOptions,
  'referenceTool' | 'toolCallHint' | 'genUiTool' | 'channelLinked'
> & {
  bootstrap?: string
  webSearchEnabled?: boolean
  includeKnowledgeCitations?: boolean
  citableTools?: readonly string[]
  askTool?: string
}
