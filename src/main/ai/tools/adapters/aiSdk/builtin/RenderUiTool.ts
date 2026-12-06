/**
 * Generative UI tool (demo). The model describes UI as a flat list of catalog elements; the
 * renderer draws it from the streamed tool input, so execution only has to vet the structure.
 */

import { tool } from 'ai'

import {
  findRenderUiIssues,
  RENDER_UI_DESCRIPTION,
  RENDER_UI_RENDERED_NOTE,
  RENDER_UI_TOOL_NAME,
  renderUiInputSchema
} from '@shared/ai/renderUi'

import type { ToolEntry } from '../types'

const renderUiTool = tool({
  description: RENDER_UI_DESCRIPTION,
  inputSchema: renderUiInputSchema,
  execute: async ({ elements }) => {
    const issues = findRenderUiIssues(elements)
    if (issues) throw new Error(issues)
    return { rendered: true }
  },
  toModelOutput: () => ({ type: 'text', value: RENDER_UI_RENDERED_NOTE })
})

export function createRenderUiToolEntry(): ToolEntry {
  return {
    name: RENDER_UI_TOOL_NAME,
    namespace: 'ui',
    description: 'Render design-system UI inline in the chat',
    defer: 'never',
    tool: renderUiTool
  }
}
