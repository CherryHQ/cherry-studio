import type { Root } from 'hast'
import type { Transformer } from 'unified'
import type { Position } from 'unist'
import { visit } from 'unist-util-visit'

type MarkdownFile = Parameters<Transformer>[1]
export type HardenPlugin = (
  options: Record<string, unknown>
) => (tree: Root, file: MarkdownFile) => Root | undefined | void

function imageSource(src: string, preserveRelative: boolean) {
  if (/^(?:\/|[a-z][a-z0-9+.-]*:)/i.test(src)) return src
  if (src.trim() !== src || /^[?#]|[\\\p{Cc}]|%2f|%5c/iu.test(src)) return ''
  if (preserveRelative) return src

  // Without a workspace resolver, keep the previous root-relative treatment of explicit dot paths.
  return /^\.\.?\//.test(src) ? `/${src}` : ''
}

interface Options {
  harden: ReturnType<HardenPlugin>
  preserveRelativeImageSrcs: boolean
}

// Harden rebuilds elements without positions. Every element needs a position for
// incremental splice alignment, table copy and code/task identities.
export function rehypeHardenMarkdown({ harden, preserveRelativeImageSrcs }: Options) {
  return (tree: Root, file: MarkdownFile) => {
    const positions: Position[] = []
    visit(tree, 'element', (node) => {
      if (node.tagName === 'img' && typeof node.properties.src === 'string') {
        node.properties.src = imageSource(node.properties.src, preserveRelativeImageSrcs)
      }
      delete node.properties.dataCherryPosition
      if (node.position) node.properties.dataCherryPosition = positions.push(node.position) - 1
    })
    // Unified transformers may mutate in place and return undefined.
    const result = harden(tree, file) ?? tree
    visit(result, 'element', (node) => {
      const index = node.properties.dataCherryPosition
      if (typeof index === 'number' && positions[index]) node.position = positions[index]
      delete node.properties.dataCherryPosition
    })
    return result
  }
}
