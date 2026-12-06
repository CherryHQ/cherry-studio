import { getToolName, isToolUIPart } from 'ai'
import { parse as parsePartialJson } from 'partial-json'

import type { McpToolResponse, NormalToolResponse } from '@renderer/types/mcpTool'
import type { McpTool } from '@renderer/types/tool'
import {
  isRenderUiField,
  RENDER_UI_TOOL_NAME,
  type RenderUiElement,
  renderUiElementSchema,
  type RenderUiField
} from '@shared/ai/renderUi'
import type { CherryMessagePart } from '@shared/data/types/message'

export interface RenderUiSpec {
  root: string
  elements: Record<string, { type: string; props: Record<string, unknown>; children: string[] }>
}

// Agent runtimes reach the tool through the in-process `cherry-tools` MCP server (Pi sanitizes the dash).
const CHERRY_TOOLS_SERVERS = new Set(['cherry-tools', 'cherry_tools'])
const RENDER_UI_WIRE_NAMES = new Set([
  RENDER_UI_TOOL_NAME,
  ...[...CHERRY_TOOLS_SERVERS].map((server) => `mcp__${server}__${RENDER_UI_TOOL_NAME}`)
])

export function isRenderUiToolResponse(response: McpToolResponse | NormalToolResponse): boolean {
  const { tool } = response
  if (tool.name !== RENDER_UI_TOOL_NAME) return false
  return tool.type !== 'mcp' || CHERRY_TOOLS_SERVERS.has((tool as McpTool).serverId)
}

export function isRenderUiPart(part: CherryMessagePart): boolean {
  return isToolUIPart(part) && RENDER_UI_WIRE_NAMES.has(getToolName(part))
}

function readElements(response: McpToolResponse | NormalToolResponse): unknown[] {
  let input: unknown = response.arguments
  if (response.partialArguments) {
    try {
      input = parsePartialJson(response.partialArguments)
    } catch {
      return []
    }
  }
  const elements = (input as { elements?: unknown } | undefined)?.elements
  return Array.isArray(elements) ? elements : []
}

export interface RenderUiView {
  spec: RenderUiSpec
  /** Form fields by name, for Buttons to read defaults and required flags. */
  fields: ReadonlyMap<string, RenderUiField>
}

// Synthetic root wrapping the top-level elements; `$` cannot collide with a model id in practice.
const SYNTHETIC_ROOT_ID = '$root'

/**
 * Builds a renderable view from complete or still-streaming input. A partially streamed element
 * shows up once it parses against its schema; children not yet streamed render as nothing.
 */
export function buildRenderUiView(response: McpToolResponse | NormalToolResponse): RenderUiView | null {
  const valid: RenderUiElement[] = []
  for (const element of readElements(response)) {
    const parsed = renderUiElementSchema.safeParse(element)
    if (parsed.success) valid.push(parsed.data)
  }
  const children = (element: RenderUiElement) => ('children' in element ? (element.children ?? []) : [])
  const childIds = new Set(valid.flatMap(children))
  const topLevel = valid.filter((element) => !childIds.has(element.id)).map((element) => element.id)
  if (topLevel.length === 0) return null
  const byId = new Map(valid.map((element) => [element.id, element]))
  const toSpecElement = (element: RenderUiElement): RenderUiSpec['elements'][string] => {
    if (element.type !== 'Tabs') return { type: element.type, props: element.props, children: children(element) }
    // Tabs draws its triggers, so it gets the labels of the Tab children that have arrived so far.
    const tabs = children(element).flatMap((id) => {
      const child = byId.get(id)
      return child?.type === 'Tab' ? [child] : []
    })
    return { type: 'Tabs', props: { labels: tabs.map((tab) => tab.props.label) }, children: tabs.map((tab) => tab.id) }
  }
  const elements: RenderUiSpec['elements'] = Object.fromEntries(
    valid.map((element) => [element.id, toSpecElement(element)])
  )
  const fields = new Map(valid.filter(isRenderUiField).map((field) => [field.props.name, field]))
  // A form the model left loose still reads as one unit; an existing Card means it grouped things itself.
  const wrapInCard = fields.size > 0 && !valid.some((element) => element.type === 'Card')
  if (topLevel.length === 1 && !wrapInCard) return { spec: { root: topLevel[0], elements }, fields }
  elements[SYNTHETIC_ROOT_ID] = { type: wrapInCard ? 'Card' : 'Stack', props: {}, children: topLevel }
  return { spec: { root: SYNTHETIC_ROOT_ID, elements }, fields }
}
