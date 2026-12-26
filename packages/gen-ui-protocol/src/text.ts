import type { GenUiDocument, GenUiNode } from './document'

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

function own(node: GenUiNode): string[] {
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
      return [source?.kind === 'url' ? `![${altText(alt)}](${linkTarget(source.url)})` : alt]
    }
    case 'Metric':
      return [`${node.props.label}: ${node.props.value}${node.props.delta ? ` (${node.props.delta})` : ''}`]
    case 'Badge':
      return [node.props.label]
    case 'Progress': {
      const percent = `${Math.round(node.props.value)}%`
      return [node.props.label ? `${node.props.label}: ${percent}` : percent]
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
      // Layout adds no text of its own; fields, Buttons, Icons and Dividers mean nothing without the UI.
      return []
  }
}

/** The UI as Markdown, for wherever it cannot be drawn, such as copying and exporting. */
export function genUiToMarkdown(document: GenUiDocument): string {
  const visit = (id: string): string => {
    const node = Object.hasOwn(document.nodes, id) ? document.nodes[id] : undefined
    if (!node) return ''
    if (node.type === 'Table') {
      const { columns, rows } = node.props
      const values = rows
        ? rows.map((row) => columns.map(({ key }) => (Object.hasOwn(row, key) ? (row[key] ?? null) : null)))
        : node.children.map((child) => {
            const row = document.nodes[child]
            return columns.map((_, index) => (row.children[index] ? visit(row.children[index]) : ''))
          })
      return table(
        columns.map((column) => column.label),
        values
      )
    }
    if (node.type === 'List') {
      const items = node.props.items ?? node.children.map(visit).filter(present)
      return items.map((item, index) => `${node.props.ordered ? `${index + 1}.` : '-'} ${item}`).join('\n')
    }
    return [...own(node), ...node.children.map(visit)].filter(present).join('\n\n')
  }
  return visit(document.root)
}
