// oxlint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g
const URL_CREDENTIALS_RE = /([a-z][a-z0-9+.-]*:\/\/)([^@\s/]+)@/gi
const TOKEN_RE = /\b(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+)\b/g
const PROGRESS_PERCENT_RE = /\b(\d{1,3})%/

export interface CloneProgressUpdate {
  readonly statusLine?: string
  readonly percent?: number
  readonly logLines?: readonly string[]
}

/** Strips ANSI control sequences and redacts URL credentials or tokens from Git/CLI output. */
export function sanitizeCloneLogLine(raw: string): string {
  return raw.replace(ANSI_ESCAPE_RE, '').replace(URL_CREDENTIALS_RE, '$1***@').replace(TOKEN_RE, '***').trim()
}

export function parseCloneProgressPercent(line: string): number | undefined {
  const match = PROGRESS_PERCENT_RE.exec(line)
  if (!match) return undefined
  const value = Number(match[1])
  if (!Number.isInteger(value) || value < 0 || value > 100) return undefined
  return value
}

export interface CloneProgressStream {
  push(chunk: string): void
  flush(): void
  dispose(): void
}

/**
 * Incrementally parses `\r` progress overwrites and `\n` committed lines from stderr chunks,
 * throttling rapid `\r` updates while flushing `\n` lines immediately.
 */
export function createCloneProgressStream(
  onUpdate: (update: CloneProgressUpdate) => void,
  throttleMs = 100
): CloneProgressStream {
  let buffer = ''
  let lastWasStandaloneCr = false
  let lastCrLine = ''
  let latestStatusLine: string | undefined
  let latestPercent: number | undefined
  let pendingLogLines: string[] = []
  let dirty = false
  let timer: ReturnType<typeof setTimeout> | null = null
  let disposed = false

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  }

  const emitNow = () => {
    clearTimer()
    if (disposed || (!dirty && pendingLogLines.length === 0)) return
    dirty = false
    const batch = pendingLogLines
    pendingLogLines = []
    onUpdate({
      ...(latestStatusLine !== undefined ? { statusLine: latestStatusLine } : {}),
      ...(latestPercent !== undefined ? { percent: latestPercent } : {}),
      ...(batch.length > 0 ? { logLines: batch } : {})
    })
  }

  const scheduleCrEmit = () => {
    if (disposed) return
    if (throttleMs <= 0) {
      emitNow()
      return
    }
    if (timer === null) {
      timer = setTimeout(emitNow, throttleMs)
    }
  }

  const handleLine = (rawLine: string, commitLog: boolean) => {
    const line = sanitizeCloneLogLine(rawLine)
    if (!line) {
      if (commitLog) lastCrLine = ''
      return
    }
    latestStatusLine = line
    dirty = true
    const percent = parseCloneProgressPercent(line)
    if (percent !== undefined) {
      latestPercent = percent
    }
    if (commitLog) {
      lastCrLine = ''
      pendingLogLines.push(line)
      emitNow()
    } else {
      lastCrLine = line
      scheduleCrEmit()
    }
  }

  return {
    push(chunk: string) {
      if (disposed || !chunk) return
      let startIndex = 0
      if (lastWasStandaloneCr) {
        lastWasStandaloneCr = false
        if (chunk[0] === '\n') {
          startIndex = 1
          if (lastCrLine) {
            pendingLogLines.push(lastCrLine)
            dirty = true
            lastCrLine = ''
            emitNow()
          }
        }
      }
      for (let i = startIndex; i < chunk.length; i += 1) {
        const ch = chunk[i]
        if (ch === '\r') {
          if (i + 1 < chunk.length && chunk[i + 1] === '\n') {
            handleLine(buffer, true)
            buffer = ''
            i += 1
          } else {
            handleLine(buffer, false)
            buffer = ''
            if (i === chunk.length - 1) {
              lastWasStandaloneCr = true
            }
          }
        } else if (ch === '\n') {
          handleLine(buffer, true)
          buffer = ''
        } else {
          buffer += ch
        }
      }
    },
    flush() {
      if (disposed) return
      clearTimer()
      if (buffer) {
        const remaining = buffer
        buffer = ''
        handleLine(remaining, true)
      } else if (dirty || pendingLogLines.length > 0) {
        emitNow()
      }
    },
    dispose() {
      disposed = true
      dirty = false
      clearTimer()
      pendingLogLines = []
      buffer = ''
      lastCrLine = ''
      lastWasStandaloneCr = false
    }
  }
}
