export interface ParsedDiffFile {
  readonly path: string
  readonly patch: string
}

/**
 * Splits `gh pr diff` unified diff output into per-file sections keyed by target path.
 */
export function parseUnifiedDiff(rawDiff: string): readonly ParsedDiffFile[] {
  if (!rawDiff.trim()) return []
  const chunks = rawDiff.split(/^diff --git /m)
  const files: ParsedDiffFile[] = []
  for (const chunk of chunks) {
    if (!chunk.trim()) continue
    const firstNewline = chunk.indexOf('\n')
    const header = firstNewline >= 0 ? chunk.slice(0, firstNewline) : chunk
    const bMatch = /\bb\/(.+)$/.exec(header.trim())
    const filePath = bMatch?.[1] ?? header.trim()
    files.push({
      path: filePath,
      patch: `diff --git ${chunk}`
    })
  }
  return files
}
