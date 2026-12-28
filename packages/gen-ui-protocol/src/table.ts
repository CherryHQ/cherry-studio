import type { GenUiDocument, GenUiNode } from './document'

export interface GenUiSort {
  key: string
  direction: 'ascending' | 'descending'
}

/** Source indices for one view. Ties keep their source order and absent values sort last in either direction. */
export function genUiTableOrder(
  table: Extract<GenUiNode, { type: 'Table' }>,
  nodes: GenUiDocument['nodes'],
  values: ReadonlyMap<string, unknown>,
  sort?: GenUiSort
): number[] {
  const { columns, rows, filter } = table.props
  const data =
    rows ??
    table.children.map((id) => {
      const row = nodes[id]
      return row?.type === 'TableRow' ? row.props.data : undefined
    })
  const at = (index: number, key: string) => {
    const record = data[index]
    return record && Object.hasOwn(record, key) ? record[key] : null
  }
  let order = data.map((_, index) => index)
  if (filter) {
    const selected = values.get(filter.field)
    if (typeof selected === 'string' && selected !== filter.all) {
      order = order.filter((index) => {
        const value = at(index, filter.key)
        return value != null && String(value) === selected
      })
    }
  }
  if (!sort) return order
  const type = columns.find((column) => column.key === sort.key)?.sort
  if (!type) return order
  const value = (index: number) => {
    const cell = at(index, sort.key)
    return typeof cell === (type === 'number' ? 'number' : 'string') ? cell : null
  }
  return order.sort((left, right) => {
    const a = value(left)
    const b = value(right)
    if (a == null || b == null) return Number(a == null) - Number(b == null)
    const comparison = a < b ? -1 : a > b ? 1 : 0
    return sort.direction === 'ascending' ? comparison : -comparison
  })
}
