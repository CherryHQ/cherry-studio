import type { Element } from 'hast'
import type { ComponentType, JSX } from 'react'
import type { PluggableList } from 'unified'

/**
 * Generic render source status. Kept as `string` so app-specific layers can
 * pass their own status alphabet without coupling this package to chat types.
 */
export type MarkdownStatus = string

/**
 * Lightweight interface for Markdown rendering source.
 * Provides the common id/content/status shape without owning status semantics.
 */
export interface MarkdownSource<TStatus extends MarkdownStatus = MarkdownStatus> {
  id: string
  content: string
  status: TStatus
}

export interface ExtraProps {
  node?: Element
}

export type Components = {
  [Key in keyof JSX.IntrinsicElements]?:
    | ComponentType<JSX.IntrinsicElements[Key] & ExtraProps>
    | keyof JSX.IntrinsicElements
    | undefined
} & {
  inlineCode?: ComponentType<JSX.IntrinsicElements['code'] & ExtraProps> | undefined
  [key: string]: ComponentType<Record<string, unknown> & ExtraProps> | keyof JSX.IntrinsicElements | undefined
}

export interface AnimateOptions {
  animation?: 'fadeIn' | 'blurIn' | 'slideUp' | (string & {})
  duration?: number
  easing?: string
  stagger?: number
  maxBacklogMs?: number
  sep?: 'word' | 'char'
}

export type BundledLanguage = string

export type ThemeInput =
  | string
  | {
      name?: string
      bg?: string
      fg?: string
      type?: 'light' | 'dark'
      [key: string]: unknown
    }

export interface HighlightToken {
  bgColor?: string
  color?: string
  content: string
  htmlAttrs?: Record<string, string>
  htmlStyle?: Record<string, string>
  offset?: number
}

export interface HighlightResult {
  bg?: string
  fg?: string
  rootStyle?: string | false
  tokens: HighlightToken[][]
}

export interface CodeHighlighterPlugin {
  name: 'shiki'
  type: 'code-highlighter'
  getSupportedLanguages(): BundledLanguage[]
  getThemes(): [ThemeInput, ThemeInput]
  highlight(
    options: { code: string; language: BundledLanguage; themes: [ThemeInput, ThemeInput]; isIncomplete?: boolean },
    callback?: (result: HighlightResult) => void
  ): HighlightResult | null
  supportsLanguage(language: BundledLanguage): boolean
}

export interface CjkPlugin {
  name: 'cjk'
  type: 'cjk'
  remarkPluginsBefore: PluggableList
  remarkPluginsAfter: PluggableList
  /** @deprecated Use remarkPluginsBefore and remarkPluginsAfter. */
  remarkPlugins: PluggableList
}

export interface MathPlugin {
  name: 'katex'
  type: 'math'
  remarkPlugin: PluggableList[number]
  rehypePlugin: PluggableList[number]
  getStyles?: () => string
}

export interface DiagramPlugin {
  name: 'mermaid'
  type: 'diagram'
  language: string
  getMermaid: (config?: Record<string, unknown>) => {
    initialize(config: Record<string, unknown>): void
    render(id: string, source: string): Promise<{ svg: string }>
  }
}

export interface PluginConfig {
  code?: CodeHighlighterPlugin
  cjk?: CjkPlugin
  math?: MathPlugin
  mermaid?: DiagramPlugin
}

export interface MarkdownLinkLabels {
  externalLink: string
  openLink: string
  close: string
}
