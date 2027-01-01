import type { GenUiDocument, GenUiNode } from './document'
import type { GenUiElement } from './read'

type Cell = string | number | null

const bold = (text: string) => `**${text}**`
const present = (text: string | undefined): text is string => !!text

// Pipes and line breaks would end a Markdown table cell early; a backslash already before a pipe would
// otherwise escape the escape and let the pipe split the cell.
const cell = (value: Cell) =>
  String(value ?? '')
    .replace(/[\\|]/g, '\\$&')
    .replace(/\r\n?|\n/g, ' ')

// Brackets and backslashes would end or escape the alt text early.
const altText = (text: string) => text.replace(/[\\[\]]/g, '\\$&')

// encodeURIComponent leaves parentheses as they are, and an unmatched one ends a Markdown link target.
const linkTarget = (url: string) =>
  url.replace(/[\s()]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`)

function table(header: string[], rows: Cell[][]): string {
  return [header, header.map(() => '---'), ...rows].map((row) => `| ${row.map(cell).join(' | ')} |`).join('\n')
}

// Copy, nested cells and oversized history share this projection. Never include action payloads.
export function* displayLines(node: GenUiElement): Iterable<string> {
  switch (node.type) {
    case 'Card':
      yield* [node.props.title, node.props.description].filter(present)
      break
    case 'Alert':
      yield* [node.props.title, node.props.text].filter(present)
      break
    case 'Text':
      yield node.props.text
      break
    case 'Image':
      yield node.props.alt
      break
    case 'Tab':
    case 'Badge':
      yield node.props.label
      break
    case 'Metric': {
      const { label, value, delta, trend } = node.props
      const arrow = trend === 'up' ? '▲ ' : trend === 'down' ? '▼ ' : ''
      yield `${label}: ${value}${delta ? ` (${arrow}${delta})` : ''}`
      break
    }
    case 'Progress': {
      const percent = `${Math.round(node.props.value)}%`
      yield node.props.label ? `${node.props.label}: ${percent}` : percent
      break
    }
    case 'List':
      yield* node.props.items ?? []
      break
    case 'Table': {
      const { columns, rows } = node.props
      yield columns.map(({ label }) => label).join(' | ')
      for (const row of rows ?? []) {
        yield columns.map(({ key }) => (Object.hasOwn(row, key) ? row[key] : null)).join(' | ')
      }
      break
    }
    case 'Chart': {
      const { title, categories, series } = node.props
      if (title) yield title
      yield series.map(({ name }) => name).join(' | ')
      for (const [i, category] of categories.entries()) {
        yield [category, ...series.map(({ values }) => values[i])].join(' | ')
      }
      break
    }
  }
}

function plainText(document: GenUiDocument, id: string): string {
  const lines: string[] = []
  const visit = (key: string) => {
    if (!Object.hasOwn(document.nodes, key)) return
    const node = document.nodes[key]
    for (const line of displayLines(node)) if (line) lines.push(line)
    node.children.forEach(visit)
  }
  visit(id)
  return lines.join('\n')
}

/** Readable text in document order, without Markdown formatting or interactive controls. */
export function genUiToPlainText(document: GenUiDocument): string {
  return plainText(document, document.root)
}

function own(node: GenUiNode, includeImages: boolean): string[] {
  switch (node.type) {
    case 'Card':
      return [node.props.title && bold(node.props.title), node.props.description].filter(present)
    case 'Tab':
      return [bold(node.props.label)]
    case 'Text':
      return [
        node.props.variant === 'title' || node.props.variant === 'heading' ? bold(node.props.text) : node.props.text
      ]
    case 'Image': {
      const { source, alt } = node.props
      if (!includeImages) return [altText(alt)]
      return [source?.kind === 'url' ? `![${altText(alt)}](${linkTarget(source.url)})` : altText(alt)]
    }
    case 'Alert':
      return [
        [node.props.title && bold(node.props.title), node.props.text].filter(present).join('\n\n').replace(/^/gm, '> ')
      ]
    case 'Chart': {
      const { title, categories, series } = node.props
      const rows = categories.map((category, index) => [category, ...series.map(({ values }) => values[index] ?? null)])
      return [title && bold(title), table(['', ...series.map(({ name }) => name)], rows)].filter(present)
    }
    default:
      return [...displayLines(node)]
  }
}

export interface GenUiMarkdownOptions {
  /** Set to false to keep only the alternative text of each image. */
  includeImages?: boolean
}

/** The UI as Markdown, for wherever it cannot be drawn, such as copying and exporting. */
export function genUiToMarkdown(document: GenUiDocument, { includeImages = true }: GenUiMarkdownOptions = {}): string {
  const visit = (id: string): string => {
    const node = Object.hasOwn(document.nodes, id) ? document.nodes[id] : undefined
    if (!node) return ''
    if (node.type === 'Table') {
      const { columns, rows } = node.props
      const values = rows
        ? rows.map((row) => columns.map(({ key }) => (Object.hasOwn(row, key) ? (row[key] ?? null) : null)))
        : node.children.map((child) => {
            const row = document.nodes[child]
            return columns.map((_, index) => (row.children[index] ? plainText(document, row.children[index]) : ''))
          })
      return table(
        columns.map((column) => column.label),
        values
      )
    }
    if (node.type === 'List') {
      const items = node.props.items ?? node.children.map(visit).filter(present)
      return items
        .map((item, index) => {
          const marker = node.props.ordered ? `${index + 1}. ` : '- '
          return marker + item.replace(/\n(?=.)/g, '\n' + ' '.repeat(marker.length))
        })
        .join('\n')
    }
    return [...own(node, includeImages), ...node.children.map(visit)].filter(present).join('\n\n')
  }
  return visit(document.root)
}
