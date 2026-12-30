import { cleanup, render } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, vi } from 'vitest'

import labels from '../src/locales/en-us.json'
import { GitHubApp } from '../src/ui/GitHubApp'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

export function openPage(
  route: string,
  data: object,
  request: (url: string, intent: unknown) => unknown,
  previewLimit = 8192
) {
  let cacheVersion = 0
  const subscriptions = new Set<{ onmessage?: (event: MessageEvent) => void }>()
  function invalidate() {
    const event = new MessageEvent('message', { data: String(++cacheVersion) })
    for (const subscription of subscriptions) subscription.onmessage?.(event)
  }
  vi.stubGlobal(
    'EventSource',
    class {
      onmessage?: (event: MessageEvent) => void
      constructor() {
        subscriptions.add(this)
      }
      close() {
        subscriptions.delete(this)
      }
    }
  )
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  )
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      if (!init.body)
        return Response.json({
          route,
          locale: 'en-us',
          dark: false,
          modelId: 'current',
          cacheVersion,
          data: { labels, ...data },
          previewLimit
        })
      const { modelId, intent } = JSON.parse(String(init.body))
      if (modelId !== 'current') throw new Error('Unexpected page model')
      if (url === '/refresh' && (intent === null || typeof intent === 'string')) {
        invalidate()
        return new Response(null, { status: 204 })
      }
      return Response.json(await request(url, intent))
    })
  )
  return { ...render(createElement(GitHubApp)), invalidate }
}
