/**
 * Plugin presets for the Markdown renderer.
 * Defaults to code highlighting + CJK line-break tweaks. Math is opt-in via `withMath()`.
 */
import rehypeKatex from 'rehype-katex'
import remarkCjkFriendly from 'remark-cjk-friendly'
import remarkCjkFriendlyGfmStrikethrough from 'remark-cjk-friendly-gfm-strikethrough'
import remarkMath from 'remark-math'
import { visit } from 'unist-util-visit'

import { createCodeHighlightPlugin, rehypeStreamingMath } from './plugins'
import type { CjkPlugin, PluginConfig, ThemeInput } from './types'

export interface WithMathOptions {
  singleDollar?: boolean
  /** Render the longest closed, valid prefix; keep final input errors visible when false. */
  streaming?: boolean
}

const CJK_PUNCTUATION = new Set([
  '。',
  '．',
  '，',
  '、',
  '？',
  '！',
  '：',
  '；',
  '（',
  '）',
  '【',
  '】',
  '「',
  '」',
  '『',
  '』',
  '〈',
  '〉',
  '《',
  '》'
])
const CJK_AUTOLINK = /^(https?:\/\/|mailto:|www\.)/i

function isAutolink(cjkNode: { url: string; children: Array<{ type: string; value?: string }> }) {
  if (cjkNode.children.length !== 1) return false
  const child = cjkNode.children[0]
  return child.type === 'text' && child.value === cjkNode.url
}

function splitCjkUrl(url: string): number | null {
  let offset = 0
  for (const char of url) {
    if (CJK_PUNCTUATION.has(char)) return offset
    offset += char.length
  }
  return null
}

const splitCjkAutolink = () => (tree: any) => {
  visit(tree, 'link', (node: any, index: any, parent: any) => {
    if (!parent || typeof index !== 'number' || !isAutolink(node) || !CJK_AUTOLINK.test(node.url)) return
    const split = splitCjkUrl(node.url)
    if (split === null || split === 0) return
    const head = node.url.slice(0, split)
    const tail = node.url.slice(split)
    const linked = { ...node, url: head, children: [{ type: 'text' as const, value: head }] }
    const remainder = { type: 'text' as const, value: tail }
    parent.children.splice(index, 1, linked, remainder)
    return index + 1
  })
}

const cjk: CjkPlugin = (() => {
  const before = [remarkCjkFriendly] as CjkPlugin['remarkPluginsBefore']
  const after = [
    splitCjkAutolink,
    [remarkCjkFriendlyGfmStrikethrough, { singleTilde: false }]
  ] as CjkPlugin['remarkPluginsAfter']
  return {
    name: 'cjk',
    type: 'cjk',
    remarkPluginsBefore: before,
    remarkPluginsAfter: after,
    remarkPlugins: [...before, ...after]
  }
})()

/** Code (highlighting) + CJK line-break tweaks. */
export const defaultMarkdownPlugins: PluginConfig = {
  code: createCodeHighlightPlugin(),
  cjk
}

/** KaTeX math plugin. `singleDollar` enables `$x$` inline math (off by default). */
export function withMath(opts?: WithMathOptions): PluginConfig['math'] {
  const math = {
    name: 'katex' as const,
    type: 'math' as const,
    remarkPlugin: [remarkMath, { singleDollarTextMath: opts?.singleDollar ?? false }] as never,
    rehypePlugin: [rehypeKatex, { errorColor: 'var(--color-muted-foreground)' }] as never,
    getStyles: () => 'katex/dist/katex.min.css'
  }
  return opts?.streaming ? { ...math, rehypePlugin: [rehypeStreamingMath, math.rehypePlugin] as never } : math
}

export type { ThemeInput }
