import { GEN_UI_TOOL_NAME } from '@main/ai/tools/genUi'
import { GENERATE_IMAGE_TOOL_NAME } from '@shared/ai/builtinTools'

/**
 * Tools whose effect is a named UI part, not a return value: nested execution
 * (`tool_exec` cells, `tool_invoke`) emits only the outer meta-tool part, so
 * the renderer would never show the inline form (`render_ui`) or the
 * generated-image preview/export (`generate_image`), and Markdown image
 * export requires the image tool's own name. These tools therefore stay
 * inline (see `shouldDefer`) and every indirect dispatch refuses them so the
 * model calls them directly, where their attributed part is produced.
 */
export const DIRECT_ONLY_TOOL_NAMES: ReadonlySet<string> = new Set([GEN_UI_TOOL_NAME, GENERATE_IMAGE_TOOL_NAME])

export function directOnlyRefusal(name: string, via: 'tool_exec' | 'tool_invoke'): Error {
  return new Error(`Tool ${name} must be called directly instead of via ${via}.`)
}
