import type { BuildAgentPromptOptions } from '@main/ai/agents/prompt/buildAgentPrompt'
import { REPORT_ARTIFACTS_TOOL_NAME } from '@shared/ai/builtinTools'
import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'

export function buildArtifactReportingInstructions(
  referenceTool: NonNullable<BuildAgentPromptOptions['referenceTool']>
): string | undefined {
  const report = referenceTool(CHERRY_MCP_SERVER.CHERRY_TOOLS, REPORT_ARTIFACTS_TOOL_NAME)
  if (!report) return undefined
  return `## Reporting deliverables

Call ${report} once for the user's final files. Exclude drafts and temporary files. Skip the call if there are no deliverables.`
}
