export function getGenerationTokensPerSecond(entry: {
  outputTokens: number | null
  timeFirstTokenMs: number | null
  timeCompletionMs: number | null
}): number | undefined {
  if (!entry.outputTokens || !entry.timeCompletionMs) return undefined
  const ttftMs = entry.timeFirstTokenMs
  const generationMs =
    ttftMs !== null && ttftMs < entry.timeCompletionMs ? entry.timeCompletionMs - ttftMs : entry.timeCompletionMs
  return generationMs > 0 ? entry.outputTokens / (generationMs / 1000) : undefined
}
