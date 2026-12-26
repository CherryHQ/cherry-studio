import { READ_FILE_TOOL_NAME, REPORT_ARTIFACTS_TOOL_NAME, TO_MARKDOWN_TOOL_NAME } from '@shared/ai/builtinTools'
import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'

import type { GuidanceContext } from '../guidance'
import { buildArtifactReportingInstructions } from './artifactReportingInstructions'

export const filesMcp = {
  key: 'mcp',
  name: CHERRY_MCP_SERVER.FILES,
  promptTools: ['move_to_trash', 'save_attachment'],
  hostTools: [READ_FILE_TOOL_NAME, 'save_attachment', 'move_to_trash'],
  tools: [TO_MARKDOWN_TOOL_NAME, REPORT_ARTIFACTS_TOOL_NAME, READ_FILE_TOOL_NAME, 'save_attachment', 'move_to_trash'],
  guidance: {
    key: 'report_artifacts',
    usesToolCallHint: true,
    render: ({ referenceTool }: GuidanceContext) => referenceTool && buildArtifactReportingInstructions(referenceTool)
  },
  instructions: (has: (name: string) => boolean) =>
    has(TO_MARKDOWN_TOOL_NAME) ? 'Use to_markdown to read local documents.' : undefined
} as const

export const filesPlugin = {
  id: 'builtin.files',
  displayName: 'Files & Documents',
  skills: ['office-transform'],
  runtimeOnly: false,
  standaloneSkills: ['office-transform'],
  mcpServers: [filesMcp]
} as const
