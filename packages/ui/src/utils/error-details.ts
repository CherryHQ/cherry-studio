export function getErrorDetails(err: any, seen = new WeakSet()): any {
  if (err === null || typeof err !== 'object') {
    return err
  }

  // Error fallbacks must stay serializable even when a cause points back to its parent.
  if (seen.has(err)) return '[Circular]'

  seen.add(err)
  const result: any = {}

  const allProps = new Set([...Object.getOwnPropertyNames(err), ...Object.keys(err)])

  for (const prop of allProps) {
    try {
      const value = err[prop]
      if (typeof value === 'function') continue
      result[prop] = getErrorDetails(value, seen)
    } catch {
      result[prop] = '<Unable to access property>'
    }
  }

  seen.delete(err)
  return result
}

/**
 * Formats a thrown value for display in an error fallback.
 * Returns the error's message when it has one, otherwise an indented JSON dump of its
 * properties without `headers`, `stack` and `request_id`; returns `''` for empty values.
 */
export function formatErrorDetails(error: unknown): string {
  const detailedError = getErrorDetails(error)
  delete detailedError?.headers
  delete detailedError?.stack
  delete detailedError?.request_id

  if (!detailedError) {
    return ''
  }

  const formattedJson = JSON.stringify(
    detailedError,
    (_key, value) => (typeof value === 'bigint' ? value.toString() : value),
    2
  )
    .split('\n')
    .map((line) => `  ${line}`)
    .join('\n')
  return detailedError.message ? detailedError.message : `Error Details:\n${formattedJson}`
}
