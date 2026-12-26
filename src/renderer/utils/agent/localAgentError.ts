export function classifyLocalAgentError(error: unknown): {
  kind: 'region' | 'authentication' | 'timeout' | 'unknown'
  message: string
} {
  const message = (error instanceof Error ? error.message : String(error)).replace(/^(?:(?:IpcError|Error):\s*)+/, '')
  if (/not (?:currently )?available in your (?:location|region)|unsupported (?:location|region)/i.test(message)) {
    return { kind: 'region', message }
  }
  // The leading boundary keeps path segments such as a managed `auth-required`
  // directory in structured install failures from reading as a sign-in prompt.
  if (
    /(?:^|[\s:;,(])(?:auth(?:entication)?[\s_]+required|authentication.{0,12}required|no authentication method selected|not authenticated|not logged in|login.{0,12}required)/i.test(
      message
    )
  ) {
    return { kind: 'authentication', message }
  }
  if (/timed out/i.test(message)) return { kind: 'timeout', message }
  return { kind: 'unknown', message }
}
