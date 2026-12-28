import { expect, it } from 'vitest'

import type { GhosttyRow } from '@shared/types/terminal'

import { encodeTerminalRows } from '../terminalFrame'

const row = (level: number): GhosttyRow => ({
  text: '界'.repeat(80),
  isWrapContinuation: false,
  wrapsToNext: false,
  cells: Array.from({ length: 80 }, (_, column) => ({
    text: '界',
    wide: 1,
    foreground: { r: level, g: column % 10, b: 0 },
    background: { r: 0, g: 0, b: 0 },
    bold: false,
    italic: false,
    invisible: false,
    strikethrough: false,
    overline: false,
    underline: false,
    selected: false
  }))
})

it('returns exactly the leading rows whose JSON fits the limit', () => {
  // Every other row repeats the styles of the row above it.
  const rows = Array.from({ length: 24 }, (_, index) => row(index >> 1))
  for (let count = 1; count <= rows.length; count++) {
    const fitting = encodeTerminalRows(rows.slice(0, count))
    const bytes = Buffer.byteLength(JSON.stringify(fitting))
    expect(encodeTerminalRows(rows, bytes)).toEqual(fitting)
    expect(encodeTerminalRows(rows, bytes - 1)).toEqual(encodeTerminalRows(rows.slice(0, count - 1)))
  }
})
