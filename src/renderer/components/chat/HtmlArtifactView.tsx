import { Code2, Compass, DownloadIcon, Eye, Maximize2, ShieldAlert, ZoomIn, ZoomOut } from 'lucide-react'
import {
  memo,
  type ReactNode,
  type RefObject,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Tooltip } from '@cherrystudio/ui'
import { cn } from '@cherrystudio/ui/lib/utils'
import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import {
  useHtmlArtifactPopupContext,
  useOptionalHtmlArtifactPopupContext
} from '@renderer/components/chat/HtmlArtifactPopupContext'
import { HtmlArtifactPopupHost } from '@renderer/components/chat/HtmlArtifactPopupHost'
import {
  canConsumeVerticalWheel,
  findVerticalWheelConsumer,
  useScrollRuntimeBoundary
} from '@renderer/components/chat/messages/list/ScrollOwnershipContext'
import type { HtmlArtifactKind } from '@renderer/components/chat/messages/markdown/plugins/remarkHtmlArtifact'
import { HtmlArtifactCopyButton } from '@renderer/components/CodeBlockView/HtmlArtifactCopyButton'
import {
  getMaxPreviewHeight,
  htmlArtifactPreviewRequiresInteractive,
  InteractiveHtmlPreview,
  routeWheelScroll,
  SCROLL_ACTIVATION_DELAY_MS
} from '@renderer/components/CodeBlockView/HtmlArtifactPreviewSurface'
import HtmlPreviewFrame, { HTML_PREVIEW_RESTRICTED_CSP } from '@renderer/components/CodeBlockView/HtmlPreviewFrame'
import CodeViewer from '@renderer/components/CodeViewer'
import { FileIcon } from '@renderer/components/icons/FileIcon'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { formatErrorMessageWithPrefix } from '@renderer/utils/error'
import { getFileNameFromHtmlTitle } from '@renderer/utils/formats'
import { stripMetaRefresh } from '@renderer/utils/htmlArtifact'
import { captureScrollableIframeAsDataUrl, ImageCaptureEvent } from '@renderer/utils/image'

const logger = loggerService.withContext('HtmlArtifactView')

const DEFAULT_ZOOM = 100
const MIN_ZOOM = 50
const MAX_ZOOM = 200
const ZOOM_STEP = 10
const INITIAL_PREVIEW_HEIGHT = 240
// The sweep can miss roughly one short line box; memory may bridge at most that gap.
// A larger gap or a sweep that moved since overflow means real content changed.
const MAX_MEMORY_GAP_PX = 8
const MAX_STREAMING_PREVIEW_HEIGHT = 350
/** Preview rebuild cadence floor/ceiling. Each rebuild re-parses the whole document in the
 *  iframe (O(html size)), so the interval scales with size to bound per-second work. */
const STREAMING_PREVIEW_REFRESH_MS = 250
const STREAMING_PREVIEW_MAX_REFRESH_MS = 4000
const STREAMING_PREVIEW_CHARS_PER_MS = 2000

interface HtmlArtifactViewProps {
  /** Stable Markdown-node identity used only to preserve an open popup across renderer remounts. */
  artifactId?: string
  html: string
  title: string
  onSave?: (html: string) => void
  editable?: boolean
  /**
   * Drives the INLINE safety gate: only a whole `document` can be promoted to the inline
   * interactive webview, and only after consent; a `fragment` embedded in prose always
   * stays in the script-less inline frame. The maximize popup tiers by content alone
   * (see HtmlArtifactPopupOutlet) — an active fragment opens the webview there. Defaults
   * to `document` — a missing classification must fail closed.
   */
  kind?: HtmlArtifactKind
  /** Purely presentational: caps the height and hides the toolbar / code view while generating. */
  isStreaming?: boolean
}

function isWheelConsumedByEmbeddedDocument(event: WheelEvent): boolean {
  const targetNode = event.target as Node | null
  const element =
    targetNode?.nodeType === Node.ELEMENT_NODE ? (targetNode as Element) : (targetNode?.parentElement ?? null)
  const frameDocument = element?.ownerDocument
  if (!frameDocument) return false

  if (findVerticalWheelConsumer(element, event.deltaY, frameDocument.documentElement)) return true

  const root = frameDocument.scrollingElement ?? frameDocument.documentElement
  return canConsumeVerticalWheel(root, event.deltaY, true)
}

interface PreviewContentMemory {
  extent: number
  sweep: number | null
}

function getIframeContentHeight(
  iframe: HTMLIFrameElement,
  memory: PreviewContentMemory | null
): { height: number | null; memory: PreviewContentMemory | null } {
  try {
    const frameDocument = iframe.contentDocument
    const body = frameDocument?.body
    const documentElement = frameDocument?.documentElement
    const frameWindow = iframe.contentWindow
    if (!frameDocument || !body || !documentElement || !frameWindow) return { height: null, memory: null }

    const bodyScrollHeight = body.scrollHeight
    const documentScrollHeight = Math.max(
      bodyScrollHeight,
      documentElement.scrollHeight,
      frameDocument.scrollingElement?.scrollHeight ?? 0
    )

    const bodyStyle = frameWindow.getComputedStyle(body)
    const bodyEndSpacing =
      (Number.parseFloat(bodyStyle.paddingBottom) || 0) + (Number.parseFloat(bodyStyle.borderBottomWidth) || 0)
    const bodyMarginBottom = Number.parseFloat(bodyStyle.marginBottom) || 0
    // Scrollable: scrollHeight is authoritative (scrollbar-bounded); the sweep
    // exists only for collapsed bottom margins in non-scrolling documents.
    if (documentScrollHeight > iframe.clientHeight + 1) {
      return { height: documentScrollHeight, memory: { extent: documentScrollHeight, sweep: null } }
    }

    const scrollTop = frameWindow.scrollY || documentElement.scrollTop || body.scrollTop
    // Body overflow includes generated CSS boxes missed by the DOM sweep.
    const hasBodyOverflow =
      body !== frameDocument.scrollingElement &&
      bodyScrollHeight > body.clientHeight &&
      bodyScrollHeight <= iframe.clientHeight
    let renderedContentBottom = hasBodyOverflow
      ? body.getBoundingClientRect().top + scrollTop + body.clientTop + bodyScrollHeight
      : 0

    for (const element of body.querySelectorAll('*')) {
      const bounds = element.getBoundingClientRect()
      if (bounds.width === 0 && bounds.height === 0) continue

      const elementMarginBottom = Number.parseFloat(frameWindow.getComputedStyle(element).marginBottom) || 0
      renderedContentBottom = Math.max(
        renderedContentBottom,
        bounds.bottom + scrollTop + Math.max(elementMarginBottom, bodyMarginBottom) + bodyEndSpacing
      )
    }

    // Bare text after the last element escapes querySelectorAll('*'), so measure the whole body
    // range too (jsdom omits Range#getBoundingClientRect, hence the guard).
    const contentRange = frameDocument.createRange()
    contentRange.selectNodeContents(body)
    if (typeof contentRange.getBoundingClientRect === 'function') {
      const contentRangeRect = contentRange.getBoundingClientRect()
      if (contentRangeRect.height > 0 || contentRangeRect.bottom > 0) {
        renderedContentBottom = Math.max(
          renderedContentBottom,
          contentRangeRect.bottom + scrollTop + bodyMarginBottom + bodyEndSpacing
        )
      }
    }

    const sweep = Math.ceil(renderedContentBottom)
    if (memory === null) {
      return { height: sweep > 0 ? sweep : documentScrollHeight || null, memory: null }
    }
    const gap = memory.extent - sweep
    const pendingOk = memory.sweep === null && gap >= 0 && gap <= MAX_MEMORY_GAP_PX
    const recordedOk =
      memory.sweep !== null && gap >= 0 && gap <= MAX_MEMORY_GAP_PX && Math.abs(sweep - memory.sweep) <= 1
    if (pendingOk || recordedOk) {
      return { height: memory.extent, memory: { extent: memory.extent, sweep } }
    }
    return { height: sweep > 0 ? sweep : documentScrollHeight || null, memory: null }
  } catch {
    return { height: null, memory: null }
  }
}

function useDelayedScrollActivation<T extends HTMLElement>(viewportRef: RefObject<T | null>) {
  const isScrollActiveRef = useRef(true)

  useEffect(() => {
    const viewport = viewportRef.current
    if (!viewport) return

    let activationTimer: ReturnType<typeof setTimeout> | undefined
    const lockScroll = () => {
      if (activationTimer !== undefined) {
        clearTimeout(activationTimer)
        activationTimer = undefined
      }
      isScrollActiveRef.current = false
    }
    const scheduleScrollActivation = () => {
      lockScroll()
      activationTimer = setTimeout(() => {
        activationTimer = undefined
        isScrollActiveRef.current = true
      }, SCROLL_ACTIVATION_DELAY_MS)
    }

    viewport.addEventListener('mouseenter', scheduleScrollActivation)
    viewport.addEventListener('mouseleave', lockScroll)
    if (viewport.matches(':hover')) scheduleScrollActivation()

    return () => {
      viewport.removeEventListener('mouseenter', scheduleScrollActivation)
      viewport.removeEventListener('mouseleave', lockScroll)
      if (activationTimer !== undefined) clearTimeout(activationTimer)
    }
  }, [viewportRef])

  return isScrollActiveRef
}

/**
 * Paces the HTML handed to the preview frame while generating.
 *
 * Any change to it swaps the iframe's `srcDoc`, and the browser answers that by discarding the
 * preview document and re-parsing it from scratch — which also reloads {@link AdaptiveHtmlPreview}'s
 * sizing observers and forces a synchronous layout over every body child. Per streamed token that
 * is a visible flicker and steady main-thread churn, so let the content settle between rebuilds.
 * Completed HTML is passed through untouched: it must render exactly and immediately.
 */
function useStreamingPacedHtml(html: string, isStreaming: boolean): string {
  const [pacedHtml, setPacedHtml] = useState(html)
  const latestHtmlRef = useRef(html)
  latestHtmlRef.current = html

  useEffect(() => {
    if (!isStreaming) return

    // Show whatever has arrived by the time generation starts, then rebuild on a
    // cadence that stretches as the document grows.
    setPacedHtml(latestHtmlRef.current)
    let timer: number
    const schedule = () => {
      const interval = Math.min(
        STREAMING_PREVIEW_MAX_REFRESH_MS,
        Math.max(STREAMING_PREVIEW_REFRESH_MS, latestHtmlRef.current.length / STREAMING_PREVIEW_CHARS_PER_MS)
      )
      timer = window.setTimeout(() => {
        setPacedHtml((current) => (current === latestHtmlRef.current ? current : latestHtmlRef.current))
        schedule()
      }, interval)
    }
    schedule()

    return () => window.clearTimeout(timer)
  }, [isStreaming])

  return isStreaming ? pacedHtml : html
}

const AdaptiveHtmlPreview = memo(function AdaptiveHtmlPreview({
  html,
  title,
  zoom,
  onHeightChange,
  captureActive = true
}: {
  html: string
  title: string
  zoom: number
  onHeightChange: (height: number) => void
  /** False while the preview surface is hidden behind the source view, so export never rasterizes it. */
  captureActive?: boolean
}) {
  const viewportRef = useRef<HTMLDivElement>(null)
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const lastReportedHeightRef = useRef<number | null>(null)
  const contentMemoryRef = useRef<PreviewContentMemory | null>(null)
  const isScrollActiveRef = useDelayedScrollActivation(viewportRef)
  const scrollRuntime = useScrollRuntimeBoundary()
  const zoomScale = zoom / 100
  // Same tier contract as StaticHtmlPreview: the static inline preview is a preview,
  // never navigation, so meta-refresh is stripped before the frame sees the bytes.
  const staticHtml = useMemo(() => stripMetaRefresh(html), [html])

  useEffect(() => {
    contentMemoryRef.current = null
    const viewport = viewportRef.current
    const iframe = iframeRef.current
    if (!viewport || !iframe) return

    let isDisposed = false
    let documentResizeObserver: ResizeObserver | undefined
    let documentMutationObserver: MutationObserver | undefined
    let observedDocument: Document | undefined

    const syncHeight = () => {
      const { height, memory } = getIframeContentHeight(iframe, contentMemoryRef.current)
      contentMemoryRef.current = memory
      if (height === null) return

      const nextHeight = Math.min(
        getMaxPreviewHeight(viewport, scrollRuntime.getScrollContainer()),
        Math.max(1, Math.ceil(height * zoomScale))
      )
      if (nextHeight === lastReportedHeightRef.current) return
      lastReportedHeightRef.current = nextHeight
      onHeightChange(nextHeight)
    }

    const forwardWheelIntent = (event: Event) => {
      const wheelEvent = event as WheelEvent
      if (!isScrollActiveRef.current) {
        wheelEvent.preventDefault()
        routeWheelScroll(viewport, scrollRuntime, wheelEvent.deltaY)
        return
      }

      if (isWheelConsumedByEmbeddedDocument(wheelEvent)) return
      scrollRuntime.notifyWheelIntent(wheelEvent.deltaY)
    }

    const observeDocument = () => {
      documentResizeObserver?.disconnect()
      documentMutationObserver?.disconnect()
      observedDocument?.removeEventListener('load', syncHeight, true)
      observedDocument?.removeEventListener('wheel', forwardWheelIntent, true)

      const frameDocument = iframe.contentDocument
      const body = frameDocument?.body
      if (!frameDocument || !body) return
      observedDocument = frameDocument

      // Capture phase: the frame's own content must not be able to swallow the signal.
      frameDocument.addEventListener('wheel', forwardWheelIntent, { capture: true, passive: false })

      syncHeight()

      if (typeof ResizeObserver !== 'undefined') {
        documentResizeObserver = new ResizeObserver(syncHeight)
        // In-flow child changes propagate to body size (per-child observe is
        // quadratic); out-of-flow self-resizes trade on other triggers.
        documentResizeObserver.observe(body)
        documentResizeObserver.observe(frameDocument.documentElement)
      }

      if (typeof MutationObserver !== 'undefined') {
        // Re-measure only; observers stay attached because body itself is what
        // they watch, and document replacement is covered by the load listener.
        documentMutationObserver = new MutationObserver(() => syncHeight())
        documentMutationObserver.observe(body, { childList: true, subtree: true, characterData: true })
      }

      frameDocument.addEventListener('load', syncHeight, true)
      void frameDocument.fonts?.ready.then(() => {
        if (!isDisposed) syncHeight()
      })
    }

    observeDocument()
    iframe.addEventListener('load', observeDocument)
    window.addEventListener('resize', syncHeight)

    let layoutResizeObserver: ResizeObserver | undefined
    if (typeof ResizeObserver !== 'undefined') {
      layoutResizeObserver = new ResizeObserver(syncHeight)
      layoutResizeObserver.observe(viewport)
      const scroller = scrollRuntime.getScrollContainer()
      if (scroller?.contains(viewport)) layoutResizeObserver.observe(scroller)
    }

    return () => {
      isDisposed = true
      documentResizeObserver?.disconnect()
      documentMutationObserver?.disconnect()
      layoutResizeObserver?.disconnect()
      observedDocument?.removeEventListener('load', syncHeight, true)
      observedDocument?.removeEventListener('wheel', forwardWheelIntent, true)
      iframe.removeEventListener('load', observeDocument)
      window.removeEventListener('resize', syncHeight)
    }
  }, [html, isScrollActiveRef, onHeightChange, scrollRuntime, zoomScale])

  // Image export: the clone pipeline can't see the iframe's styled document, so swap in a snapshot.
  // A hidden preview must not join the capture: export prepares every marked descendant before the
  // outer visibility filter, so its restricted-iframe rejection would abort an unrelated export.
  useEffect(() => {
    const viewport = viewportRef.current
    if (!viewport || !captureActive) return

    const prepare = async () => {
      const iframe = iframeRef.current
      if (!iframe) return () => {}
      const frameDocument = iframe.contentDocument
      const frameWindow = iframe.contentWindow
      const scrollLeft = frameWindow?.scrollX ?? 0
      const scrollTop = frameWindow?.scrollY ?? 0
      const innerScrollPositions: Array<{ element: Element; left: number; top: number }> = []
      if (frameDocument) {
        for (const element of frameDocument.querySelectorAll('*')) {
          if (element === frameDocument.documentElement || element === frameDocument.scrollingElement) continue
          if (element.scrollTop !== 0 || element.scrollLeft !== 0) {
            innerScrollPositions.push({ element, left: element.scrollLeft, top: element.scrollTop })
          }
        }
      }
      const documentWidth = Math.max(
        frameDocument?.body?.scrollWidth ?? 0,
        frameDocument?.documentElement.scrollWidth ?? 0,
        iframe.clientWidth
      )
      let dataUrl: string | undefined
      try {
        dataUrl = await captureScrollableIframeAsDataUrl(iframeRef, {
          restrictToLocalResources: true,
          preserveViewportFixedElements: true
        })
      } catch (error) {
        // Chain the raster failure so the abort names its cause instead of only the policy.
        throw new Error('Restricted HTML preview image capture failed', { cause: error })
      }
      // Both outer export entry points abort on a rejected preparation. Never leave the
      // live iframe for an unrestricted retry: the parent clone is outside its CSP.
      if (!dataUrl) throw new Error('Restricted HTML preview image capture failed')
      const snapshot = document.createElement('img')
      snapshot.src = dataUrl
      snapshot.alt = ''
      // The full-document raster replaces a viewport. Offset in document CSS pixels here;
      // the existing zoom layer scales both the image and the offsets exactly once.
      snapshot.style.display = 'block'
      snapshot.style.maxWidth = 'none'
      snapshot.style.width = documentWidth > 0 ? `${documentWidth}px` : '100%'
      snapshot.style.height = 'auto'
      snapshot.style.transform = `translate(${-scrollLeft}px, ${-scrollTop}px)`
      const previousDisplay = iframe.style.display
      iframe.style.display = 'none'
      iframe.after(snapshot)
      return () => {
        snapshot.remove()
        iframe.style.display = previousDisplay
        // Force layout after display:none teardown before restoring live preview scroll offsets.
        iframe.getBoundingClientRect()
        frameDocument?.documentElement?.getBoundingClientRect()
        if (frameWindow && (frameWindow.scrollX !== scrollLeft || frameWindow.scrollY !== scrollTop)) {
          try {
            frameWindow.scrollTo({ left: scrollLeft, top: scrollTop, behavior: 'instant' })
          } catch {
            const root = frameDocument?.scrollingElement ?? frameDocument?.documentElement
            if (root) {
              root.scrollLeft = scrollLeft
              root.scrollTop = scrollTop
            }
          }
        }
        for (const { element, left, top } of innerScrollPositions) {
          if (element.scrollLeft === left && element.scrollTop === top) continue
          if (typeof element.scrollTo === 'function') {
            try {
              element.scrollTo({ left, top, behavior: 'instant' })
              continue
            } catch {
              // Fallback for environments (e.g. jsdom) that lack scrollTo or reject ScrollToOptions.
            }
          }
          element.scrollLeft = left
          element.scrollTop = top
        }
      }
    }
    const onPrepare = (event: Event) => {
      if (event instanceof ImageCaptureEvent) event.preparations.push(prepare())
    }
    viewport.addEventListener(ImageCaptureEvent.type, onPrepare)
    return () => viewport.removeEventListener(ImageCaptureEvent.type, onPrepare)
  }, [captureActive])

  return (
    <div
      ref={viewportRef}
      data-image-capture-content={captureActive ? '' : undefined}
      data-testid="adaptive-html-preview"
      className="relative h-full w-full overflow-hidden">
      <div
        data-testid="adaptive-html-zoom-layer"
        className="origin-top-left"
        style={{
          width: `${100 / zoomScale}%`,
          height: `${100 / zoomScale}%`,
          transform: `scale(${zoomScale})`
        }}>
        {/* Keep same-origin only for parent-side sizing; generated scripts and forms stay blocked. */}
        <HtmlPreviewFrame
          html={staticHtml}
          title={title}
          iframeRef={iframeRef}
          sandbox="allow-same-origin"
          csp={HTML_PREVIEW_RESTRICTED_CSP}
          stableScrollbarGutter
        />
      </div>
    </div>
  )
})

const HtmlArtifactConsentCard = memo(function HtmlArtifactConsentCard({
  title,
  description,
  actionLabel,
  children,
  onAccept
}: {
  title: string
  description: string
  actionLabel: string
  children: ReactNode
  onAccept: () => void
}) {
  const descriptionId = useId()

  return (
    <div className="relative isolate flex w-full max-w-xl items-center overflow-hidden rounded-lg border-[0.5px] border-border bg-background-subtle font-[var(--font-family-body)] text-foreground has-[>button:hover]:bg-accent">
      <span className="flex min-h-12 min-w-0 flex-1 items-center gap-2.5 px-2.5 py-2">
        <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-background">
          <FileIcon path="artifact.html" className="text-[20px]" />
        </span>
        <span className="truncate text-[13px] leading-5 font-medium text-foreground">{title}</span>
        <span className="shrink-0 rounded-sm bg-background px-1.5 py-0.5 text-[10px] leading-4 font-medium text-muted-foreground">
          HTML
        </span>
      </span>
      <div className="relative z-10 flex shrink-0 items-center gap-0.5">{children}</div>
      <span aria-hidden="true" className="ml-2 h-4 w-px shrink-0 bg-border" />
      <Tooltip content={description} delay={300} asChild>
        <Button
          type="button"
          variant="ghost"
          data-testid="html-artifact-consent-card"
          className="mr-2 h-auto shrink-0 gap-1.5 px-2 text-muted-foreground after:absolute after:inset-0 hover:bg-transparent"
          aria-label={actionLabel}
          aria-describedby={descriptionId}
          onClick={onAccept}>
          <ShieldAlert className="lucide-custom size-3.5 text-warning" />
          {actionLabel}
          <span id={descriptionId} className="sr-only">
            {description}
          </span>
        </Button>
      </Tooltip>
    </div>
  )
})

const HtmlArtifactViewContent = memo(function HtmlArtifactViewContent({
  artifactId,
  html,
  title,
  onSave,
  editable = false,
  kind = 'document',
  isStreaming = false
}: HtmlArtifactViewProps & { artifactId: string }) {
  const { t } = useTranslation()
  const popupContext = useHtmlArtifactPopupContext()
  const { syncPopup } = popupContext
  const [defaultView] = usePreference('chat.code.html_artifact.default_view')
  const [localViewMode, setViewMode] = useState<typeof defaultView | null>(null)
  const viewMode = localViewMode ?? defaultView
  const [hasRequestedPreview, setHasRequestedPreview] = useState(false)
  const [zoom, setZoom] = useState(DEFAULT_ZOOM)
  const [previewHeight, setPreviewHeight] = useState(INITIAL_PREVIEW_HEIGHT)
  const hasContent = html.trim().length > 0
  const previewHtml = useStreamingPacedHtml(html, isStreaming)
  const requiresUserConsent = useMemo(
    () => kind === 'document' && htmlArtifactPreviewRequiresInteractive(html),
    [html, kind]
  )
  const approvedInteractiveHtml = popupContext.approvedInteractiveHtmlById[artifactId]
  const isInteractivePreviewApproved = requiresUserConsent && approvedInteractiveHtml === html
  const isPreviewBlocked = requiresUserConsent && !isInteractivePreviewApproved
  const isPopupOpen = !isStreaming && popupContext.popupSession?.artifactId === artifactId
  const showCode = (isStreaming ? defaultView : viewMode) === 'code'
  const shouldMountPreview = !isPreviewBlocked && (!showCode || (hasRequestedPreview && !isStreaming))
  const completedSurfaceHeight = showCode ? Math.max(INITIAL_PREVIEW_HEIGHT, previewHeight) : previewHeight
  const surfaceHeight = isStreaming
    ? Math.min(MAX_STREAMING_PREVIEW_HEIGHT, completedSurfaceHeight)
    : completedSurfaceHeight
  const toggleLabel = t(showCode ? 'html_artifacts.preview' : 'html_artifacts.code')
  const handleToggle = () => {
    if (!showCode) setHasRequestedPreview(true)
    setViewMode(showCode ? 'preview' : 'code')
  }
  const handleZoomOut = () => {
    setZoom((current) => Math.max(MIN_ZOOM, current - ZOOM_STEP))
  }
  const handleZoomIn = () => {
    setZoom((current) => Math.min(MAX_ZOOM, current + ZOOM_STEP))
  }
  const handleResetZoom = () => {
    setZoom(DEFAULT_ZOOM)
  }
  const handleApproveInteractivePreview = () => {
    popupContext.approveInteractiveHtml(artifactId, html)
    setViewMode('preview')
  }
  const handleOpenPopup = () => {
    popupContext.openPopup({
      artifactId,
      html,
      title,
      onSave,
      editable,
      kind,
      initialViewMode: viewMode,
      zoom
    })
  }
  const handleOpenExternal = async () => {
    try {
      const tempPath = await window.api.file.createTempFile('artifacts-preview.html')
      await window.api.file.write(tempPath, html)
      await ipcApi.request('system.shell.open_path', tempPath)
    } catch (error) {
      logger.error('Failed to open HTML artifact externally', error as Error)
      toast.error(formatErrorMessageWithPrefix(error, t('chat.artifacts.preview.openExternal.error.content')))
    }
  }
  const handleDownload = async () => {
    try {
      const fileName = `${getFileNameFromHtmlTitle(title) || 'html-artifact'}.html`
      const savedPath = await window.api.file.save(fileName, html)
      if (!savedPath) return

      toast.success(t('message.download.success'))
    } catch (error) {
      logger.error('Failed to download HTML artifact', error as Error)
      toast.error(formatErrorMessageWithPrefix(error, t('message.download.failed')))
    }
  }

  useLayoutEffect(() => {
    syncPopup({
      artifactId,
      html,
      title,
      onSave,
      editable,
      kind
    })
  }, [artifactId, editable, html, kind, onSave, syncPopup, title])

  const copyButton = <HtmlArtifactCopyButton source={html} className="size-6 text-muted-foreground" />

  if (!showCode && isPreviewBlocked && !isPopupOpen) {
    return (
      <div data-testid="html-artifact-view" data-html-artifact="" className="flex w-full items-center gap-1">
        <HtmlArtifactConsentCard
          title={title}
          description={t('html_artifacts.interactive_preview.description')}
          actionLabel={t('html_artifacts.interactive_preview.action')}
          onAccept={handleApproveInteractivePreview}>
          {copyButton}
          <Tooltip content={toggleLabel} delay={500}>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="size-6 text-muted-foreground"
              aria-label={toggleLabel}
              onClick={() => setViewMode('code')}>
              <Code2 className="size-4" strokeWidth={1.75} />
            </Button>
          </Tooltip>
        </HtmlArtifactConsentCard>
      </div>
    )
  }

  return (
    <div data-testid="html-artifact-view" className="w-full">
      {!isPopupOpen ? (
        <div
          data-testid="html-artifact-surface"
          className="group relative w-full overflow-hidden rounded-lg"
          style={{ height: surfaceHeight }}>
          <div className="relative h-full min-h-0 overflow-hidden bg-background">
            {shouldMountPreview && (
              <div
                data-html-artifact={requiresUserConsent ? '' : undefined}
                className={cn('h-full min-h-0', showCode && 'hidden')}
                aria-hidden={showCode || undefined}>
                {requiresUserConsent ? (
                  // Not paced: the webview may only ever load the exact bytes the user consented to.
                  <InteractiveHtmlPreview html={html} title={title} zoom={zoom} onHeightChange={setPreviewHeight} />
                ) : (
                  <AdaptiveHtmlPreview
                    html={previewHtml}
                    title={title}
                    zoom={zoom}
                    onHeightChange={setPreviewHeight}
                    captureActive={!showCode}
                  />
                )}
              </div>
            )}
            {showCode && (
              <div className="h-full min-h-0">
                <CodeViewer value={html} language="html" height="100%" expanded={false} className="h-full" />
              </div>
            )}

            <div
              data-testid="html-artifact-controls"
              className={cn(
                'pointer-events-none absolute top-1.5 right-1.5 z-10 flex items-center gap-0.5 rounded-md border border-border-subtle bg-popover p-0.5 opacity-0 shadow-sm transition-opacity duration-150 group-hover:pointer-events-auto group-hover:opacity-100 group-has-[:focus-visible]:pointer-events-auto group-has-[:focus-visible]:opacity-100 motion-reduce:transition-none',
                isStreaming ? 'hidden' : undefined
              )}>
              {!showCode && (
                <>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    className="size-6 text-muted-foreground"
                    aria-label={t('preview.zoom_out')}
                    disabled={zoom <= MIN_ZOOM}
                    onClick={handleZoomOut}>
                    <ZoomOut className="size-3" />
                  </Button>
                  <Tooltip content={t('preview.reset')} delay={500}>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-6 min-h-6 min-w-9 px-1 text-xs text-muted-foreground tabular-nums"
                      aria-label={t('preview.reset')}
                      onClick={handleResetZoom}>
                      {zoom}%
                    </Button>
                  </Tooltip>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    className="size-6 text-muted-foreground"
                    aria-label={t('preview.zoom_in')}
                    disabled={zoom >= MAX_ZOOM}
                    onClick={handleZoomIn}>
                    <ZoomIn className="size-3" />
                  </Button>
                  <span className="h-3.5 w-px bg-border-subtle" />
                </>
              )}
              <Tooltip content={t('chat.artifacts.button.openExternal')} delay={500}>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className="size-6 text-muted-foreground"
                  aria-label={t('chat.artifacts.button.openExternal')}
                  disabled={!hasContent}
                  onClick={handleOpenExternal}>
                  <Compass className="size-3" />
                </Button>
              </Tooltip>
              <Tooltip content={t('code_block.download.label')} delay={500}>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className="size-6 text-muted-foreground"
                  aria-label={t('code_block.download.label')}
                  disabled={!hasContent}
                  onClick={handleDownload}>
                  <DownloadIcon className="size-3" />
                </Button>
              </Tooltip>
              {copyButton}
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="size-6 text-muted-foreground"
                aria-label={t('common.maximize')}
                onClick={handleOpenPopup}>
                <Maximize2 className="size-3" />
              </Button>
              <span className="h-3.5 w-px bg-border-subtle" />
              <Tooltip content={toggleLabel} delay={500}>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className="size-6 text-muted-foreground"
                  aria-label={toggleLabel}
                  aria-pressed={showCode}
                  onClick={handleToggle}>
                  {showCode ? <Eye className="size-3" /> : <Code2 className="size-3" />}
                </Button>
              </Tooltip>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  )
})

export const HtmlArtifactView = memo(function HtmlArtifactView(props: HtmlArtifactViewProps) {
  const popupContext = useOptionalHtmlArtifactPopupContext()
  const generatedArtifactId = useId()
  const artifactId = props.artifactId ?? generatedArtifactId

  return popupContext ? (
    <HtmlArtifactViewContent {...props} artifactId={artifactId} />
  ) : (
    <HtmlArtifactPopupHost>
      <HtmlArtifactViewContent {...props} artifactId={artifactId} />
    </HtmlArtifactPopupHost>
  )
})
