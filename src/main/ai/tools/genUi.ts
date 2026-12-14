/**
 * The `render_ui` tool shared by Assistant topics and the `cherry-tools` MCP server. The renderer
 * draws the UI from the streamed tool input, so execution only reports structural issues.
 */

import { findGenUiIssues, GEN_UI_TOOL_NAME, genUiImageSource, type GenUiInput } from '@cherrystudio/gen-ui-protocol'

export { GEN_UI_TOOL_NAME }

export const GEN_UI_TOOL_DESCRIPTION =
  "Render UI inline in your reply, built from Cherry Studio's design-system components. Use it when the content " +
  'needs something Markdown cannot show: figures to take in at a glance (metrics, charts, progress), status ' +
  'overviews made of several parts, several items that each have a picture and details, and fields with Buttons. ' +
  'A table, list, text or single picture on its own belongs in Markdown, which already renders it, even inside a ' +
  'Card; use Table and List only beside charts, metrics, progress, pictures or fields. Keep explanations, ' +
  'opinions, short answers and code in prose. Styling is limited to the tokens the props offer; there is no way ' +
  'to set colors or CSS. Fields and Buttons form a lightweight form: ' +
  "clicking a Button sends its message as the user's next message, with each {name} replaced by that field's " +
  "value. The click may come several turns later, so write the message in the user's voice and make it clear on " +
  "its own. After the call, do not repeat the UI's contents in text, and if the UI has Buttons, end your turn."

/** Why a subagent's call is denied: its parent agent reads only the subagent's final text, never a drawn UI. */
export const GEN_UI_SUBAGENT_DENIAL =
  'Subagents cannot draw inline UI: the agent you work for sees only your final text. Answer in text.'

/** What the model reads after a call that rendered. */
export const GEN_UI_RENDERED_NOTE =
  'The UI is now visible to the user. Do not repeat its contents in text. If it has Buttons, end your turn: a ' +
  'click arrives as a message from the user, now or later in the conversation.'

/**
 * The tool error for a structurally invalid UI, or undefined when it renders as written.
 * @param options.localImages Whether the conversation can show image files, which only Agent sessions do.
 */
export function describeGenUiIssues(input: GenUiInput, options: { localImages: boolean }): string | undefined {
  const issues = findGenUiIssues(input)
  if (!options.localImages) {
    for (const element of input.elements) {
      if (element.type === 'Image' && genUiImageSource(element.props.src)?.kind === 'file') {
        issues.push(
          `Image "${element.id}" src is a file path, which this conversation cannot show; use an http(s) URL or leave the Image out.`
        )
      }
    }
  }
  if (issues.length === 0) return undefined
  return [
    `The UI was not rendered. Fix these issues and call ${GEN_UI_TOOL_NAME} again:`,
    ...issues.map((issue) => `- ${issue}`)
  ].join('\n')
}

/**
 * The Inline UI system prompt section: without it, models seldom call the tool unasked.
 * @param tool How this runtime names the tool, in Markdown.
 * @param askTool A runtime tool that asks the user questions; when given, the model asks through it instead of a form.
 */
export function buildGenUiGuidance(tool: string, askTool?: string): string {
  const uses = [
    'figures the user should take in at a glance: key metrics, trends, shares, progress',
    'a status overview made of several parts, such as the state and progress of each workstream',
    'pictures that need a layout, such as several items that each have a picture and details: a Grid with a Card for each',
    ...(askTool ? [] : ['choices or details you need from the user before you can go on: fields and Buttons in a Card'])
  ]
  return [
    '## Inline UI',
    `${tool} draws UI from design-system components inside your reply. Use it on your own initiative, without ` +
      'being asked, when the answer needs something Markdown cannot show:',
    ...uses.map((use) => `- ${use}`),
    'A table, list, text or picture that Markdown can show on its own stays in Markdown, including a ' +
      'comparison of options without pictures. Wrapping it in a Card or adding Text does not change that: use Table ' +
      'or List only beside charts, metrics, progress, pictures or fields.',
    'Keep explanations, opinions, short answers and code in Markdown. With UI, add at most a sentence around it.',
    ...(askTool ? [`To ask the user something, use ${askTool} rather than fields and Buttons in UI.`] : [])
  ].join('\n')
}
