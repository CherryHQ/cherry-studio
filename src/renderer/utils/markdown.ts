import type { Code, Root } from 'mdast'
import remarkParse from 'remark-parse'
import remarkStringify from 'remark-stringify'
import removeMarkdown from 'remove-markdown'
import { unified } from 'unified'
import { visit } from 'unist-util-visit'

import { removeSvgEmptyLines } from './formats'
import { remarkLatexMath } from './remarkLatexMath'

// The lightweight Markdown chunk owns the transforms both runtimes need; this module adds only the
// helpers that pull in remark/remove-markdown.
export {
  findCitationInChildren,
  getCodeBlockId,
  isHtmlCode,
  purifyMarkdownImages,
  removeTrailingDoubleSpaces
} from './markdownLight'

/**
 * 更新Markdown字符串中的代码块内容。
 *
 * 代码块按内容定位：渲染用的文本经过分块、引用标签等变换，位置与原始文本对不上，
 * 只有代码内容在两边一致。只替换命中代码块的原文范围，保留周围的 Markdown。
 *
 * 未加围栏的 HTML 在渲染时被合成为代码块，原始文本里没有对应的 code 节点，
 * 此时按 html 节点的起止边界原位替换。
 *
 * @param raw 原始Markdown字符串
 * @param originalContent 修改前的代码文档内容，不含 HTML 转换附加的结构性换行
 * @param newContent 修改后的代码内容
 * @returns 替换后的Markdown字符串；找不到或存在多个相同代码块时返回 null
 */
export function updateCodeBlock(raw: string, originalContent: string, newContent: string): string | null {
  const original = originalContent
  const tree = unified().use(remarkParse).parse(raw)
  const matches: Code[] = []
  visit(tree, 'code', (node) => {
    // The renderer strips blank lines inside <svg>, so the rendered text can differ from the source.
    if (node.value === original || removeSvgEmptyLines(node.value) === original) {
      matches.push(node)
    }
  })
  if (matches.length === 0) {
    // Unfenced HTML is rendered as a synthetic code block, so the source only holds html nodes for it.
    const index = raw.indexOf(original)
    const htmlStarts = new Set<number | undefined>()
    const htmlEnds = new Set<number | undefined>()
    visit(tree, 'html', (htmlNode) => {
      htmlStarts.add(htmlNode.position?.start.offset)
      htmlEnds.add(htmlNode.position?.end.offset)
    })
    const isWholeHtmlRange = htmlStarts.has(index) && htmlEnds.has(index + original.length)
    if (!original || index !== raw.lastIndexOf(original) || !isWholeHtmlRange) return null
    return raw.slice(0, index) + newContent + raw.slice(index + original.length)
  }
  if (matches.length !== 1) return null

  const node = matches[0]
  const { start, end } = node.position ?? {}
  if (start?.offset === undefined || end?.offset === undefined) return null

  // Continuation lines keep quote markers, but a list marker becomes indentation.
  const prefix = raw
    .slice(start.offset - start.column + 1, start.offset)
    .replace(/[^\s>]/g, ' ')
    .replace(/>$/, '> ')
  const root: Root = { type: 'root', children: [{ ...node, value: newContent.replace(/\r\n?/g, '\n') }] }
  const fenced = unified().use(remarkStringify).stringify(root).replace(/\n$/, '')
  const lineBreak = /\r\n?|\n/
  const eol = raw.slice(start.offset, end.offset).match(lineBreak)?.[0] ?? newContent.match(lineBreak)?.[0] ?? '\n'
  const replacement = fenced.replace(
    /\n([^\n]*)/g,
    (_, line: string) => eol + (line ? prefix + line : prefix.trimEnd())
  )
  return raw.slice(0, start.offset) + replacement + raw.slice(end.offset)
}

const latexMathParser = unified().use(remarkParse).use(remarkLatexMath).freeze()

/**
 * Rewrite `\(…\)` / `\[…\]` as `$…$` / `$$…$$` exactly where the chat renders a formula. The
 * formulas are located with the chat's own LaTeX parser, so code, link text and unbalanced
 * delimiters stay as written, and nothing else in the source is re-serialized.
 */
export function convertLatexMathToDollars(markdown: string): string {
  if (!markdown.includes('\\(') && !markdown.includes('\\[')) return markdown

  const tree = latexMathParser.runSync(latexMathParser.parse(markdown), markdown)
  let cursor = 0
  let result = ''
  visit(tree, ['inlineMath', 'math'], (node) => {
    const start = node.position?.start.offset
    const end = node.position?.end.offset
    if (start === undefined || end === undefined) return

    const raw = markdown.slice(start, end)
    const open = raw.search(/\S/)
    const dollars = raw.startsWith('\\(', open) ? '$' : raw.startsWith('\\[', open) ? '$$' : undefined
    const close = raw.lastIndexOf(dollars === '$' ? '\\)' : '\\]')
    if (!dollars || close < open + 2) return

    result += markdown.slice(cursor, start + open) + dollars + raw.slice(open + 2, close) + dollars
    cursor = start + close + 2
  })

  return result + markdown.slice(cursor)
}

const codeParser = unified().use(remarkParse).freeze()

/**
 * 将 Markdown 字符串转换为纯文本。代码块和行内代码只去掉定界符，内容保持原样。
 * @param markdown Markdown 字符串。
 * @returns 纯文本字符串。
 */
export const markdownToPlainText = (markdown: string): string => {
  if (!markdown) {
    return ''
  }
  // Code indentation can also follow a list or quote marker. Let the parser decide where a block starts.
  if (!/[`~<]| {4}|\t/.test(markdown)) return removeMarkdown(markdown)

  // remove-markdown strips `<T>`, `[i][j]`, `__x__` and `# comments` inside code too, so hide code from it.
  let sentinel = '\uE000'
  while (markdown.includes(sentinel)) sentinel += '\uE000'
  const literals: string[] = []
  const stripProse = (prose: string) =>
    removeMarkdown(prose).replace(
      new RegExp(`${sentinel}(\\d+)${sentinel}`, 'g'),
      (_, index) => literals[Number(index)]
    )

  let cursor = 0
  let prose = ''
  let result = ''
  const keepLiteral = (start: number, end: number, value: string) => {
    prose += `${markdown.slice(cursor, start)}${sentinel}${literals.length}${sentinel}`
    literals.push(value)
    cursor = end
  }
  visit(codeParser.parse(markdown), (node) => {
    const start = node.position?.start.offset
    const end = node.position?.end.offset
    if (start === undefined || end === undefined || start < cursor) return

    if (node.type === 'text') {
      // remove-markdown takes `< 5 ... >` for a tag and "~5 to ~10" for strikethrough; the chat shows both as typed.
      for (const { 0: symbol, index } of markdown.slice(start, end).matchAll(/<|(?<!~)~(?!~)/g)) {
        keepLiteral(start + index, start + index + 1, symbol)
      }
      return
    }
    if (node.type === 'inlineCode') keepLiteral(start, end, node.value)
    if (node.type === 'image') keepLiteral(start, end, node.alt ?? '')
    if (node.type === 'link' && markdown[start] === '<') keepLiteral(start, end, markdown.slice(start + 1, end - 1))
    if (node.type !== 'code') return

    prose += markdown.slice(cursor, start)
    cursor = end
    // Prose around a block is stripped separately: an unclosed `<` before it must not swallow the block.
    // The parser has already removed the list indentation that precedes the opening fence.
    result += stripProse(prose.replace(/(^|\n)[ \t]+$/, '$1')) + node.value
    prose = ''
  })

  return result + stripProse(prose + markdown.slice(cursor))
}
