import type { GhosttyCell, GhosttyRow, TerminalCellStyle, TerminalWireRow } from '@shared/types/terminal'

const jsonBytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength
/** The JSON bytes that `items` add to an array of `length` items: no brackets, but a comma after earlier items. */
const appendedBytes = (items: readonly unknown[], length: number) =>
  items.length ? jsonBytes(items) - 2 + Number(length > 0) : 0

/** Encodes rows from the first one until the next row would push the JSON past `maxBytes`. */
export function encodeTerminalRows(rows: readonly GhosttyRow[], maxBytes = Infinity) {
  const styles: TerminalCellStyle[] = []
  const ids = new Map<string, number>()
  const rowData: TerminalWireRow[] = []
  let bytes = jsonBytes({ styles, rowData })
  for (const row of rows) {
    const knownStyles = styles.length
    const cells = row.cells.map((cell) => {
      const flags =
        Number(cell.bold) |
        (Number(cell.italic) << 1) |
        (Number(cell.invisible) << 2) |
        (Number(cell.strikethrough) << 3) |
        (Number(cell.overline) << 4) |
        (Number(cell.underline) << 5) |
        (Number(cell.selected) << 6)
      const base = [
        cell.foreground.r,
        cell.foreground.g,
        cell.foreground.b,
        cell.background.r,
        cell.background.g,
        cell.background.b,
        flags
      ] as const
      const color = cell.underlineColor
      const style: TerminalCellStyle = color ? [...base, (color.r << 16) | (color.g << 8) | color.b] : base
      const key = style.join(',')
      let index = ids.get(key)
      if (index === undefined) {
        index = styles.length
        ids.set(key, index)
        styles.push(style)
      }
      return [index, cell.text, cell.wide] as const
    })
    const encoded = { ...row, cells }
    // Styles are numbered in order of first use, so a new row never changes the size of earlier ones.
    bytes += appendedBytes([encoded], rowData.length) + appendedBytes(styles.slice(knownStyles), knownStyles)
    if (bytes > maxBytes) {
      styles.length = knownStyles
      break
    }
    rowData.push(encoded)
  }
  return { styles, rowData }
}

export function decodeTerminalRows(
  rows: readonly TerminalWireRow[],
  styles: readonly TerminalCellStyle[]
): GhosttyRow[] {
  return rows.map((row) => ({
    ...row,
    cells: row.cells.map(([index, text, wide]): GhosttyCell => {
      const style = styles[index]
      if (!style) throw new Error('Invalid terminal cell style')
      const [r, g, b, br, bg, bb, flags, color] = style
      return {
        text,
        wide,
        foreground: { r, g, b },
        background: { r: br, g: bg, b: bb },
        bold: Boolean(flags & 1),
        italic: Boolean(flags & 2),
        invisible: Boolean(flags & 4),
        strikethrough: Boolean(flags & 8),
        overline: Boolean(flags & 16),
        underline: Boolean(flags & 32),
        ...(color !== undefined && { underlineColor: { r: color >> 16, g: (color >> 8) & 255, b: color & 255 } }),
        selected: Boolean(flags & 64)
      }
    })
  }))
}
