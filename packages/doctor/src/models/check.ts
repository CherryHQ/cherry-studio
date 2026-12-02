import type { Candidate } from '../types'
import { endpointBase } from './catalog'

export interface Attempt {
  label: string
  ok: boolean
  reason?: string
}

export interface CheckOptions {
  fetchImpl?: typeof fetch
  timeoutMs?: number
  attempts?: number
}

export interface CheckResult {
  candidate: Candidate | null
  attempts: Attempt[]
}

export function chatEndpoint(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, '')
  if (trimmed.endsWith('/chat/completions')) return trimmed
  return `${trimmed}/chat/completions`
}

export async function validateCandidate(candidate: Candidate, options: CheckOptions = {}): Promise<Attempt> {
  const fetchImpl = options.fetchImpl ?? fetch
  const timeoutMs = options.timeoutMs ?? 15_000
  const label = `${candidate.providerId}::${candidate.modelId}`
  const base = endpointBase(candidate)

  try {
    await fetchImpl(`${base}/models`, {
      headers: { Authorization: `Bearer ${candidate.apiKey}` },
      signal: AbortSignal.timeout(timeoutMs)
    }).catch(() => null)

    const response = await fetchImpl(chatEndpoint(base), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${candidate.apiKey}`
      },
      body: JSON.stringify({
        model: candidate.modelId,
        messages: [{ role: 'user', content: 'Reply with exactly OK_CHECK and nothing else.' }],
        temperature: 0,
        max_tokens: 8,
        stream: false
      }),
      signal: AbortSignal.timeout(timeoutMs)
    })

    if (!response.ok) {
      const body = await response.text().catch(() => '')
      return { label, ok: false, reason: `HTTP ${response.status}${body ? `: ${body.slice(0, 200)}` : ''}` }
    }

    const payload = (await response.json()) as {
      choices?: Array<{ message?: { content?: unknown } }>
    }
    const content = payload.choices?.[0]?.message?.content
    if (typeof content !== 'string') {
      return { label, ok: false, reason: 'response did not contain message content' }
    }
    return content.trim() === 'OK_CHECK'
      ? { label, ok: true }
      : { label, ok: false, reason: `unexpected reply: ${content.slice(0, 80)}` }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return { label, ok: false, reason }
  }
}

export async function validateChain(candidates: Candidate[], options: CheckOptions = {}): Promise<CheckResult> {
  const limit = options.attempts ?? 3
  const attempts: Attempt[] = []
  for (const candidate of candidates.slice(0, limit)) {
    const attempt = await validateCandidate(candidate, options)
    attempts.push(attempt)
    if (attempt.ok) return { candidate, attempts }
  }
  return { candidate: null, attempts }
}
