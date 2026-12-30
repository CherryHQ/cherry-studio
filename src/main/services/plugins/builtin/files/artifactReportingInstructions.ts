import { REPORT_ARTIFACTS_TOOL_NAME } from '@shared/ai/builtinTools'
import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'

import type { ToolReferenceResolver } from '../guidance'

export function buildArtifactReportingInstructions(referenceTool: ToolReferenceResolver): string | undefined {
  const report = referenceTool(CHERRY_MCP_SERVER.FILES, REPORT_ARTIFACTS_TOOL_NAME)
  if (!report) return undefined
  return `## Reporting deliverables

Call ${report} once for standalone user-facing deliverables you produced (such as reports, documents, spreadsheets, slides, HTML pages, or exported media). Do not report routine source code edits or repository patches — code changes are tracked automatically. Exclude drafts and temporary files, and skip the call if no deliverables were produced.`
}
