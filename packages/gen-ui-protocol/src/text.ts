import type { GenUiCell, GenUiDocument, GenUiNode } from './document'

const bold = (text: string) => `**${text}**`
const present = (text: string | undefined): text is string => !!text

// Pipes and line breaks would end a Markdown table cell early.
const cell = (value: GenUiCell | string) =>
  String(value ?? '')
    .replace(/\|/g, '\\|')
    .replace(/\r?\n/g, ' ')

function table(header: string[], rows: GenUiCell[][]): string {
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
      // Spaces and parentheses would end a Markdown link target early.
      return [source?.kind === 'url' ? `![${alt}](${source.url.replace(/[\s()]/g, encodeURIComponent)})` : alt]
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
    case 'Table':
      return [
        table(
          node.props.columns.map((column) => column.label),
          node.props.cells
        )
      ]
    case 'List':
      return [node.props.items.map((item, index) => `${node.props.ordered ? `${index + 1}.` : '-'} ${item}`).join('\n')]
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

/** The UI as Markdown, for wherever it cannot be drawn: copying, exporting, naming a topic and the like. */
export function genUiToMarkdown(document: GenUiDocument): string {
  const blocks: string[] = []
  const visit = (id: string) => {
    const node = Object.hasOwn(document.nodes, id) ? document.nodes[id] : undefined
    if (!node) return
    blocks.push(...own(node))
    node.children.forEach(visit)
  }
  visit(document.root)
  return blocks.join('\n\n')
}
