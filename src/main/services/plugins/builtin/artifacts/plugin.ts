import { REPORT_ARTIFACTS_TOOL_NAME } from '@shared/ai/builtinTools'
import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'

import type { GuidanceContext } from '../guidance'
import { buildArtifactReportingInstructions } from './artifactReportingInstructions'

export const artifactsPlugin = {
  id: 'builtin.artifacts',
  displayName: 'Artifacts',
  skills: [],
  runtimeOnly: true,
  mcpServers: [
    {
      key: 'mcp',
      register: 'registerArtifacts',
      name: CHERRY_MCP_SERVER.CHERRY_TOOLS,
      tools: [REPORT_ARTIFACTS_TOOL_NAME],
      guidance: {
        key: 'report_artifacts',
        usesToolCallHint: true,
        render: ({ referenceTool }: GuidanceContext) =>
          referenceTool && buildArtifactReportingInstructions(referenceTool)
      }
    }
  ]
} as const
