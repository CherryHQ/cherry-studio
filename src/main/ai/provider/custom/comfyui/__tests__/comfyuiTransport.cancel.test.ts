import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import { createComfyuiTransport } from '../comfyuiTransport'
import {
  createCapsFetch,
  createStaleQueueFetch,
  postWrites,
  respond,
  stallingResponse,
  systemStats
} from './comfyuiTransport.harness'

vi.mock('@main/i18n', () => ({ t: (key: string) => key }))

// Targeted interrupt/empty 200 oracle: https://github.com/comfyanonymous/ComfyUI/blob/v0.3.57/server.py (retrieved 2026-10-08).
const cancel = (transport: ReturnType<typeof createComfyuiTransport>, taskId = 'pid-1') => {
  if (transport.task.cancel.kind !== 'supported') throw new Error('ComfyUI must expose remote cancellation')
  return transport.task.cancel.cancelRemote(taskId, {
    signal: undefined,
    headers: undefined,
    modelDescriptor: undefined,
    paramValues: {}
  })
}
const createFetch = (version: string) =>
  vi.fn<typeof fetch>(async (input) =>
    String(input).endsWith('/system_stats') ? systemStats(version) : new Response(null, { status: 200 })
  )

describe('ComfyUI cancellation safety', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it("dequeues and interrupts only this task and accepts the server's empty acknowledgements", async () => {
    const doFetch = createFetch('0.3.57')
    await cancel(createComfyuiTransport({ fetch: doFetch }))
    expect(postWrites(doFetch)).toEqual([
      { url: 'http://localhost:8188/queue', body: { delete: ['pid-1'] } },
      { url: 'http://localhost:8188/interrupt', body: { prompt_id: 'pid-1' } }
    ])
  })

  it('dequeues a pending prompt and also interrupts to cover the TOCTOU race', async () => {
    const doFetch = createCapsFetch('0.3.57', [[1, 'other', {}, {}, []]], [[2, 'pid-1', {}, {}, []]])
    const transport = createComfyuiTransport({ baseURL: 'http://localhost:8188', fetch: doFetch })

    await cancel(transport, 'pid-1')

    // Queue-delete is sent (idempotent — safe even if the prompt already
    // moved to running).  Interrupt is also sent because between the queue
    // snapshot and the action the prompt could have started running; the
    // prompt_id-scoped interrupt only touches our prompt.
    expect(postWrites(doFetch)).toEqual([
      { url: 'http://localhost:8188/queue', body: { delete: ['pid-1'] } },
      { url: 'http://localhost:8188/interrupt', body: { prompt_id: 'pid-1' } }
    ])
  })

  it('dequeues by id even when the snapshot does not list the prompt', async () => {
    const doFetch = createCapsFetch('0.3.57', [[1, 'other', {}, {}, []]], [])
    const transport = createComfyuiTransport({ baseURL: 'http://localhost:8188', fetch: doFetch })

    await cancel(transport, 'pid-1')

    // The snapshot is a hint, not an authorisation: a prompt that is missing
    // from it has usually already finished, and the dequeue is a no-op then.
    // The interrupt still goes out, because this server scopes it to the id.
    expect(postWrites(doFetch)).toEqual([
      { url: 'http://localhost:8188/queue', body: { delete: ['pid-1'] } },
      { url: 'http://localhost:8188/interrupt', body: { prompt_id: 'pid-1' } }
    ])
  })

  it('attempts only scoped cancellation when the server rejects a request', async () => {
    const doFetch = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(async () => {
      throw new Error('server down')
    })
    const transport = createComfyuiTransport({ baseURL: 'http://localhost:8188', fetch: doFetch })

    await expect(cancel(transport, 'pid-1')).rejects.toThrow('server down')
    // The failed GET cannot silence the cancellation: the id-scoped dequeue is
    // still sent (and the capability probe fails closed, so no interrupt).
    expect(postWrites(doFetch)).toEqual([{ url: 'http://localhost:8188/queue', body: { delete: ['pid-1'] } }])
  })
})

describe('cancel is not gated on the queue snapshot', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  const stallingUntilAborted = (init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      ;(init?.signal as AbortSignal | undefined)?.addEventListener('abort', () => {
        const e = new Error('The operation was aborted')
        e.name = 'AbortError'
        reject(e)
      })
    })

  it('sends scoped cancellation without reading a queue snapshot', async () => {
    const order: string[] = []
    const doFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/system_stats')) {
        order.push('GET /system_stats')
        return respond({ system: { comfyui_version: '0.3.57' } })
      }
      if (init?.method === 'POST') {
        order.push(`POST ${url.replace('http://localhost:8188', '')}`)
        return respond({})
      }
      order.push('GET /queue')
      return respond({ queue_running: [[1, 'pid-1', {}, {}, []]], queue_pending: [] })
    })
    const transport = createComfyuiTransport({ baseURL: 'http://localhost:8188', fetch: doFetch })

    await cancel(transport, 'pid-1')

    // The snapshot is log-only: the writes must not wait behind it.
    expect(order).toEqual(['POST /queue', 'GET /system_stats', 'POST /interrupt'])
  })

  it('resolves without waiting for the queue snapshot it only logs', async () => {
    const doFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes('/system_stats')) {
        return respond({ system: { comfyui_version: '0.3.57' } })
      }
      if (init?.method === 'POST') return respond({})
      // The log-only snapshot never answers.
      return new Promise<Response>(() => {})
    })
    const transport = createComfyuiTransport({ baseURL: 'http://localhost:8188', fetch: doFetch })

    let settled = false
    const promise = cancel(transport, 'pid-1').then(() => {
      settled = true
    })
    await vi.advanceTimersByTimeAsync(1000)

    expect(settled).toBe(true)
    await promise
  })

  it('bounds the cancellation writes so a stalled POST cannot hold cancel open', async () => {
    const doFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes('/system_stats')) {
        return respond({ system: { comfyui_version: '0.3.57' } })
      }
      if (init?.method === 'POST') return stallingUntilAborted(init)
      return respond({ queue_running: [], queue_pending: [] })
    })
    const transport = createComfyuiTransport({ baseURL: 'http://localhost:8188', fetch: doFetch })

    const result = cancel(transport, 'pid-1').catch((error) => error)
    await vi.advanceTimersByTimeAsync(5000)
    expect(await result).toMatchObject({ code: 'REMOTE_ERROR' })
  })
})

describe('cancel (capability-based)', () => {
  // ------------------------------------------------------------------
  // Test 1 — targeted interrupt supported
  // running → POST /interrupt { prompt_id }
  // ------------------------------------------------------------------
  it('sends /interrupt when the server supports targeted interrupt', async () => {
    const doFetch = createCapsFetch('0.3.57', [[1, 'pid-1', {}, {}, []]], [])
    const transport = createComfyuiTransport({ baseURL: 'http://localhost:8188', fetch: doFetch })

    await cancel(transport, 'pid-1')

    expect(postWrites(doFetch)).toEqual([
      { url: 'http://localhost:8188/queue', body: { delete: ['pid-1'] } },
      { url: 'http://localhost:8188/interrupt', body: { prompt_id: 'pid-1' } }
    ])
  })

  // ------------------------------------------------------------------
  // Test 2 — old / global interrupt unsupported
  // running → no /interrupt (fails closed)
  // ------------------------------------------------------------------
  it('skips /interrupt when the server only supports global interrupt', async () => {
    const doFetch = createCapsFetch('0.3.40', [[1, 'pid-1', {}, {}, []]], [])
    const transport = createComfyuiTransport({ baseURL: 'http://localhost:8188', fetch: doFetch })

    await expect(cancel(transport, 'pid-1')).rejects.toThrow('cannot interrupt')

    // The id-scoped dequeue is still sent — it is the only cancellation these
    // servers offer that cannot touch an unrelated prompt.
    expect(postWrites(doFetch)).toEqual([{ url: 'http://localhost:8188/queue', body: { delete: ['pid-1'] } }])
  })

  // ------------------------------------------------------------------
  // Test 3 — pending prompt (independent of capability)
  // ------------------------------------------------------------------
  it('dequeues a pending prompt regardless of targeted interrupt capability', async () => {
    const doFetch = createCapsFetch('0.3.40', [[1, 'other', {}, {}, []]], [[2, 'pid-1', {}, {}, []]])
    const transport = createComfyuiTransport({ baseURL: 'http://localhost:8188', fetch: doFetch })

    await expect(cancel(transport, 'pid-1')).rejects.toThrow('cannot interrupt')

    expect(postWrites(doFetch)).toEqual([{ url: 'http://localhost:8188/queue', body: { delete: ['pid-1'] } }])
  })

  // ------------------------------------------------------------------
  // Test 4 — race safety with targeted interrupt supported
  // Queue snapshot shows A running; A finishes, B starts.
  // The server's own re-check at /interrupt refuses (A not running).
  // Client still sends /interrupt { A } — server handles it safely.
  // This proves the client delegates the race to the server.
  // ------------------------------------------------------------------
  it('delegates the running re-check to the server when targeted interrupt is supported', async () => {
    // Queue snapshot says A is running; in reality B already started.
    // On ≥0.3.57 the server re-checks and skips the interrupt.
    const doFetch = createCapsFetch('0.3.57', [[1, 'A', {}, {}, []]], [])
    const transport = createComfyuiTransport({ baseURL: 'http://localhost:8188', fetch: doFetch })

    await cancel(transport, 'A')

    // Client still sends the interrupt request, but the server (v0.3.57)
    // will re-check the running set and skip it because A is no longer
    // executing.  The client cannot know this race in advance.
    expect(postWrites(doFetch)).toEqual([
      { url: 'http://localhost:8188/queue', body: { delete: ['A'] } },
      { url: 'http://localhost:8188/interrupt', body: { prompt_id: 'A' } }
    ])
  })

  // ------------------------------------------------------------------
  // Test 6 — race safety with old server
  // Real request sequence in `cancel()`:
  //   1. GET /queue → A running  (cancelAction)
  //   2. GET /system_stats → old version (capability probe)
  //   3. targetedInterrupt is false → no /interrupt
  // The race "completes" when /system_stats is called (A has finished,
  // B has started).  The mock state changes at that point, proving the
  // race occurred; the transport still sends zero /interrupt requests.
  // ------------------------------------------------------------------
  it('avoids sending /interrupt on old servers even when a queue-to-capability race completes', async () => {
    const { doFetch, getCurrentState } = createStaleQueueFetch(
      // Initial queue snapshot: A running.
      [[1, 'A', {}, {}, []]],
      // After /system_stats fires: A finished, B running.
      [[2, 'B', {}, {}, []]]
    )
    const transport = createComfyuiTransport({ baseURL: 'http://localhost:8188', fetch: doFetch })

    await expect(cancel(transport, 'A')).rejects.toThrow('cannot interrupt')

    // Zero /interrupt POSTs → B cannot be killed by a global interrupt. Only
    // the id-scoped dequeue for A goes out.
    expect(postWrites(doFetch)).toEqual([{ url: 'http://localhost:8188/queue', body: { delete: ['A'] } }])
    // Verify the race actually occurred: state changed from A to B.
    expect(getCurrentState()).toEqual([[2, 'B', {}, {}, []]])
  })

  it.each(['0.3.56', '0.3.57-rc1', '0.3.57+build', 'dev', ''])(
    'never globally interrupts on unproven version %s',
    async (version) => {
      const doFetch = createFetch(version)
      await expect(cancel(createComfyuiTransport({ fetch: doFetch }))).rejects.toThrow('cannot interrupt')
      expect(postWrites(doFetch)).toEqual([{ url: 'http://localhost:8188/queue', body: { delete: ['pid-1'] } }])
    }
  )

  it.each(['missing', 'invalid-json', '404'])(
    'fails closed for %s capabilities while still dequeuing',
    async (failure) => {
      const doFetch = vi.fn<typeof fetch>(async (input) => {
        if (!String(input).endsWith('/system_stats')) return new Response(null, { status: 200 })
        if (failure === 'missing') return respond({})
        return new Response('not json', { status: failure === '404' ? 404 : 200 })
      })
      await expect(cancel(createComfyuiTransport({ fetch: doFetch }))).rejects.toThrow('cannot interrupt')
      expect(postWrites(doFetch)).toEqual([{ url: 'http://localhost:8188/queue', body: { delete: ['pid-1'] } }])
    }
  )

  it('does not cache a failed capability probe as permanently unsupported', async () => {
    let probes = 0
    const doFetch = vi.fn<typeof fetch>(async (input) => {
      if (String(input).endsWith('/system_stats')) {
        return ++probes === 1 ? new Response('unavailable', { status: 503 }) : systemStats('0.3.57')
      }
      return new Response(null, { status: 200 })
    })
    const transport = createComfyuiTransport({ fetch: doFetch })
    await expect(cancel(transport)).rejects.toThrow('cannot interrupt')
    await cancel(transport)
    expect(postWrites(doFetch)).toEqual([
      { url: 'http://localhost:8188/queue', body: { delete: ['pid-1'] } },
      { url: 'http://localhost:8188/queue', body: { delete: ['pid-1'] } },
      { url: 'http://localhost:8188/interrupt', body: { prompt_id: 'pid-1' } }
    ])
  })

  it.each(['/queue', '/interrupt'])(
    'surfaces failed %s cancellation without skipping the other action',
    async (failedPath) => {
      const doFetch = vi.fn<typeof fetch>(async (input) => {
        if (String(input).endsWith('/system_stats')) return systemStats('0.3.57')
        return String(input).endsWith(failedPath)
          ? new Response('denied', { status: 403 })
          : new Response(null, { status: 200 })
      })
      await expect(cancel(createComfyuiTransport({ fetch: doFetch }))).rejects.toMatchObject({ statusCode: 403 })
      expect(postWrites(doFetch).map(({ url }) => url)).toEqual([
        'http://localhost:8188/queue',
        'http://localhost:8188/interrupt'
      ])
    }
  )

  it('bounds stalled cancellation bodies so the shared runtime can complete local cancellation', async () => {
    vi.useFakeTimers()
    onTestFinished(() => {
      vi.useRealTimers()
    })
    const doFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).endsWith('/system_stats') ? systemStats('0.3.57') : stallingResponse(init)
    )
    const result = cancel(createComfyuiTransport({ fetch: doFetch })).catch((error) => error)
    await vi.advanceTimersByTimeAsync(5000)
    expect(await result).toMatchObject({ code: 'REMOTE_ERROR' })
  })
})
