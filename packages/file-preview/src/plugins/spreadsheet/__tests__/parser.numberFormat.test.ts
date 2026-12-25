import { describe, expect, it } from 'vitest'

import { formatCellValue } from '../worker/numberFormat'

describe('formatCellValue', () => {
  it('selects conditional calendar and elapsed formats using the original 1904 serial', () => {
    const sixHours = new Date('1904-01-01T06:00:00Z')
    expect(formatCellValue(sixHours, '[<1]yyyy-mm-dd;[ss]', true)).toBe('1904-01-01')
    expect(formatCellValue(sixHours, '[<1][ss];yyyy-mm-dd', true)).toBe('21600')
    expect(formatCellValue(sixHours, '[ss]', true)).toBe('21600')
    expect(formatCellValue(sixHours.toISOString(), '[h]:mm;[Red]-[h]:mm', true)).toBe('6:00')
  })

  it('null/undefined -> empty string', () => {
    expect(formatCellValue(null, undefined, false)).toBe('')
    expect(formatCellValue(undefined, undefined, false)).toBe('')
  })

  it('General format: integer has no decimal point', () => {
    expect(formatCellValue(42, undefined, false)).toBe('42')
  })

  it('General format: string passes through unchanged', () => {
    expect(formatCellValue('hello', undefined, false)).toBe('hello')
  })

  it('General format: boolean -> TRUE/FALSE', () => {
    expect(formatCellValue(true, undefined, false)).toBe('TRUE')
    expect(formatCellValue(false, undefined, false)).toBe('FALSE')
  })

  it('General format: very large number falls back to scientific notation without throwing', () => {
    const text = formatCellValue(12345678901234, undefined, false)
    expect(text.length).toBeGreaterThan(0)
  })

  it('error-code strings pass through unaffected by numFmt', () => {
    expect(formatCellValue('#DIV/0!', '#,##0.00', false)).toBe('#DIV/0!')
  })

  it('percent format', () => {
    expect(formatCellValue(0.4567, '0.00%', false)).toBe('45.67%')
  })

  it('thousands separator + fixed decimals', () => {
    expect(formatCellValue(1234.5, '#,##0.00', false)).toBe('1,234.50')
  })

  it('date format (1900 system)', () => {
    const date = new Date(Date.UTC(2026, 0, 15))
    expect(formatCellValue(date, 'yyyy-mm-dd', false)).toBe('2026-01-15')
  })

  it('date1904 flag does not affect formatting a JS Date (ExcelJS already resolved it to an absolute instant)', () => {
    const date = new Date(Date.UTC(2026, 0, 15))
    expect(formatCellValue(date, 'yyyy-mm-dd', true)).toBe('2026-01-15')
  })

  it('date-time format preserves time-of-day fraction', () => {
    const date = new Date(Date.UTC(2026, 0, 15, 13, 30, 0))
    expect(formatCellValue(date, 'yyyy-mm-dd hh:mm:ss', false)).toBe('2026-01-15 13:30:00')
  })

  it('invalid format string falls back to String(raw) instead of throwing', () => {
    expect(formatCellValue(123, 'bogus[[[', false)).toBe('123')
  })

  it('known Excel serial reference: 2024-01-01 is serial 45292 (1900 system)', () => {
    // Sanity-check against a widely-known Excel serial to validate the epoch handling,
    // independent of the date1904 branch.
    const date = new Date(Date.UTC(2024, 0, 1))
    expect(formatCellValue(date, '0', false)).toBe('45292')
  })

  it('strict toISOString-shaped string with a date format renders as a date', () => {
    // parseWorkbook stores Date values in toISOString() form; formula result backfill uses the same path.
    expect(formatCellValue('2026-01-15T00:00:00.000Z', 'yyyy-mm-dd', false)).toBe('2026-01-15')
  })

  it.each([
    ['1'], // new Date("1") is valid in V8 (2001-01-01), so the strict ISO gate must reject it.
    ['2026'],
    ['Jan 15 2026'],
    ['2026-01-15'], // Date-only value without a time part, not a toISOString() product.
    ['2026-01-15T00:00:00Z'] // Missing milliseconds, not a toISOString() product.
  ])('literal text %s with a date-like numFmt stays text', (raw) => {
    expect(formatCellValue(raw, 'yyyy-mm-dd', false)).toBe(raw)
  })

  it('ISO-shaped but impossible date falls through to plain text', () => {
    expect(formatCellValue('2026-13-45T00:00:00.000Z', 'yyyy-mm-dd', false)).toBe('2026-13-45T00:00:00.000Z')
  })
})
