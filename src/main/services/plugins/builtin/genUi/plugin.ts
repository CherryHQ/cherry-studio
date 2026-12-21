import { GEN_UI_TOOL_NAME } from '@cherrystudio/gen-ui-protocol'
import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'

import type { GuidanceContext } from '../guidance'

export const genUiMcp = {
  key: 'mcp',
  register: 'registerGenUiTool',
  name: CHERRY_MCP_SERVER.CHERRY_TOOLS,
  tools: [GEN_UI_TOOL_NAME],
  guidance: {
    key: 'gen_ui',
    render: ({ genUiTool, askTool }: GuidanceContext) => genUiTool && buildGenUiGuidance(genUiTool, askTool)
  }
} as const

export const genUiPlugin = {
  id: 'builtin.gen-ui',
  aiSdk: ['createGenUiToolEntry'],
  displayName: 'Gen UI',
  preference: 'chat.gen_ui.enabled',
  skills: [],
  runtimeOnly: false,
  mcpServers: [genUiMcp]
} as const

/**
 * The Inline UI system prompt section: without it, models seldom call the tool unasked.
 * @param tool How this runtime names the tool, in Markdown.
 * @param askTool A runtime tool that asks the user questions; when given, the model asks through it instead of a form.
 */
export function buildGenUiGuidance(tool: string, askTool?: string): string {
  const uses = [
    'figures the user should take in at a glance: key metrics, trends, shares, progress',
    'a status overview made of several parts, such as the state and progress of each workstream',
    'a comparison or recommendation of a few options: a Card for each, with what sets it apart as Badges or Metrics',
    'a plan, itinerary or summary of results made of several parts: Cards or Tabs that set the parts apart',
    'several items that each have a picture and details, such as places, dishes or products: a Grid with a Card for ' +
      'each, its picture in the Card as an Image instead of a Markdown image in the text; a single picture stays in Markdown',
    ...(askTool ? [] : ['choices or details you need from the user before you can go on: fields and Buttons in a Card'])
  ]
  return [
    '## Inline UI',
    `${tool} draws UI from design-system components inside your reply. Use it on your own initiative, without ` +
      'being asked, whenever layout, visual hierarchy or something to click would make the answer easier to take in, ' +
      'compare or act on. Ask which form serves the user better, not whether Markdown would be enough. Good uses:',
    ...uses.map((use) => `- ${use}`),
    'A plain table or list on its own reads much the same in Markdown, so prefer Markdown for it unless you judge ' +
      'that UI, such as a Card around it, presents it better.',
    'UI can be one part of a longer reply. Explain around it in Markdown as much as the answer needs, without ' +
      'repeating what the UI shows.',
    ...(askTool ? [`To ask the user something, use ${askTool} rather than fields and Buttons in UI.`] : [])
  ].join('\n')
}
