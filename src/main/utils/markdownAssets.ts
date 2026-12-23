import fs from 'node:fs/promises'
import path from 'node:path'

import remarkParse from 'remark-parse'
import { unified } from 'unified'
import { visit } from 'unist-util-visit'

// A pre-existing sibling may belong to an imported directory, especially in older bases.
export const ASSET_MARKER = '.cherry-mineru'

export function markdownAssetsPath(markdownPath: string) {
  const name = path.basename(markdownPath)
  return markdownPath.slice(0, -name.length) + '.' + name.replace(/\.md$/i, '') + '.assets'
}

export async function ownsMarkdownAssets(directory: string) {
  try {
    const stat = await fs.lstat(directory)
    return !!stat?.isDirectory() && (await fs.lstat(path.join(directory, ASSET_MARKER))).isFile()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

function encodeSegment(value: string) {
  return encodeURIComponent(value).replace(/[()']/g, (c) => '%' + c.charCodeAt(0).toString(16))
}

export function rewriteMarkdownImages(markdown: string, source: string, directory: string, names: Map<string, string>) {
  // remark drops a leading BOM before calculating node offsets.
  const bom = markdown.startsWith('\uFEFF') ? '\uFEFF' : ''
  markdown = markdown.slice(bom.length)
  const edits: { start: number; end: number; value: string }[] = []
  const rewrite = (url: string) => {
    let decoded: string
    try {
      decoded = decodeURIComponent(url)
    } catch {
      return url
    }
    const prefix = source + '/'
    const relative = decoded.replace(/^\.\//, '')
    if (!relative.startsWith(prefix)) return url
    const name = names.get(relative.slice(prefix.length))
    return name ? encodeSegment(path.basename(directory)) + '/' + encodeSegment(name) : url
  }
  const tree = unified().use(remarkParse).parse(markdown)
  const references = new Set<string>()
  visit(tree, 'imageReference', (node) => {
    references.add(node.identifier)
  })
  visit(tree, (node) => {
    const start = node.position?.start.offset
    const end = node.position?.end.offset
    if (start === undefined || end === undefined) return
    const original = markdown.slice(start, end)
    let value: string
    if (node.type === 'image' || (node.type === 'definition' && references.has(node.identifier))) {
      const inline = node.type === 'image'
      const offset = (inline ? original.lastIndexOf('](') : original.indexOf(']:')) + 2
      const tail = original.slice(offset)
      const destination = /^\s*</.test(tail)
        ? /^(\s*<)([^>]*)(?=>)/
        : inline
          ? /^(\s*)(.+?)(?=\s+["'(]|\)$)/
          : /^(\s*)(.+?)(?=\s+["'(]|$)/
      value = original.slice(0, offset) + tail.replace(destination, (_, before, url) => before + rewrite(url))
    } else if (node.type === 'html') {
      value = original.replace(
        /(<img\b[^>]*?\ssrc\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi,
        (match, head, double, single, plain) => {
          const url = double ?? single ?? plain
          return head + match.slice(head.length).replace(url, () => rewrite(url))
        }
      )
    } else if (node.type === 'text') {
      // CommonMark leaves destinations containing unescaped spaces as plain text.
      value = original.replace(
        /(!\[[^\]\n]*\]\()((?:\.\/)?images\/[^)\n]+)\)/g,
        (_, head, url) => head + rewrite(url) + ')'
      )
    } else return
    if (value !== original) edits.push({ start, end, value })
  })
  const result: string[] = []
  let cursor = 0
  for (const edit of edits) {
    result.push(markdown.slice(cursor, edit.start), edit.value)
    cursor = edit.end
  }
  return bom + result.join('') + markdown.slice(cursor)
}
