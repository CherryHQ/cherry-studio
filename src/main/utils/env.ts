import { isWin } from '@main/core/platform'

export interface SanitizedEnvResult<T extends NodeJS.ProcessEnv> {
  env: T
  affectedKeys: string[]
}

/**
 * Node's child_process rejects spawn environments containing NUL bytes in keys or values.
 * Drops NUL-bearing keys, strips embedded NUL bytes from string values, and reports affected
 * variable names (never values) for privacy-safe diagnostics.
 */
export function sanitizeSpawnEnvWithReport(env: Record<string, string>): SanitizedEnvResult<Record<string, string>>
export function sanitizeSpawnEnvWithReport(env: NodeJS.ProcessEnv): SanitizedEnvResult<NodeJS.ProcessEnv>
export function sanitizeSpawnEnvWithReport(env: NodeJS.ProcessEnv): SanitizedEnvResult<NodeJS.ProcessEnv> {
  const affectedKeys: string[] = []
  const out: NodeJS.ProcessEnv = {}
  for (const key of Object.keys(env)) {
    if (key.includes('\0')) {
      affectedKeys.push(key.replaceAll('\0', '') || '<empty>')
      continue
    }
    const value = env[key]
    if (typeof value === 'string' && value.includes('\0')) {
      out[key] = value.replaceAll('\0', '')
      affectedKeys.push(key)
    } else {
      out[key] = value
    }
  }
  return { env: out, affectedKeys }
}

/** Strip embedded NUL bytes from spawn environment keys and values without mutating the input. */
export function sanitizeSpawnEnv(env: Record<string, string>): Record<string, string>
export function sanitizeSpawnEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv
export function sanitizeSpawnEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return sanitizeSpawnEnvWithReport(env).env
}

export function getEnvironmentValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const key = isWin
    ? Object.keys(env)
        .sort()
        .find((key) => key.toUpperCase() === name.toUpperCase())
    : name
  return key === undefined ? undefined : env[key]
}

/** Windows child processes must receive one entry per case-insensitive environment name. */
export function mergeEnvironment(...sources: (NodeJS.ProcessEnv | undefined)[]): Record<string, string> {
  const merged: NodeJS.ProcessEnv = Object.fromEntries(
    sources.flatMap((env) => {
      const keys = Object.keys(env ?? {})
      // Match Node's first sorted key within each source; later explicit sources still override it.
      if (isWin) keys.sort().reverse()
      return keys.map((key) => [isWin ? key.toUpperCase() : key, env![key]])
    })
  )
  return Object.fromEntries(Object.entries(merged).filter((entry): entry is [string, string] => entry[1] !== undefined))
}
