import { REPORT_ARTIFACTS_TOOL_NAME } from '@shared/ai/builtinTools'
import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'

import type { ToolReferenceResolver } from '../guidance'

export function buildArtifactReportingInstructions(referenceTool: ToolReferenceResolver): string | undefined {
  const report = referenceTool(CHERRY_MCP_SERVER.FILES, REPORT_ARTIFACTS_TOOL_NAME)
  if (!report) return undefined
  return `## Reporting deliverables

Call ${report} once for the user's final files. Exclude drafts and temporary files. Skip the call if there are no deliverables.`
}
