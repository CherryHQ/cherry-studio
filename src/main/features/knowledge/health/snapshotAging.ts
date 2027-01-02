/**
 * Reads the OKF frontmatter `timestamp` from snapshot file text (the first
 * `---`…`---` block only — a later body line that merely looks like the key is
 * not the header). Deliberately does NOT import the writer's inverse guarantee:
 * this is a tolerant reader for reporting, and a missing/unparsable value reads
 * as `undefined` so health reporting never false-alarms on a file it cannot
 * understand. If synthesis aging (#31382) grows the same need, this is the
 * shared snapshot-aging helper to reuse.
 */
export function readSnapshotTimestamp(text: string): string | undefined {
  if (!text.startsWith('---\n')) return undefined
  const closeStart = text.indexOf('\n---\n', 3)
  if (closeStart === -1) return undefined
  const block = text.slice(4, closeStart)
  for (const line of block.split('\n')) {
    if (!line.startsWith('timestamp: ')) continue
    const raw = line.slice('timestamp: '.length)
    try {
      const value = JSON.parse(raw)
      if (typeof value !== 'string') return undefined
      return Number.isNaN(Date.parse(value)) ? undefined : value
    } catch {
      return undefined
    }
  }
  return undefined
}
