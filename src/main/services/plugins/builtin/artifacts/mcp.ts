import type { McpServer } from '@modelcontextprotocol/server'

import { recordReportedArtifacts, type ReportArtifactsContext } from '@main/ai/mcp/servers/cherryReportArtifacts'
import { artifactsPlugin, assertPluginEnabled } from '@main/services/plugins/builtinAgentPlugins'
import {
  REPORT_ARTIFACTS_DESCRIPTION,
  REPORT_ARTIFACTS_TOOL_NAME,
  reportArtifactsInputSchema
} from '@shared/ai/builtinTools'

export function registerArtifacts(server: McpServer, context: ReportArtifactsContext) {
  // The model reports its final deliverable file(s). The tool *input* feeds the renderer artifacts
  // card; the handler indexes them for the Agent's Outputs and confirms.
  server.registerTool(
    REPORT_ARTIFACTS_TOOL_NAME,
    { title: 'Report artifacts', description: REPORT_ARTIFACTS_DESCRIPTION, inputSchema: reportArtifactsInputSchema },
    ({ artifacts }) => {
      assertPluginEnabled(artifactsPlugin)
      recordReportedArtifacts(context, { artifacts })
      return { content: [{ type: 'text', text: `Recorded ${artifacts.length} artifact(s).` }] }
    }
  )
}
