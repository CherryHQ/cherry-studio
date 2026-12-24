/** ChatGPT exports Unix seconds; Claude exports ISO dates with a timezone. */
export function importTimestamp(value: number | string | null | undefined): string | undefined {
  if (typeof value !== 'number' && typeof value !== 'string') return undefined
  const date = new Date(typeof value === 'number' ? value * 1000 : value)
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined
}
