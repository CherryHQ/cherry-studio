import { APICallError } from 'ai'

import { isContextOverflowMessage } from '../../contextOverflow'

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- The summarizer passes caught provider rejections; require an SDK API error with status 400 before recognizing context-overflow diagnostics.
export function isContextOverflowError(error: unknown): boolean {
  let text = typeof error === 'string' ? error : ''
  if (APICallError.isInstance(error)) {
    if (error.statusCode !== undefined && error.statusCode !== 400) return false
    let data = ''

    try {
      data = JSON.stringify(error.data) ?? ''
    } catch {
      // Provider error data may not be serializable.
    }
    text = `${error.message}\n${error.responseBody ?? ''}\n${data}`
  } else if (error && typeof error === 'object' && !(error instanceof Error) && !Array.isArray(error)) {
    const status =
      ('status' in error ? error.status : undefined) ?? ('statusCode' in error ? error.statusCode : undefined)
    if (status != null && status !== 400) return false
    const nested =
      'error' in error && error.error && typeof error.error === 'object' && !Array.isArray(error.error)
        ? error.error
        : undefined
    text = [
      'code' in error ? error.code : undefined,
      nested && 'code' in nested ? nested.code : undefined,
      'message' in error ? error.message : undefined,
      nested && 'message' in nested ? nested.message : undefined
    ]
      .filter((field): field is string => typeof field === 'string')
      .join('\n')
  }
  if (/rate[_ -]?limit|too many requests|quota|billing|invalid[_ ]api[_ ]key|authentication/i.test(text)) return false

  return isContextOverflowMessage(text)
}
