import { APICallError } from 'ai'

export function isContextOverflowMessage(message: string): boolean {
  const msg = message.toLowerCase()
  return (
    /context[_ ]length[_ ]exceeded/.test(msg) ||
    msg.includes('model_context_window_exceeded') ||
    msg.includes('too many tokens') ||
    (msg.includes('maximum context length') &&
      /exceed|too (?:long|large)|requested|maximum context length is [\d,]+ tokens/.test(msg)) ||
    (msg.includes('context window') && /exceed|too (?:long|large)|requested/.test(msg)) ||
    /prompt (?:is )?too long/.test(msg) ||
    msg.includes('input exceeds the context limit') ||
    msg.includes('exceeds the available context size') ||
    (msg.includes('input is too long') && /model|context|token/.test(msg)) ||
    /input.{0,80}(?:longer than|exceeds).{0,80}context length/.test(msg) ||
    /input token count.*exceeds the maximum/.test(msg) ||
    /input length.{0,40}exceeds the maximum length/.test(msg) ||
    /(?:exceed|too (?:long|large)).*(?:maximum context length|context window)/.test(msg)
  )
}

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
    const payload = error as Record<string, unknown>
    const status = payload.status ?? payload.statusCode
    if (status != null && status !== 400) return false
    const nested = payload.error as Record<string, unknown> | undefined
    text = [payload.code, nested?.code, payload.message, nested?.message]
      .filter((field): field is string => typeof field === 'string')
      .join('\n')
  }
  if (/rate[_ -]?limit|too many requests|quota|billing|invalid[_ ]api[_ ]key|authentication/i.test(text)) return false
  return isContextOverflowMessage(text)
}
