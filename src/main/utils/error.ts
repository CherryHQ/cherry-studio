export function isAbortError(error: unknown): boolean {
  return !!(error && typeof error === 'object' && 'name' in error && error.name === 'AbortError')
}

export function getErrorMessage(error: unknown, fallback: string): string {
  try {
    return String(error instanceof Error ? error.message : error)
  } catch {
    return fallback
  }
}

export function getErrorCode(error: unknown): string | undefined {
  try {
    if (error === null || (typeof error !== 'object' && typeof error !== 'function')) return undefined

    // oxlint-disable-next-line quality/no-reflect-get -- Read virtual Proxy codes without requiring a has trap; the surrounding catch contains unreadable properties.
    const code = Reflect.get(error, 'code')

    return typeof code === 'string' ? code : undefined
  } catch {
    return undefined
  }
}

export function toError(error: unknown, fallback: string): Error {
  try {
    if (Error.isError(error)) return error

    const message =
      error !== null && (typeof error === 'object' || typeof error === 'function')
        ? Reflect.get(error, 'message') // oxlint-disable-line quality/no-reflect-get -- Preserve readable message fields on non-Error failures, including virtual Proxy fields.
        : undefined

    return new Error(typeof message === 'string' ? message : getErrorMessage(error, fallback), { cause: error })
  } catch {
    return new Error(fallback, { cause: error })
  }
}
