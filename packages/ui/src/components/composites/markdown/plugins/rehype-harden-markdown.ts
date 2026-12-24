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

// Harden drops positions used by table copy, code IDs and GitHub task toggles.
// Raw HTML inputs have positions, while synthetic GFM checkboxes do not.
const positionedTags = new Set(['table', 'code', 'li', 'input'])

export function rehypeHardenMarkdown({ harden, preserveRelativeImageSrcs }: Options) {
  return (tree: Root, file: MarkdownFile) => {
    const positions: Position[] = []
    visit(tree, 'element', (node) => {
      if (node.tagName === 'img' && typeof node.properties.src === 'string') {
        node.properties.src = imageSource(node.properties.src, preserveRelativeImageSrcs)
      }
      if (!positionedTags.has(node.tagName)) return
      delete node.properties.dataCherryPosition
      if (node.position) node.properties.dataCherryPosition = positions.push(node.position) - 1
    })
    // Unified transformers may mutate in place and return undefined.
    const result = harden(tree, file) ?? tree
    if (positions.length) {
      visit(result, 'element', (node) => {
        if (!positionedTags.has(node.tagName)) return
        const index = node.properties.dataCherryPosition
        if (typeof index !== 'number') return
        node.position = positions[index]
        delete node.properties.dataCherryPosition
      })
    }
    return result
  }
}
