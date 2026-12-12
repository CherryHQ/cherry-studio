type LogKind = 'app' | 'app-error'

export const logInstanceId = `p${process.pid}-${Date.now()}`

const LOG_FILE_NAME = /^((app|app-error)\.(\d{4}-\d{2}-\d{2})\.(?:log|(p\d+-\d+)\.jsonl))(?:\.(\d+))?$/

export function logFileTemplate(kind: LogKind, packaged: boolean): string {
  return `${kind}.%DATE%.${packaged ? `${logInstanceId}.jsonl` : 'log'}`
}

export function parseLogFileName(name: string) {
  const match = LOG_FILE_NAME.exec(name)
  if (!match) return undefined

  const [, base, kind, date, instanceId, shard] = match
  return { base, kind, date, instanceId, shard: Number(shard ?? 0) }
}
