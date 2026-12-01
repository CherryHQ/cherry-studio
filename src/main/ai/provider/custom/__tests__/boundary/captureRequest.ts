export interface CapturedRequest {
  url: string
  method: string
  headers: Headers
  /** JSON bodies are parsed; FormData is normalized to a plain inspectable record. */
  body: unknown
}

function normalizeBody(raw: BodyInit | null | undefined): unknown {
  if (raw == null) return undefined
  if (typeof raw === 'string') return JSON.parse(raw)
  if (raw instanceof FormData) {
    const out: Record<string, unknown> = {}
    for (const [k, v] of raw.entries()) {
      const value = v instanceof Blob ? `<Blob ${v.type} ${v.size}b>` : v
      // repeated keys (e.g. multi-image `image`) collapse into an array
      if (k in out) out[k] = [...(Array.isArray(out[k]) ? (out[k] as unknown[]) : [out[k]]), value]
      else out[k] = value
    }
    return out
  }
  return raw
}

function makeCapturingFetch(responseBody: unknown) {
  let captured: { url: string; init?: RequestInit } | undefined
  const fetch = (url: RequestInfo | URL, init?: RequestInit) => {
    captured = { url: String(url), init }
    return Promise.resolve(Response.json(responseBody))
  }

  return {
    fetch,
    wasCaptured: () => captured !== undefined,
    result(): CapturedRequest {
      if (!captured) throw new Error('no fetch request was made')
      return {
        url: captured.url,
        method: captured.init?.method ?? 'GET',
        headers: new Headers(captured.init?.headers),
        body: normalizeBody(captured.init?.body)
      }
    }
  }
}

/** Image contract tests must complete response parsing, not merely reach fetch. */
export async function captureImageWithFetch(
  responseBody: unknown,
  run: (fetch: typeof globalThis.fetch) => PromiseLike<unknown>
): Promise<CapturedRequest> {
  const cap = makeCapturingFetch(responseBody)
  await run(cap.fetch)
  return cap.result()
}

/**
 * Inbound boundary for units with an injectable `fetch` (image models): the
 * caller wires the provided fetch — which returns `responseBody` — and runs.
 */
export function runWithResponse<T>(
  responseBody: unknown,
  run: (fetch: typeof globalThis.fetch) => PromiseLike<T>
): Promise<T> {
  const fetch = (() =>
    Promise.resolve(new Response(JSON.stringify(responseBody), { status: 200 }))) as typeof globalThis.fetch
  return Promise.resolve(run(fetch))
}

/**
 * Capture the outbound request when the unit accepts an *injectable* `fetch`
 * (e.g. image models that bind `config.fetch` at construction, before any
 * global mock would apply). The caller wires the provided fetch in and runs.
 */
export async function captureWithFetch(
  run: (fetch: typeof globalThis.fetch) => PromiseLike<unknown>
): Promise<CapturedRequest> {
  // Legacy chat request-only tests do not claim response-contract coverage.
  const cap = makeCapturingFetch({})
  try {
    await run(cap.fetch)
  } catch (err) {
    if (!cap.wasCaptured()) throw err
  }
  return cap.result()
}
