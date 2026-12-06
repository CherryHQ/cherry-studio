import { createFileRoute } from '@tanstack/react-router'

import { BrowserPage } from '@renderer/pages/browser/BrowserPage'
import type { BrowserPopoutSecurityProfile } from '@shared/types/subWindow'
import { normalizeBrowserEntryUrl } from '@shared/utils/browserUrl'
import { WebviewSecurityProfile } from '@shared/utils/webviewSecurity'

export const Route = createFileRoute('/app/browser')({
  validateSearch: (search): { url?: string; profile?: BrowserPopoutSecurityProfile } => {
    // TanStack merges validated search into raw params, so absence must override the raw URL.
    const { url, profile } = search
    return {
      url:
        typeof url === 'string' && url.trim()
          ? url === 'about:blank'
            ? url
            : normalizeBrowserEntryUrl(url)
          : undefined,
      profile:
        profile === WebviewSecurityProfile.AgentBrowser ||
        profile === WebviewSecurityProfile.AgentDevPreview ||
        profile === WebviewSecurityProfile.AgentHtmlArtifact
          ? profile
          : undefined
    }
  },
  component: BrowserRoute
})

function BrowserRoute() {
  const { url, profile } = Route.useSearch()
  return <BrowserPage initialUrl={url} initialProfile={profile} />
}
