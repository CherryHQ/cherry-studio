import { useNavigate } from '@tanstack/react-router'
import { Camera } from 'lucide-react'
import { useCallback, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Tooltip } from '@cherrystudio/ui'
import { loggerService } from '@logger'
import type { WebviewAnnotationSavedPayload } from '@renderer/components/WebviewAnnotationControls'
import { WebviewBrowser } from '@renderer/components/WebviewBrowser'
import { usePreference } from '@renderer/data/hooks/usePreference'
import { useCurrentTab, useIsActiveTab, useTabSelfVisuals } from '@renderer/hooks/tab'
import { useWindowFrame } from '@renderer/hooks/useWindowFrame'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import type { InputFor } from '@shared/ipc/types'
import type { BrowserPopoutSecurityProfile } from '@shared/types/subWindow'
import { getWebviewPartition, WebviewSecurityProfile } from '@shared/utils/webviewSecurity'

const logger = loggerService.withContext('BrowserPage')

function isLoopbackUrl(url: string): boolean {
  const { hostname } = new URL(url)
  return (
    hostname === 'localhost' || hostname === '0.0.0.0' || hostname === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(hostname)
  )
}

export function BrowserPage({
  initialUrl,
  initialProfile
}: {
  initialUrl?: string
  initialProfile?: BrowserPopoutSecurityProfile
}) {
  const { t } = useTranslation()
  const navigate = useNavigate({ from: '/app/browser' })
  const tab = useCurrentTab()
  const isActive = useIsActiveTab()
  const id = useId()
  const { browserPopout } = useWindowFrame()
  // The window frame supplies the first profile. Later address changes commit the URL and profile together.
  const [entry] = useState({ url: initialUrl, profile: initialProfile })
  const navProfile =
    browserPopout && (entry.url !== initialUrl || entry.profile !== initialProfile) ? initialProfile : undefined
  const securityProfile =
    navProfile ??
    browserPopout?.securityProfile ??
    initialProfile ??
    (initialUrl?.startsWith('file:') ? WebviewSecurityProfile.AgentHtmlArtifact : WebviewSecurityProfile.AgentBrowser)
  const [screenshotEnabled] = usePreference('feature.screenshot.enabled')
  const deliveredAnnotationsRef = useRef(new Set<string>())
  const screenshotPending = useRef(false)
  const [capturing, setCapturing] = useState(false)
  const [title, setTitle] = useState(initialUrl ?? '')
  const [favicon, setFavicon] = useState<string>()
  useTabSelfVisuals({ title: title || t('settings.browser.title'), icon: favicon, routePrefix: '/app/browser' })

  const handleUrlChange = useCallback(
    (url: string) => {
      if (url !== initialUrl) {
        void navigate({ search: { url, profile: browserPopout ? navProfile : initialProfile }, replace: true })
      }
    },
    [browserPopout, initialProfile, initialUrl, navProfile, navigate]
  )
  const handleNavigate = (url: string) => {
    let profile = securityProfile
    if (url.startsWith('file:')) {
      profile = WebviewSecurityProfile.AgentHtmlArtifact
    } else if (
      securityProfile === WebviewSecurityProfile.AgentHtmlArtifact ||
      (securityProfile === WebviewSecurityProfile.AgentDevPreview && !isLoopbackUrl(url))
    ) {
      profile = WebviewSecurityProfile.AgentBrowser
    }
    const routeProfile =
      (browserPopout && profile !== browserPopout.securityProfile) || (!browserPopout && initialProfile)
        ? profile
        : undefined
    void navigate({ search: { url, profile: routeProfile }, replace: true })
  }
  const share = async (input: InputFor<'browser.popout.share'>) => {
    try {
      const result = await ipcApi.request('browser.popout.share', input)
      if (result.status === 'delivered' && input.kind === 'annotation') {
        deliveredAnnotationsRef.current.add(input.annotation.id)
      }
      if (result.status === 'unavailable') {
        const messages = {
          target_unavailable: t('webview.popout.target_unavailable'),
          guest_unavailable: t('webview.popout.guest_unavailable'),
          screenshot_disabled: t('webview.popout.screenshot_disabled')
        }
        toast.warning(messages[result.reason])
      }
    } catch (error) {
      logger.error('Failed to share browser content', error as Error)
      toast.warning(t('webview.popout.share_failed'))
    }
  }
  const handleAnnotationSaved = ({ annotation, page, updated }: WebviewAnnotationSavedPayload) =>
    void share({
      kind: 'annotation',
      annotation,
      page: { url: page.url.slice(0, 4096), title: page.title.slice(0, 512) },
      updated: updated && deliveredAnnotationsRef.current.has(annotation.id)
    })
  const handleScreenshot = async () => {
    if (screenshotPending.current) return
    screenshotPending.current = true
    setCapturing(true)
    try {
      await share({ kind: 'screenshot' })
    } finally {
      screenshotPending.current = false
      setCapturing(false)
    }
  }
  const screenshotLabel = t('webview.popout.screenshot')

  return (
    <WebviewBrowser
      initialUrl={initialUrl}
      securityProfile={securityProfile}
      startPageContext={`standalone:${getWebviewPartition(WebviewSecurityProfile.AgentBrowser)}`}
      target={{ id: `browser:${tab?.id ?? id}`, label: t('settings.browser.title') }}
      isHostActive={isActive}
      onNavigate={handleNavigate}
      onAnnotationSaved={browserPopout ? handleAnnotationSaved : undefined}
      toolbarActions={
        browserPopout &&
        screenshotEnabled && (
          <Tooltip content={screenshotLabel}>
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={screenshotLabel}
              disabled={capturing}
              onClick={handleScreenshot}>
              <Camera aria-hidden className="size-4" />
            </Button>
          </Tooltip>
        )
      }
      onUrlChange={handleUrlChange}
      onTitleChange={setTitle}
      onFaviconChange={setFavicon}
    />
  )
}
