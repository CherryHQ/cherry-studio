import { buildGenUiView } from '@cherrystudio/gen-ui-protocol'

function tableRow(cells: string[]): string {
  const escaped = cells.map((cell) => cell.replace(/[\r\n]+/g, ' ').replace(/[\\`*_[\]<>|&~]/g, '\\$&'))
  return `| ${escaped.join(' | ')} |`
}

export function getGenUiText(input: unknown): string {
  const view = buildGenUiView(input)
  if (!view) return ''

  const lines: string[] = []
  const visit = (id: string) => {
    const element = view.elements[id]
    switch (element.type) {
      case 'Card':
        if (element.props.title) lines.push(element.props.title)
        if (element.props.description) lines.push(element.props.description)
        break
      case 'Tab':
      case 'Badge':
        lines.push(element.props.label)
        break
      case 'Alert':
        if (element.props.title) lines.push(element.props.title)
        lines.push(element.props.text)
        break
      case 'List': {
        const { items, ordered } = element.props
        lines.push('')
        items.forEach((item, index) => lines.push(`${ordered ? `${index + 1}.` : '-'} ${item}`))
        lines.push('')
        break
      }
      case 'Table': {
        const { columns, rows } = element.props
        lines.push('', tableRow(columns.map((column) => column.label)), tableRow(columns.map(() => '---')))
        for (const row of rows) {
          lines.push(tableRow(columns.map(({ key }) => (Object.hasOwn(row, key) ? String(row[key] ?? '') : ''))))
        }
        lines.push('')
        break
      }
      case 'Chart': {
        const { title, categories, series } = element.props
        if (title) lines.push(title)
        for (const { name, values } of series) {
          const points = values.map((value, index) =>
            categories[index] === undefined ? String(value) : `${categories[index]}: ${value}`
          )
          lines.push(`${name}: ${points.join(', ')}`)
        }
        break
      }
      case 'Text':
        lines.push(element.props.text)
        break
      case 'Metric': {
        const { label, value, delta } = element.props
        lines.push(`${label}: ${value}${delta ? ` (${delta})` : ''}`)
        break
      }
      case 'Progress': {
        const { label, value } = element.props
        lines.push(`${label ? `${label}: ` : ''}${Math.round(value)}%`)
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
