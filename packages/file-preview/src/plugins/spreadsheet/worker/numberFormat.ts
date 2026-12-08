import * as numfmt from 'numfmt'

/** Reverse ExcelJS's epoch conversion, including serials below 61 that represent short durations. */
export function dateToExcelSerial(date: Date, date1904 = false): number {
  const epoch = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30)
  return (date.getTime() - epoch) / 86_400_000
}

function selectFormatSection(pattern: string, serial: number): string | undefined {
  if (!/;|\[[<=>]/.test(pattern)) return pattern

  const sections = [{ condition: '', format: '' }]
  for (const token of numfmt.tokenize(pattern)) {
    const section = sections[sections.length - 1]
    if (token.type === numfmt.tokenTypes.BREAK) sections.push({ condition: '', format: '' })
    else if (token.type === numfmt.tokenTypes.CONDITION) section.condition += token.raw
    else section.format += token.raw
  }
  // Ask numfmt to select the section on the original serial, before shifting any calendar date.
  const selector = sections.map(({ condition, format }, index) => `${condition}${format}"section${index}"`).join(';')
  const match = /section(\d+)$/.exec(numfmt.format(selector, serial))
  return match ? sections[Number(match[1])].format : undefined
}

/** Fixed Date.prototype.toISOString() shape with milliseconds and Z; the only accepted string date path. */
const ISO_DATE_STRING_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

export function formatCellValue(raw: unknown, numFmt: string | undefined, date1904: boolean): string {
  const pattern = numFmt ?? 'General'

  if (raw === null || raw === undefined) {
    return ''
  }

  // ISO-shaped dates may arrive as strings, such as formula result backfill. parseWorkbook stores Date raw values as
  // toISOString() output. Accept only the strict shape so text cells like "1" are not rendered as dates by loose
  // Date parsing; all other strings remain plain text.
  if (typeof raw === 'string' && numFmt && numfmt.isDateFormat(numFmt) && ISO_DATE_STRING_RE.test(raw)) {
    const parsed = new Date(raw)
    if (!Number.isNaN(parsed.getTime())) {
      raw = parsed
    }
  }

  if (raw instanceof Date) {
    try {
      const serial = dateToExcelSerial(raw, date1904)
      if (!date1904) return numfmt.format(pattern, serial, { throws: true })

      // Only calendar fields need numfmt's 1900 origin. Elapsed time uses the original day count.
      const section = selectFormatSection(pattern, serial)
      if (section === '' && pattern) return ''
      if (section) {
        const { year, month, day } = numfmt.getFormatDateInfo(section)
        if (year || month || day) return numfmt.format(section, dateToExcelSerial(raw), { throws: true })
      }
      return numfmt.format(serial >= 0 ? (section ?? pattern) : pattern, serial, { throws: true })
    } catch {
      return String(raw)
    }
  }

  if (typeof raw === 'boolean') {
    try {
      return numfmt.format(pattern, raw, { throws: true })
    } catch {
      return raw ? 'TRUE' : 'FALSE'
    }
  }

  if (typeof raw === 'number') {
    try {
      return numfmt.format(pattern, raw, { throws: true })
    } catch {
      return String(raw)
    }
  }

  // Strings, including General, are returned as-is. If a format is specified, still try numfmt, e.g. '@' text format.
  try {
    return numfmt.format(pattern, raw, { throws: true })
  } catch {
    return String(raw)
  }
}
