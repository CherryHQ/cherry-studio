/**
 * Official announcement Markdown renderer.
 *
 * This file is shared verbatim by Cherry Studio Ops (web/src/shared/announcementMarkdown.ts)
 * and the Cherry Studio desktop client (src/shared/utils/announcementMarkdown.ts) so the
 * console preview and the client notification center render announcements identically.
 * Keep both copies byte-identical, together with __tests__/announcementMarkdown.test.ts.
 *
 * Supported syntax: CommonMark + GFM autolinks and strikethrough.
 * - Blocks: paragraphs, headings (h1 → h3, h2 → h4, h3–h6 → h5), lists, blockquotes,
 *   fenced/indented code and thematic breaks. GFM tables render one row per paragraph.
 * - Inline: emphasis, strong, strikethrough, inline code, links, reference links and
 *   bare URLs. Images render as links labelled with their alt text.
 * - A single newline is a line break, so plain-text announcements keep their layout.
 * - Only http:, https: and mailto: links are clickable; other links keep their label.
 * - Raw HTML is never interpreted and is shown as its source text.
 */
import type { Definition, Nodes, Parents, Root, RootContent, Table } from 'mdast'
import remarkGfm from 'remark-gfm'
import remarkParse from 'remark-parse'
import { unified } from 'unified'

export type AnnouncementElementProps = Record<string, unknown>

export type AnnouncementCreateElement<T> = (
  type: string,
  props: AnnouncementElementProps | null,
  ...children: Array<T | string>
) => T

export interface AnnouncementRenderOptions<T> {
  /** Element factory, e.g. React.createElement. Children are passed as varargs. */
  createElement: AnnouncementCreateElement<T>
  /** Props for the root <div>. */
  rootProps?: AnnouncementElementProps
  /** Extra props for every clickable link, e.g. a click handler. */
  linkProps?: (href: string) => AnnouncementElementProps
}

const LINK_PROTOCOLS = new Set(['http:', 'https:', 'mailto:'])
const processor = unified().use(remarkParse).use(remarkGfm)

export function parseAnnouncementMarkdown(content: string): Root {
  return processor.runSync(processor.parse(content.replace(/\r\n?/g, '\n'))) as Root
}

/** Returns the normalized URL when the link may be opened, otherwise null. */
export function announcementLinkHref(url: string): string | null {
  try {
    const parsed = new URL(url.trim())
    return LINK_PROTOCOLS.has(parsed.protocol) ? parsed.href : null
  } catch {
    return null
  }
}

function collectDefinitions(root: Root): Map<string, Definition> {
  const definitions = new Map<string, Definition>()
  const visit = (node: Nodes) => {
    if (node.type === 'definition' && !definitions.has(node.identifier)) definitions.set(node.identifier, node)
    if ('children' in node) node.children.forEach(visit)
  }
  visit(root)
  return definitions
}

function tableRows(table: Table, cell: (children: Nodes[]) => string[]): string[][] {
  return table.children.map((row) => row.children.map((item) => cell(item.children).join('')))
}

export function renderAnnouncementMarkdown<T>(content: string, options: AnnouncementRenderOptions<T>): T {
  const { createElement: h } = options
  const root = parseAnnouncementMarkdown(content)
  const definitions = collectDefinitions(root)

  const text = (value: string): Array<T | string> =>
    value
      .split('\n')
      .flatMap((line, index) => (index === 0 ? [line] : [h('br', null), line]))
      .filter((part) => part !== '')

  const link = (url: string, label: Array<T | string>, title?: string | null): Array<T | string> => {
    const href = announcementLinkHref(url)
    if (!href) return label
    const props: AnnouncementElementProps = {
      href,
      target: '_blank',
      rel: 'noopener noreferrer',
      ...options.linkProps?.(href)
    }
    if (title) props.title = title
    return [h('a', props, ...(label.length > 0 ? label : [url]))]
  }

  const children = (parent: Parents, tight = false): Array<T | string> =>
    (parent.children as Nodes[]).flatMap((child) => node(child, tight))

  const node = (current: Nodes, tight = false): Array<T | string> => {
    switch (current.type) {
      case 'root':
        return children(current)
      case 'paragraph':
        return tight ? children(current) : [h('p', null, ...children(current))]
      case 'heading':
        return [h(current.depth === 1 ? 'h3' : current.depth === 2 ? 'h4' : 'h5', null, ...children(current))]
      case 'blockquote':
        return [h('blockquote', null, ...children(current))]
      case 'list': {
        const props = current.ordered && current.start != null && current.start !== 1 ? { start: current.start } : null
        const loose = current.spread === true || current.children.some((item) => item.spread === true)
        return [
          h(
            current.ordered ? 'ol' : 'ul',
            props,
            ...current.children.flatMap((item) => [h('li', null, ...children(item, !loose))])
          )
        ]
      }
      case 'listItem':
        return [h('li', null, ...children(current, tight))]
      case 'code':
        return [h('pre', null, h('code', null, current.value))]
      case 'thematicBreak':
        return [h('hr', null)]
      case 'table':
        return tableRows(current, (cell) => cell.flatMap((item) => plain(item))).map((row) =>
          h('p', null, ...text(row.join(' | ')))
        )
      case 'definition':
        return []
      case 'html':
        return text(current.value)
      case 'text':
        return text(current.value)
      case 'emphasis':
        return [h('em', null, ...children(current))]
      case 'strong':
        return [h('strong', null, ...children(current))]
      case 'delete':
        return [h('del', null, ...children(current))]
      case 'inlineCode':
        return [h('code', null, current.value)]
      case 'break':
        return [h('br', null)]
      case 'link':
        return link(current.url, children(current), current.title)
      case 'linkReference': {
        const definition = definitions.get(current.identifier)
        return definition ? link(definition.url, children(current), definition.title) : children(current)
      }
      case 'image':
        return link(current.url, text(current.alt ?? ''), current.title)
      case 'imageReference': {
        const definition = definitions.get(current.identifier)
        return definition ? link(definition.url, text(current.alt ?? ''), definition.title) : text(current.alt ?? '')
      }
      case 'footnoteReference':
        return [`[^${current.label ?? current.identifier}]`]
      default:
        if ('children' in current) return children(current, tight)
        return 'value' in current && typeof current.value === 'string' ? text(current.value) : []
    }
  }

  const plain = (current: Nodes): string[] => {
    if (current.type === 'image' || current.type === 'imageReference') return [current.alt ?? '']
    if (current.type === 'break') return ['\n']
    if ('children' in current) return (current.children as Nodes[]).flatMap(plain)
    return 'value' in current && typeof current.value === 'string' ? [current.value] : []
  }

  return h('div', options.rootProps ?? null, ...node(root))
}

/** Plain-text rendering for previews and system notifications. Blocks are separated by newlines. */
export function announcementPlainText(content: string): string {
  const root = parseAnnouncementMarkdown(content)
  const blocks: string[] = []
  const inline = (current: Nodes): string => {
    if (current.type === 'image' || current.type === 'imageReference') return current.alt ?? ''
    if (current.type === 'break') return '\n'
    if (current.type === 'footnoteReference') return `[^${current.label ?? current.identifier}]`
    if ('children' in current) return (current.children as Nodes[]).map(inline).join('')
    return 'value' in current && typeof current.value === 'string' ? current.value : ''
  }
  const block = (current: RootContent) => {
    switch (current.type) {
      case 'definition':
        return
      case 'list':
      case 'blockquote':
      case 'listItem':
      case 'footnoteDefinition':
        current.children.forEach((child) => block(child as RootContent))
        return
      case 'table':
        tableRows(current, (cell) => cell.map(inline)).forEach((row) => blocks.push(row.join(' | ')))
        return
      case 'thematicBreak':
        return
      default:
        blocks.push(inline(current))
    }
  }
  root.children.forEach(block)
  return blocks
    .map((value) => value.trim())
    .filter(Boolean)
    .join('\n')
}
