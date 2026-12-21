import { buildGenUiView } from '@cherrystudio/gen-ui-protocol'

function escapeMarkdown(text: string): string {
  return text.replace(/[\\`*_\]<>|&~$#!+().:\-=]/g, '\\$&')
}

function codeText(text: string): string {
  if (text === '') return ''
  const fence = '`'.repeat(Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length)) + 1)
  if (/[\r\n]/.test(text)) {
    const blockFence = '`'.repeat(Math.max(3, fence.length))
    return `${blockFence}\n${text}\n${blockFence}`
  }
  const padding =
    text.startsWith('`') ||
    text.endsWith('`') ||
    (text.trim().length > 0 && (text.startsWith(' ') || text.endsWith(' ')))
      ? ' '
      : ''
  return `${fence}${padding}${text}${padding}${fence}`
}

function tableRow(cells: string[], literalText: (text: string) => string): string {
  return `| ${cells.map((cell) => literalText(cell.replace(/[\r\n]+/g, ' '))).join(' | ')} |`
}

export function getGenUiText(input: unknown, format: 'markdown' | 'text' = 'markdown'): string {
  const view = buildGenUiView(input)
  if (!view) return ''

  const literalText = format === 'markdown' ? escapeMarkdown : (text: string) => text
  const lines: string[] = []
  const visit = (id: string) => {
    const element = view.elements[id]
    switch (element.type) {
      case 'Card':
        if (element.props.title) lines.push(literalText(element.props.title))
        if (element.props.description) lines.push(literalText(element.props.description))
        break
      case 'Tab':
      case 'Badge':
        lines.push(literalText(element.props.label))
        break
      case 'Alert':
        if (element.props.title) lines.push(literalText(element.props.title))
        lines.push(literalText(element.props.text))
        break
      case 'List': {
        const { items, ordered } = element.props
        lines.push('')
        items.forEach((item, index) => lines.push(`${ordered ? `${index + 1}.` : '-'} ${literalText(item)}`))
        lines.push('')
        break
      }
      case 'Table': {
        const { columns, rows } = element.props
        lines.push(
          '',
          tableRow(
            columns.map((column) => column.label),
            literalText
          ),
          `| ${columns.map(() => '---').join(' | ')} |`
        )
        for (const row of rows) {
          lines.push(
            tableRow(
              columns.map(({ key }) => (Object.hasOwn(row, key) ? String(row[key] ?? '') : '')),
              literalText
            )
          )
        }
        lines.push('')
        break
      }
      case 'Chart': {
        const { title, categories, series } = element.props
        if (title) lines.push(literalText(title))
        for (const { name, values } of series) {
          const points = values.map((value, index) =>
            categories[index] === undefined ? String(value) : `${literalText(categories[index])}: ${value}`
          )
          lines.push(`${literalText(name)}: ${points.join(', ')}`)
        }
        break
      }
      case 'Text':
        lines.push(
          format === 'markdown' && element.props.variant === 'code'
            ? codeText(element.props.text)
            : literalText(element.props.text)
        )
        break
      case 'Metric': {
        const { label, value, delta } = element.props
        lines.push(`${literalText(label)}: ${literalText(value)}${delta ? ` (${literalText(delta)})` : ''}`)
        break
      }
      case 'Progress': {
        const { label, value } = element.props
        lines.push(`${label ? `${literalText(label)}: ` : ''}${Math.round(value)}%`)
        break
      }
    }
    element.children.forEach(visit)
  }
  visit(view.root)
  if (lines[0] === '') lines.shift()
  if (lines.at(-1) === '') lines.pop()
  return lines.join('\n')
}
