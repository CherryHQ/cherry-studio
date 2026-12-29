export interface DiffLineHunk {
  oldString?: string
  newString?: string
}

const MAX_LINE_COMPARISONS = 2_000_000

function splitNormalizedLines(text: string): string[] {
  if (!text) return []
  const normalized = text.replace(/\r\n/g, '\n')
  return normalized.endsWith('\n') ? normalized.slice(0, -1).split('\n') : normalized.split('\n')
}

function computeLcsLength(oldSlice: readonly string[], newSlice: readonly string[]): number | null {
  const m = oldSlice.length
  const n = newSlice.length
  if (m === 0 || n === 0) return 0
  // Myers frontier. Bound both the edit distance and comparisons on repetitive inputs.
  const limit = Math.min(m + n, 2048)
  if (Math.abs(m - n) > limit) return null
  const offset = limit + 1
  const frontier = new Int32Array(2 * limit + 3)
  let remaining = MAX_LINE_COMPARISONS
  for (let d = 0; d <= limit; d++) {
    for (let k = -d; k <= d; k += 2) {
      const i = offset + k
      let x = k === -d || (k !== d && frontier[i - 1] < frontier[i + 1]) ? frontier[i + 1] : frontier[i - 1] + 1
      let y = x - k
      while (x < m && y < n) {
        if (--remaining < 0) return null
        if (oldSlice[x] !== newSlice[y]) break
        x++
        y++
      }
      frontier[i] = x
      if (x >= m && y >= n) return (m + n - d) / 2
    }
  }
  return null
}

function computeHunkLineStats(oldString: string, newString: string) {
  if (oldString.length + newString.length > 512 * 1024) return null
  if (oldString === newString) return { additions: 0, deletions: 0 }
  const oldLines = splitNormalizedLines(oldString)
  const newLines = splitNormalizedLines(newString)
  if (oldLines.length === 0) return { additions: newLines.length, deletions: 0 }
  if (newLines.length === 0) return { additions: 0, deletions: oldLines.length }

  let prefix = 0
  const minLen = Math.min(oldLines.length, newLines.length)
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) {
    prefix++
  }

  let suffix = 0
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++
  }

  const oldSlice = oldLines.slice(prefix, oldLines.length - suffix)
  const newSlice = newLines.slice(prefix, newLines.length - suffix)
  const lcs = computeLcsLength(oldSlice, newSlice)
  if (lcs === null) return null
  return {
    additions: newSlice.length - lcs,
    deletions: oldSlice.length - lcs
  }
}

export function getEditLineStats(change: { hunks: readonly DiffLineHunk[]; partial?: boolean }) {
  if (!change.hunks.length || change.partial) return null
  let additions = 0
  let deletions = 0
  for (const hunk of change.hunks) {
    const delta = computeHunkLineStats(hunk.oldString ?? '', hunk.newString ?? '')
    if (!delta) return null
    additions += delta.additions
    deletions += delta.deletions
  }
  return { additions, deletions }
}
