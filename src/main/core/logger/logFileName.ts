export type LogFileFamily = 'app' | 'app-error'

/** One daily log file written by LoggerService's rotating transports. */
export interface LogFileName {
  readonly family: LogFileFamily
  /** Local calendar day, `YYYY-MM-DD`. */
  readonly date: string
  /** 0 for the day's first file and legacy `.log.N` shards, 1 for current `.N.log` shards. */
  readonly generation: 0 | 1
  readonly shard: number
}

// Size rotation names shards `app.<date>.N.log`; builds before the transports set `extension`
// wrote `app.<date>.log.N`, and those stay on disk until retention removes them.
const LOG_FILE_NAME = /^(app|app-error)\.(\d{4}-\d{2}-\d{2})(?:\.(\d+)\.log|\.log(?:\.(\d+))?)$/

export function parseLogFileName(name: string): LogFileName | undefined {
  const match = LOG_FILE_NAME.exec(name)
  if (!match) return undefined
  const [, family, date, current, legacy] = match
  return {
    family: family as LogFileFamily,
    date,
    generation: current ? 1 : 0,
    shard: Number(current ?? legacy ?? 0)
  }
}

/**
 * Write order of two files of one family, oldest first. Modification times cannot decide it: the
 * rotator opens the next shard before the previous one finishes flushing.
 */
export function compareLogFileNames(a: LogFileName, b: LogFileName): number {
  if (a.date !== b.date) return a.date < b.date ? -1 : 1
  return a.generation - b.generation || a.shard - b.shard
}

/** Whether the file's local calendar day intersects `[fromMs, toMs]`. */
export function logFileOverlaps(logFile: LogFileName, fromMs: number, toMs: number): boolean {
  const [year, month, day] = logFile.date.split('-').map(Number)
  const dayStart = new Date(year, month - 1, day)
  if (dayStart.getFullYear() !== year || dayStart.getMonth() !== month - 1 || dayStart.getDate() !== day) {
    return false
  }
  const nextDay = new Date(year, month - 1, day + 1)
  return dayStart.getTime() <= toMs && nextDay.getTime() > fromMs
}
