import { createFileRoute } from '@tanstack/react-router'

import { BrowserPage } from '@renderer/pages/browser/BrowserPage'
import { normalizeBrowserEntryUrl } from '@shared/utils/browserUrl'

export const Route = createFileRoute('/app/browser')({
  validateSearch: (search): { url?: string } => {
    // TanStack merges validated search into raw params, so absence must override the raw URL.
    const trimmed = typeof search.url === 'string' ? search.url.trim() : ''
    if (!trimmed) return { url: undefined }
    if (trimmed === 'about:blank') return { url: 'about:blank' }
    if (/^chrome-extension:\/\//i.test(trimmed)) {
      try {
        const parsed = new URL(trimmed)
        if (parsed.protocol === 'chrome-extension:' && parsed.hostname) {
          return { url: parsed.toString() }
        }
      } catch {
        return { url: undefined }
      }
    }
    return {
      url: normalizeBrowserEntryUrl(trimmed)
    }
  },
  component: BrowserRoute
})

function BrowserRoute() {
  const { url } = Route.useSearch()
  return <BrowserPage initialUrl={url} />
}
