/** `render_ui` for Assistant topics; the shared contract lives in `tools/genUi`. */

import { tool } from 'ai'

import { genUiInputSchema } from '@cherrystudio/gen-ui-protocol'

import {
  describeGenUiIssues,
  GEN_UI_RENDERED_NOTE,
  GEN_UI_TOOL_TITLE,
  GEN_UI_TOOL_DESCRIPTION,
  GEN_UI_TOOL_NAME
} from '../../../genUi'
import type { ToolEntry } from '../types'

const genUiTool = tool({
  title: GEN_UI_TOOL_TITLE,
  description: GEN_UI_TOOL_DESCRIPTION,
  inputSchema: genUiInputSchema,
  execute: async (input) => {
    const issues = describeGenUiIssues(input, { localImages: false })
    if (issues) throw new Error(issues)
    return { rendered: true }
  },
  toModelOutput: () => ({ type: 'text', value: GEN_UI_RENDERED_NOTE })
})

export function createGenUiToolEntry(): ToolEntry {
  return {
    name: GEN_UI_TOOL_NAME,
    namespace: 'ui',
    description: 'Render design-system UI inline in the reply',
    // A model seldom calls a deferred tool unasked, and unasked use is the point of this one.
    defer: 'never',
    tool: genUiTool,
    applies: (scope) => scope.genUiEnabled === true
  }
}
