import { lazy, Suspense } from 'react'

import {
  htmlArtifactPreviewRequiresInteractive,
  HtmlArtifactPreviewSurface
} from '@renderer/components/CodeBlockView/HtmlArtifactPreviewSurface'

import { useHtmlArtifactPopupContext } from './HtmlArtifactPopupContext'

const HtmlArtifactsPopup = lazy(() => import('@renderer/components/CodeBlockView/HtmlArtifactsPopup'))

export function HtmlArtifactPopupOutlet() {
  const popupContext = useHtmlArtifactPopupContext()
  const popupSession = popupContext.popupSession
  if (!popupSession) return null

  // Maximizing source grants no permission to run scripts. Use the popup's consent flow.
  const fromPreview = popupSession.initialViewMode === 'preview'
  const requiresInteractivePreview = htmlArtifactPreviewRequiresInteractive(popupSession.html)
  const approvesInlineInteractive = fromPreview && requiresInteractivePreview && popupSession.kind === 'document'

  return (
    <Suspense fallback={null}>
      <HtmlArtifactsPopup
        key={popupSession.artifactId}
        open
        title={popupSession.title}
        html={popupSession.html}
        onSave={popupSession.onSave}
        editable={popupSession.editable}
        initialViewMode={popupSession.initialViewMode}
        canCapturePreview={!fromPreview || !requiresInteractivePreview}
        renderPreview={
          fromPreview
            ? (iframeRef) => (
                <HtmlArtifactPreviewSurface
                  html={popupSession.html}
                  title={popupSession.title}
                  authorized
                  zoom={popupSession.zoom}
                  iframeRef={iframeRef}
                  forwardBoundaryWheel={false}
                />
              )
            : undefined
        }
        onClose={() => {
          if (approvesInlineInteractive) {
            popupContext.approveInteractiveHtml(popupSession.artifactId, popupSession.html)
          }
          popupContext.closePopup()
        }}
      />
    </Suspense>
  )
}
