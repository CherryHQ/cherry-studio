import type { Root } from 'hast'
import { type ComponentProps, memo, useMemo } from 'react'
import { Block, type BlockProps, type ExtraProps } from 'streamdown'

import { MarkdownBlockContext } from '@cherrystudio/ui'

import { BlockTailContext, useBlockTail } from './useMarkdownStreaming'

// Each batch pays for a header. Bound the active batch without remounting the preceding rows.
const ROWS_PER_BLOCK = 8
const EMPTY_TAIL = {}

export function StreamingTableBody({ children, node: _node, ...props }: ComponentProps<'tbody'> & ExtraProps) {
  void _node
  const { rows } = useBlockTail()
  return (
    <tbody {...props}>
      {children}
      {rows}
    </tbody>
  )
}

// GFM also emits whitespace outside the table. Only rows are valid children of the existing tbody.
function rehypeTableRows() {
  return (tree: Root) => {
    const table = tree.children.find((child) => child.type === 'element' && child.tagName === 'table')
    if (table?.type !== 'element') return
    const body = table.children.find((child) => child.type === 'element' && child.tagName === 'tbody')
    if (body?.type === 'element')
      tree.children = body.children.filter((child) => child.type === 'element' && child.tagName === 'tr')
  }
}

// Repeat the header for GFM alignment, but mount only the rows in the original tbody.
function tableParts(content: string) {
  if (!content.startsWith('|') || /[<\r]/.test(content) || content.includes('[^')) return
  const lines = content.trimEnd().split('\n')
  if (lines.length <= ROWS_PER_BLOCK + 2 || !lines.every((line) => line.startsWith('|') && line.endsWith('|'))) return
  if (!/^\|(?:[ \t]*:?-+:?[ \t]*\|)+$/.test(lines[1])) return
  if (lines[0].includes('\\') || lines[0].split('|').length !== lines[1].split('|').length) return
  const header = lines.slice(0, 2).join('\n') + '\n'
  const parts: string[] = []
  for (let i = 2; i < lines.length; i += ROWS_PER_BLOCK) {
    parts.push(header + lines.slice(i, i + ROWS_PER_BLOCK).join('\n'))
  }
  return parts
}

// Keep a single paragraph. Only plain text can bypass inline parsing. Keep the first character in the original paragraph.
function plainSuffix(content: string) {
  if (content.length < 256 || !/^\p{L}/u.test(content) || /[\r\n<>]/.test(content)) return
  const run = /(?:^|[^\p{L}\p{N} ，。！？、!?])([\p{L}\p{N} ，。！？、!?]+)$/u.exec(content)?.[1]
  if (!run) return
  if (run === content) return run.replace(/^./u, '')
  const boundary = /[。！？]|[!?](?= )/.exec(run)
  if (boundary) return run.slice(boundary.index + 1)
  if (run.startsWith(' ') && content[content.length - run.length - 1] === '.') return run
  return undefined
}

export const StreamingBlock = memo(function StreamingBlock(props: BlockProps) {
  const { content, rehypePlugins } = props
  const context = useMemo(() => ({ content }), [content])
  const parts = useMemo(() => tableParts(content), [content])
  const rowPlugins = useMemo(() => [...(rehypePlugins ?? []), rehypeTableRows], [rehypePlugins])
  const text = useMemo(
    () => (props.shouldParseIncompleteMarkdown ? plainSuffix(content) : undefined),
    [content, props.shouldParseIncompleteMarkdown]
  )
  const tail =
    parts || text
      ? {
          text,
          rows: parts
            ?.slice(1)
            .map((part, index) => <Block key={index} {...props} content={part} rehypePlugins={rowPlugins} />)
        }
      : EMPTY_TAIL
  return (
    <MarkdownBlockContext value={context}>
      <BlockTailContext value={tail}>
        <Block {...props} content={parts?.[0] ?? (text ? content.slice(0, -text.length) : content)} />
      </BlockTailContext>
    </MarkdownBlockContext>
  )
})
