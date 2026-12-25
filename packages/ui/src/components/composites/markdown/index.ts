/**
 * Public barrel for the generic markdown composites.
 *
 * - `<Markdown>` — paste-once content (settings descriptions, release notes).
 * - `<StreamingMarkdown>` — token-by-token output with AST-stable per-id
 *   animation that does NOT re-fade already-rendered text on mid-stream
 *   structural changes.
 * - Plugin presets are exported from `@cherrystudio/ui` so math / Mermaid
 *   dependencies remain opt-in at the call site.
 * - rehype plugins + sanitize schema — used by chat to ship its own
 *   pre-processing layer on top.
 * Side-effect styles: `import '@cherrystudio/ui/components/composites/markdown/styles'`
 * once at app entry to pick up Streamdown / KaTeX / remark-alert CSS.
 */

export {
  MarkdownBlockContext,
  type MarkdownBlockContextValue,
  MarkdownCodeFenceContext,
  useMarkdownBlockContext,
  useMarkdownCodeFenceIncomplete
} from './context'
export { Markdown, type MarkdownProps } from './markdown'
export * from './plugins'
export { withChatPlugins, withFullMarkdown, withMermaid } from './mermaid-presets'
export { defaultMarkdownPlugins, withMath } from './presets'
export { StreamingMarkdown, type StreamingMarkdownProps } from './streaming-markdown'
export { defaultMarkdownRehypePlugins, defaultMarkdownRemarkPlugins } from './defaults'
export type {
  AnimateOptions,
  BundledLanguage,
  CodeHighlighterPlugin,
  Components,
  ExtraProps,
  HighlightResult,
  HighlightToken,
  MarkdownLinkLabels,
  MarkdownSource,
  MarkdownStatus,
  MathPlugin,
  PluginConfig,
  ThemeInput
} from './types'
export * from './utils'
