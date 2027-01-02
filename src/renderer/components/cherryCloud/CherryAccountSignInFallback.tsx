import { BrowserSignInFallback } from '@renderer/components/BrowserSignInFallback'
import {
  copyCherryLoginLink,
  registerCherryLoginPanel,
  reopenCherryLoginBrowser
} from '@renderer/services/cherryCloudSignInLink'
import type { CherryCloudStatus } from '@shared/ipc/schemas/cherryCloud'

/** The browser fallback of a Cherry account login panel, present while that sign-in waits for the browser. */
export function CherryAccountSignInFallback({
  status,
  className
}: {
  status: CherryCloudStatus | null
  className?: string
}) {
  if (status?.phase !== 'authorizing') return null
  return (
    <div ref={registerCherryLoginPanel} className={className}>
      <BrowserSignInFallback
        openFailed={status.browserOpenFailed === true}
        onCopyLink={copyCherryLoginLink}
        onReopenBrowser={reopenCherryLoginBrowser}
      />
    </div>
  )
}
