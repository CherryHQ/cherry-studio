export const MAX_DIFF_FILE_BYTES = 1024 * 1024
export const MAX_DIFF_LINES = 5000
export const MAX_AI_COMMIT_DIFF_CHARS = 20_000

const BINARY_PROBE_BYTES = 8192

export function isBinaryBuffer(buffer: Buffer): boolean {
  const limit = Math.min(buffer.length, BINARY_PROBE_BYTES)
  for (let i = 0; i < limit; i++) {
    if (buffer[i] === 0) return true
  }
  return false
}

export function isGitBinaryPatch(patch: string): boolean {
  return /^Binary files .+ differ$/mu.test(patch) || /^GIT binary patch$/mu.test(patch)
}

export function countPatchStats(patch: string): { additions: number; deletions: number; lineCount: number } {
  if (!patch) return { additions: 0, deletions: 0, lineCount: 0 }
  const lines = patch.split(/\r?\n/u)
  let additions = 0
  let deletions = 0
  for (const line of lines) {
    if (line.startsWith('+++') || line.startsWith('---')) continue
    if (line.startsWith('+')) additions += 1
    else if (line.startsWith('-')) deletions += 1
  }
  return { additions, deletions, lineCount: lines.length }
}

/**
 * Synthesize a Unified Diff for untracked or unborn-HEAD text files.
 */
export function buildFullAdditionPatch(
  repoRelPath: string,
  content: string
): {
  patch: string
  additions: number
  deletions: number
  lineCount: number
} {
  if (!content) {
    return {
      patch: `--- /dev/null\n+++ b/${repoRelPath}\n`,
      additions: 0,
      deletions: 0,
      lineCount: 0
    }
  }
  const normalized = content.replace(/\r\n/gu, '\n')
  const rawLines = normalized.split('\n')
  if (rawLines.at(-1) === '') rawLines.pop()
  const additions = rawLines.length
  const body = rawLines.map((line) => `+${line}`).join('\n')
  const patch = `--- /dev/null\n+++ b/${repoRelPath}\n@@ -0,0 +1,${additions} @@\n${body}\n`
  return {
    patch,
    additions,
    deletions: 0,
    lineCount: additions
  }
}

export function sanitizeGeneratedCommitMessage(raw: string): string {
  let text = raw.trim()
  const fenceMatch = /^```[a-zA-Z0-9_-]*\n([\s\S]*?)\n```$/u.exec(text)
  if (fenceMatch?.[1]) {
    text = fenceMatch[1].trim()
  }
  if (
    (text.startsWith('"') && text.endsWith('"')) ||
    (text.startsWith("'") && text.endsWith("'")) ||
    (text.startsWith('`') && text.endsWith('`'))
  ) {
    text = text.slice(1, -1).trim()
  }
  return text
}
