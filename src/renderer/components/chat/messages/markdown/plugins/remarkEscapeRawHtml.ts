import type { Root, Text } from 'mdast'
import { visit } from 'unist-util-visit'

// Matches composer token placeholders injected by MainTextBlock so they still render as chip components.
const COMPOSER_TOKEN_OPEN_RE = /^<span data-composer-token-index="\d+" data-composer-token-block="[^"]+">$/
const COMPOSER_TOKEN_FULL_RE = /^<span data-composer-token-index="\d+" data-composer-token-block="[^"]+"><\/span>$/

export const remarkEscapeRawHtml = () => {
  return (tree: Root) => {
    visit(tree, 'html', (node, index, parent) => {
      if (COMPOSER_TOKEN_OPEN_RE.test(node.value) || COMPOSER_TOKEN_FULL_RE.test(node.value)) {
        return
      }
      if (node.value === '</span>' && parent && typeof index === 'number' && index > 0) {
        const prev = parent.children[index - 1]
        if (prev?.type === 'html' && COMPOSER_TOKEN_OPEN_RE.test(prev.value)) {
          return
        }
      }
      ;(node as unknown as Text).type = 'text'
    })
  }
}
