import { loggerService } from '@logger'

const logger = loggerService.withContext('PrebootEnv')

/**
 * Strip embedded NUL bytes from the inherited `process.env` once during preboot.
 *
 * Node's `child_process` rejects spawn environments containing NUL bytes (for example,
 * from corrupted Windows registry `REG_EXPAND_SZ` values). Scrubbing `process.env`
 * in place protects every downstream spawn or utility process that implicitly inherits
 * or spreads `process.env`.
 *
 * Timing contract:
 *   - Runs first in `main/main.ts` before path resolution, bootstrap, or any child spawn.
 *   - Does not depend on any lifecycle-managed service.
 */
export function sanitizeProcessEnv(target: NodeJS.ProcessEnv = process.env): string[] {
  const affectedKeys: string[] = []
  for (const key of Object.keys(target)) {
    if (key.includes('\0')) {
      delete target[key]
      affectedKeys.push(key.replaceAll('\0', '') || '<empty>')
      continue
    }
    const value = target[key]
    if (typeof value === 'string' && value.includes('\0')) {
      target[key] = value.replaceAll('\0', '')
      affectedKeys.push(key)
    }
  }
  if (affectedKeys.length > 0) {
    logger.warn('Inherited process environment contained NUL bytes; stripped them at preboot', { affectedKeys })
  }
  return affectedKeys
}
