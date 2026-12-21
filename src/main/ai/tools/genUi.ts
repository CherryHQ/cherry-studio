/**
 * The `render_ui` tool shared by Assistant topics and the `cherry-tools` MCP server. The renderer
 * draws the UI from the streamed tool input, so execution only reports structural issues.
 */

import { collectGenUiIssues, formatGenUiIssue, GEN_UI_TOOL_NAME, type GenUiInput } from '@cherrystudio/gen-ui-protocol'
import { GEN_UI_ISSUES_HEADER } from '@shared/ai/genUi'

export { GEN_UI_TOOL_NAME }

export const GEN_UI_TOOL_DESCRIPTION =
  "Render UI inline in your reply, built from Cherry Studio's design-system components. Use it whenever layout, " +
  'visual hierarchy or something to click would make the content easier to take in, compare or act on than ' +
  'Markdown would, even if Markdown could also show it: figures (metrics, charts, progress), status overviews, ' +
  'comparisons and recommendations, plans and itineraries, items that each have a picture and details, and fields ' +
  'with Buttons. A plain table or list on its own reads much the same in Markdown, so prefer Markdown for it unless ' +
  'you judge that UI, such as a Card around it, presents it better. Styling is limited to the tokens the props ' +
  'offer; there is no way to set colors or CSS. Fields and Buttons form a lightweight form: ' +
  "clicking a Button sends its message as the user's next message, with each {name} replaced by that field's " +
  "value. The click may come several turns later, so write the message in the user's voice and make it clear on " +
  "its own. After the call, do not repeat the UI's contents in text, and if the UI has Buttons that send a " +
  'message, end your turn.\n\n' +
  // PROTOTYPE (eurfelux/gen-ui-state-prototype): local view state.
  'Interactive UI: to let the user step through, switch, filter or adjust the UI and see it respond instantly, ' +
  'without a new message, declare `state` before `elements` with initial values, e.g. {"step":0,"servings":3}. ' +
  'Expressions are short JavaScript expressions over state names: arithmetic, comparisons, && || !, ?:, ' +
  'a[i], a.length, a.b, and round(x,digits) floor ceil min max abs sqrt pow fixed(x,digits) sum join. ' +
  '`when` on any element shows it (with its children) only while its expression is true. Any string prop may ' +
  'embed {expression}; a prop written entirely as "{expression}" takes the value itself, so numbers such as ' +
  'Progress value or Chart values can be computed. A Button with `set` updates state on click, e.g. ' +
  '{"step":"step + 1"}, and needs no message. A field whose name is declared in state edits that value live; ' +
  'use a Slider for numbers. Put data that varies, such as the text of each step, in state once and index it ' +
  '({steps[step]}) rather than writing an element for every variant.'

/** Why a subagent's call is denied: its parent agent reads only the subagent's final text, never a drawn UI. */
export const GEN_UI_SUBAGENT_DENIAL =
  'Subagents cannot draw inline UI: the agent you work for sees only your final text. Answer in text.'

/** What the model reads after a call that rendered. */
export const GEN_UI_RENDERED_NOTE =
  'The UI is now visible to the user. Do not repeat its contents in text. If it has Buttons that send a message, ' +
  'end your turn: a click arrives as a message from the user, now or later in the conversation.'

/**
 * The tool error for a structurally invalid UI, or undefined when it renders as written.
 * @param options.localImages Whether the conversation can show image files, which only Agent sessions do.
 */
export function describeGenUiIssues(input: GenUiInput, options: { localImages: boolean }): string | undefined {
  const issues = collectGenUiIssues(input, options)
  if (issues.length === 0) return undefined
  return [GEN_UI_ISSUES_HEADER, ...issues.map((issue) => `- ${formatGenUiIssue(issue)}`)].join('\n')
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
    'a comparison or recommendation of a few options: a Card for each, with what sets it apart as Badges or Metrics',
    'a plan, itinerary or summary of results made of several parts: Cards or Tabs that set the parts apart',
    'something the user would explore or adjust: steps to click through, an amount to drag and see results ' +
      'recompute, options or views to switch between, a detail to pick from several items: interactive UI with ' +
      'state, which responds instantly without a new message',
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
