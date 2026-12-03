import { useNavigate } from '@tanstack/react-router'

import { openSettingsTab } from '@renderer/services/mainWindowNavigation'
import { parseAppRouteUrl } from '@renderer/utils/appRouteUrl'

import { LaunchpadContent } from './LaunchpadContent'

export default function LaunchpadPage() {
  const navigate = useNavigate()
  return (
    <LaunchpadContent
      onOpen={(url) => {
        const parsedUrl = parseAppRouteUrl(url)
        if (!parsedUrl) return
        if (parsedUrl.pathname === '/settings/local-agents') {
          openSettingsTab('/settings/local-agents')
          return
        }
        void navigate({
          to: parsedUrl.pathname,
          ...(parsedUrl.search ? { search: Object.fromEntries(parsedUrl.searchParams.entries()) } : {})
        })
      }}
    />
  )
}
