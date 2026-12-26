import {
  Download,
  FileCode2,
  ImageDown,
  ImagePlus,
  ImageUp,
  Palette,
  RefreshCcw,
  RotateCcwSquare,
  RotateCwSquare,
  ZoomIn,
  ZoomOut
} from 'lucide-react'
import {
  type FC,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent,
  type ReactNode,
  type SyntheticEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState
} from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Popover, PopoverContent, PopoverTrigger, Tooltip } from '@cherrystudio/ui'
import { loggerService } from '@logger'
import CopyButton from '@renderer/components/CopyButton'
import ImageViewer from '@renderer/components/ImageViewer'
import { OverflowTitle } from '@renderer/components/OverflowTitle'
import { useModels } from '@renderer/hooks/useModel'
import { toast } from '@renderer/services/toast'
import type { FileMetadata } from '@renderer/types/file'

import { deriveChipLabel } from '../form/sizeLabel'
import { usePaintingFileDisplayUrl } from '../hooks/usePaintingFileDisplayUrl'
import { usePaintingSizeInfo } from '../hooks/usePaintingSizeInfo'
import type { PaintingData } from '../model/types/paintingData'
import { paintingClasses } from '../paintingPrimitives'
import {
  DEFAULT_IMAGE_SCALE,
  IMAGE_SCALE_STEP,
  MAX_IMAGE_SCALE,
  MIN_IMAGE_SCALE,
  nextImageScaleFromWheel
} from '../utils/artboardImageScale'
import { computeImageNaturalSize } from '../utils/computeImageNaturalSize'
import { isSvgPaintingFile, paintingFileFormatLabel, readPaintingSvgSource } from '../utils/paintingSvgFile'
import PaintingImageSkeleton from './PaintingImageSkeleton'

const logger = loggerService.withContext('paintings/Artboard')

/**
 * Estimated page-counter footer height (pt-2 8px + pill py-1/text-xs ~24px)
 * used before the footer mounts to measure itself. Keeps the reveal skeleton
 * and the final viewer reserving the same space so a height-limited image does
 * not shrink on handoff (#25249).
 */
export const ARTBOARD_FOOTER_FALLBACK_PX = 32

const DEFAULT_IMAGE_OFFSET = { x: 0, y: 0 }
const PROMPT_POPOVER_CLOSE_DELAY = 150
/** Pointer travel above this cancels click-to-open preview so drag-pan stays primary. */
const IMAGE_CLICK_DRAG_THRESHOLD_PX = 4

type ImageOffset = typeof DEFAULT_IMAGE_OFFSET
type PromptPopoverOpenReason = 'keyboard' | 'pointer'

type ImageDragState = {
  pointerId: number
  x: number
  y: number
  originX: number
  originY: number
}

type RevealState =
  // Loading finished before any file exists (e.g. still generating on another
  // painting) — waiting for a file to arrive before starting the reveal.
  | { status: 'awaiting' }
  // A file exists; its natural size is still being decoded.
  | { status: 'pending'; fileId: string; imageUrl: string }
  // The natural size has resolved — enough to relock the box and drive the reveal.
  | { status: 'ready'; fileId: string; imageUrl: string; naturalWidth: number; naturalHeight: number }

export interface ArtboardProps {
  painting: PaintingData
  isLoading: boolean
  imageCover?: ReactNode
  outputModel?: { providerId: string; model?: string }
  /**
   * One-click iterate: load the displayed output back as the next request's
   * input (see #16637). When provided, the toolbar shows an iterate action.
   * The handler owns resolving the FileMetadata to a FileEntry and seeding the
   * composer; Artboard only reports which file is displayed.
   */
  onIterateAsInput?: (file: FileMetadata) => void
}

/**
 * Prompt + size strip. Rendered as a flex-col sibling directly above the
 * skeleton/image box (see call sites) so it stretches to match that box's
 * width rather than the full artboard.
 */
const ArtboardPromptBar: FC<{
  prompt: string
  sizeLabel?: string
  outputModel?: ArtboardProps['outputModel']
  outputSize: { width: number; height: number } | null
}> = ({ prompt, sizeLabel, outputModel, outputSize }) => {
  const { t } = useTranslation()
  const { models } = useModels()
  const modelName = outputModel?.model
    ? (models.find((model) => model.providerId === outputModel.providerId && model.apiModelId === outputModel.model)
        ?.name ?? outputModel.model)
    : undefined
  const returnedSize = outputSize ? `${outputSize.width}×${outputSize.height}` : undefined
  const showsRequested = returnedSize !== undefined && sizeLabel !== undefined && sizeLabel !== returnedSize
  const sizeMetadata = returnedSize ? `${showsRequested ? `${sizeLabel} → ` : ''}${returnedSize}` : sizeLabel
  const metadataLabel = returnedSize && modelName ? `${modelName} · ${sizeMetadata}` : sizeMetadata
  const [isPromptPopoverOpen, setPromptPopoverOpen] = useState(false)
  const promptPopoverCloseTimerRef = useRef<number | null>(null)
  const promptPopoverTriggerRef = useRef<HTMLButtonElement | null>(null)
  const promptPopoverContentRef = useRef<HTMLDivElement | null>(null)
  const promptPopoverOpenReasonRef = useRef<PromptPopoverOpenReason>('pointer')

  const cancelPromptPopoverClose = useCallback(() => {
    if (promptPopoverCloseTimerRef.current === null) return
    window.clearTimeout(promptPopoverCloseTimerRef.current)
    promptPopoverCloseTimerRef.current = null
  }, [])

  const openPromptPopover = useCallback(
    (reason: PromptPopoverOpenReason) => {
      cancelPromptPopoverClose()
      promptPopoverOpenReasonRef.current = reason
      setPromptPopoverOpen(true)
    },
    [cancelPromptPopoverClose]
  )

  const openPromptPopoverFromPointer = useCallback(() => {
    cancelPromptPopoverClose()
    if (isPromptPopoverOpen) return
    promptPopoverOpenReasonRef.current = 'pointer'
    setPromptPopoverOpen(true)
  }, [cancelPromptPopoverClose, isPromptPopoverOpen])

  const schedulePromptPopoverClose = useCallback(() => {
    cancelPromptPopoverClose()
    promptPopoverCloseTimerRef.current = window.setTimeout(() => {
      promptPopoverCloseTimerRef.current = null
      const focusedElement = document.activeElement
      if (
        promptPopoverTriggerRef.current?.contains(focusedElement) ||
        promptPopoverContentRef.current?.contains(focusedElement)
      ) {
        return
      }
      setPromptPopoverOpen(false)
    }, PROMPT_POPOVER_CLOSE_DELAY)
  }, [cancelPromptPopoverClose])

  useEffect(() => cancelPromptPopoverClose, [cancelPromptPopoverClose])

  return (
    <div className="mb-2 flex w-full min-w-0 items-center justify-between gap-2 text-xs text-muted-foreground">
      {prompt && (
        <div className="max-w-xs min-w-5 flex-1 overflow-hidden">
          <Popover
            open={isPromptPopoverOpen}
            onOpenChange={(open) => {
              cancelPromptPopoverClose()
              if (open && promptPopoverOpenReasonRef.current !== 'keyboard') {
                promptPopoverOpenReasonRef.current = 'pointer'
              }
              setPromptPopoverOpen(open)
            }}>
            <PopoverTrigger asChild>
              <button
                ref={promptPopoverTriggerRef}
                type="button"
                onPointerEnter={(event) => {
                  if (event.pointerType !== 'touch') openPromptPopoverFromPointer()
                }}
                onPointerLeave={(event) => {
                  if (event.pointerType !== 'touch') schedulePromptPopoverClose()
                }}
                onBlur={schedulePromptPopoverClose}
                onKeyDown={(event) => {
                  if (event.key !== 'Enter' && event.key !== ' ') return
                  event.preventDefault()
                  event.stopPropagation()
                  openPromptPopover('keyboard')
                }}
                className="flex w-full min-w-0 items-center gap-1.5 overflow-hidden rounded-sm text-left text-inherit focus-visible:bg-accent focus-visible:text-foreground">
                <Palette className="size-3.5 shrink-0" aria-hidden />
                {/* CSS `truncate` clips to the available width responsively — the full
                  prompt stays in the DOM (and in the popover) instead of a fixed-length
                  JS slice that shows the same ~10 chars on a wide artboard. */}
                <span className="truncate">{prompt}</span>
              </button>
            </PopoverTrigger>
            <PopoverContent
              ref={promptPopoverContentRef}
              surface="bare"
              side="bottom"
              sideOffset={2}
              onPointerEnter={(event) => {
                if (event.pointerType !== 'touch') openPromptPopoverFromPointer()
              }}
              onPointerLeave={(event) => {
                if (event.pointerType !== 'touch') schedulePromptPopoverClose()
              }}
              onFocusCapture={cancelPromptPopoverClose}
              onBlurCapture={schedulePromptPopoverClose}
              onOpenAutoFocus={(event) => {
                if (promptPopoverOpenReasonRef.current !== 'keyboard') {
                  event.preventDefault()
                }
              }}
              onCloseAutoFocus={(event) => {
                if (promptPopoverOpenReasonRef.current !== 'keyboard') {
                  event.preventDefault()
                }
              }}
              role="dialog"
              aria-label={t('common.prompt')}>
              <div className="max-h-80 w-fit max-w-md overflow-y-auto rounded-md bg-neutral-900 p-2 text-xs leading-relaxed text-neutral-50 shadow-md">
                <CopyButton
                  textToCopy={prompt}
                  aria-label={t('common.copy')}
                  successFeedback="icon"
                  size={14}
                  color="inherit"
                  hoverColor="inherit"
                  className="float-right ml-0.5 size-5 justify-center rounded-md text-neutral-50 hover:bg-neutral-50/10 hover:text-neutral-50 focus-visible:bg-neutral-50/10 focus-visible:text-neutral-50 [&_svg]:stroke-neutral-50! [&_svg]:text-neutral-50!"
                />
                <span className="break-words whitespace-pre-wrap select-text">{prompt}</span>
              </div>
            </PopoverContent>
          </Popover>
        </div>
      )}
      {metadataLabel &&
        (returnedSize && modelName ? (
          <span
            title={metadataLabel}
            className={`flex min-w-0 items-center overflow-hidden${prompt ? '' : ' ml-auto'}`}>
            <span className="min-w-0 truncate">{modelName}</span>
            <span className="shrink-0 whitespace-pre">{` · ${sizeMetadata}`}</span>
          </span>
        ) : (
          <OverflowTitle title={metadataLabel}>
            <span className={`min-w-0 truncate${prompt ? '' : ' ml-auto'}`}>{metadataLabel}</span>
          </OverflowTitle>
        ))}
    </div>
  )
}

const ArtboardToolButton: FC<{
  children: ReactNode
  disabled?: boolean
  label: string
  onClick: () => void
}> = ({ children, disabled, label, onClick }) => {
  return (
    <Tooltip content={label} placement="right" delay={800}>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        disabled={disabled}
        aria-label={label}
        onClick={onClick}
        className={paintingClasses.toolbarButton}>
        {children}
      </Button>
    </Tooltip>
  )
}

const Artboard: FC<ArtboardProps> = ({ painting, isLoading, imageCover, outputModel, onIterateAsInput }) => {
  const { t } = useTranslation()
  const [currentImageIndex, setCurrentImageIndex] = useState(0)
  const [imageScale, setImageScale] = useState(DEFAULT_IMAGE_SCALE)
  const [imageRotation, setImageRotation] = useState(0)
  const [imageOffset, setImageOffset] = useState<ImageOffset>(DEFAULT_IMAGE_OFFSET)
  const [isDraggingImage, setIsDraggingImage] = useState(false)
  const [revealState, setRevealState] = useState<RevealState | null>(null)
  const [viewerContainer, setViewerContainer] = useState<{ width: number; height: number } | null>(null)
  const [displayedNaturalSize, setDisplayedNaturalSize] = useState<{ width: number; height: number } | null>(null)
  const [promptBarHeight, setPromptBarHeight] = useState(0)
  const [indicatorHeight, setIndicatorHeight] = useState(0)
  // The footer only mounts in the idle branch, so its measured height is 0
  // during loading/reveal. Keep the last non-zero measurement so the reveal
  // skeleton can reserve the same space as the final viewer.
  const lastIndicatorHeightRef = useRef(0)
  const imageDragRef = useRef<ImageDragState | null>(null)
  const imageDragMovedRef = useRef(false)
  const awaitingRevealRef = useRef(false)
  const previousLoadingRef = useRef(isLoading)
  const paintingIdRef = useRef(painting.id)
  const viewerResizeObserverRef = useRef<ResizeObserver | null>(null)
  const [viewerElement, setViewerElement] = useState<HTMLDivElement | null>(null)
  const promptBarResizeObserverRef = useRef<ResizeObserver | null>(null)
  const indicatorResizeObserverRef = useRef<ResizeObserver | null>(null)
  const displayedImageIndex = painting.files.length > 0 ? Math.min(currentImageIndex, painting.files.length - 1) : 0
  const currentFile = painting.files[displayedImageIndex]
  const { sizeLabel: draftSizeLabel } = usePaintingSizeInfo(painting)
  const { requestedSize } = painting
  const sizeLabel = !currentFile
    ? draftSizeLabel
    : requestedSize
      ? deriveChipLabel(requestedSize, requestedSize)
      : undefined
  // TODO(#15353): swap for `cherrystudio://file/internal/${id}.${ext}` once the
  // custom-protocol handler is registered and paintings consume `FileEntry` directly.
  const currentImageUrl = usePaintingFileDisplayUrl(currentFile)
  const currentIsSvg = isSvgPaintingFile(currentFile)
  // Layered SVG output arrives with a PNG preview; label each so switching is obvious.
  const hasMixedFormats = new Set(painting.files.map((file) => paintingFileFormatLabel(file))).size > 1
  const formatBadge = currentIsSvg || hasMixedFormats ? paintingFileFormatLabel(currentFile) : undefined

  const downloadSvg = useCallback(async () => {
    if (!currentFile) return
    try {
      const source = await readPaintingSvgSource(currentFile)
      const baseName = (currentFile.origin_name || currentFile.name).replace(/\.svg$/i, '')
      await window.api.file.save(`${baseName}.svg`, source, { filters: [{ name: 'SVG', extensions: ['svg'] }] })
    } catch (error) {
      logger.error('Failed to download SVG painting output', error as Error)
      toast.error(t('message.download.failed'))
    }
  }, [currentFile, t])

  const copySvgSource = useCallback(async () => {
    if (!currentFile) return
    try {
      await navigator.clipboard.writeText(await readPaintingSvgSource(currentFile))
      toast.success(t('message.copied'))
    } catch (error) {
      logger.error('Failed to copy SVG painting source', error as Error)
      toast.error(t('message.copy.failed'))
    }
  }, [currentFile, t])

  const onPrevImage = useCallback(() => {
    setCurrentImageIndex((index) => (index > 0 ? index - 1 : Math.max(0, painting.files.length - 1)))
  }, [painting.files.length])

  const onNextImage = useCallback(() => {
    setCurrentImageIndex((index) => (painting.files.length > 0 ? (index + 1) % painting.files.length : 0))
  }, [painting.files.length])

  const zoomIn = useCallback(() => {
    setImageScale((scale) => Math.min(MAX_IMAGE_SCALE, scale + IMAGE_SCALE_STEP))
  }, [])

  const zoomOut = useCallback(() => {
    setImageScale((scale) => Math.max(MIN_IMAGE_SCALE, scale - IMAGE_SCALE_STEP))
  }, [])

  const rotateImageRight = useCallback(() => {
    setImageRotation((rotation) => rotation + 90)
  }, [])

  const rotateImageLeft = useCallback(() => {
    setImageRotation((rotation) => rotation - 90)
  }, [])

  const resetImageTransform = useCallback(() => {
    imageDragRef.current = null
    setIsDraggingImage(false)
    setImageScale(DEFAULT_IMAGE_SCALE)
    setImageRotation(0)
    setImageOffset(DEFAULT_IMAGE_OFFSET)
  }, [])

  const onImagePointerDown = useCallback((event: PointerEvent<HTMLImageElement>) => {
    if (event.button !== 0) {
      return
    }

    event.preventDefault()
    event.currentTarget.setPointerCapture(event.pointerId)
    imageDragMovedRef.current = false
    imageDragRef.current = {
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      originX: event.clientX,
      originY: event.clientY
    }
    setIsDraggingImage(true)
  }, [])

  const onImagePointerMove = useCallback((event: PointerEvent<HTMLImageElement>) => {
    const dragState = imageDragRef.current
    if (!dragState || dragState.pointerId !== event.pointerId) {
      return
    }

    event.preventDefault()
    const deltaX = event.clientX - dragState.x
    const deltaY = event.clientY - dragState.y
    if (
      !imageDragMovedRef.current &&
      Math.hypot(event.clientX - dragState.originX, event.clientY - dragState.originY) >= IMAGE_CLICK_DRAG_THRESHOLD_PX
    ) {
      imageDragMovedRef.current = true
    }
    dragState.x = event.clientX
    dragState.y = event.clientY
    setImageOffset((offset) => ({ x: offset.x + deltaX, y: offset.y + deltaY }))
  }, [])

  const stopImageDrag = useCallback((event: PointerEvent<HTMLImageElement>) => {
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
    if (imageDragRef.current?.pointerId === event.pointerId) {
      imageDragRef.current = null
      setIsDraggingImage(false)
    }
  }, [])

  const onImageClick = useCallback((event: ReactMouseEvent<HTMLImageElement>) => {
    // ImageViewer opens the shared preview unless defaultPrevented. A completed
    // drag-pan must not also open the dialog.
    if (imageDragMovedRef.current) {
      event.preventDefault()
    }
  }, [])

  // Explicit contain-fit box for the idle (already-generated) image, mirroring
  // PaintingImageSkeleton's lockedSize math. CSS auto-sizing a flex-col wrapper around
  // the image can't be trusted here — ImageViewer nests the `<img>` behind a
  // context-menu wrapper that breaks intrinsic-size propagation, leaving the
  // wrapper (and the prompt bar stretched to it) wider than the rendered photo.
  // Measuring explicitly is what lets the prompt bar match the image's real edges.
  const onDisplayedImageLoad = useCallback((event: SyntheticEvent<HTMLImageElement>) => {
    const { naturalWidth, naturalHeight } = event.currentTarget
    if (naturalWidth > 0 && naturalHeight > 0) {
      setDisplayedNaturalSize({ width: naturalWidth, height: naturalHeight })
    }
  }, [])

  // A plain ref + mount-only effect would only ever attach once, when Artboard
  // itself first mounts — but this wrapper only exists in the DOM once the idle
  // (already-generated) branch renders, which usually happens later (after a
  // generation completes) than Artboard's own mount. A callback ref re-attaches
  // the observer every time the branch swaps this node in, not just the first time.
  const setViewerContainerRef = useCallback((el: HTMLDivElement | null) => {
    viewerResizeObserverRef.current?.disconnect()
    viewerResizeObserverRef.current = null
    setViewerElement(el)
    if (!el) return
    const measure = () => setViewerContainer({ width: el.clientWidth, height: el.clientHeight })
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    viewerResizeObserverRef.current = observer
  }, [])

  useEffect(() => {
    if (!viewerElement) return
    const onWheel = (event: WheelEvent) => {
      event.preventDefault()
      event.stopPropagation()
      setImageScale((scale) => nextImageScaleFromWheel(scale, event.deltaY))
    }
    viewerElement.addEventListener('wheel', onWheel, { passive: false })
    return () => viewerElement.removeEventListener('wheel', onWheel)
  }, [viewerElement])

  // `promptBar` renders in the fixed layout wrapper above the transformed image,
  // so its own rendered height has to come out of the space
  // `displayedImageBoxSize` treats as available — otherwise bar + image
  // together can exceed `viewerContainer` and the image gets clipped instead
  // of contain-fitting alongside the bar.
  const setPromptBarRef = useCallback((el: HTMLDivElement | null) => {
    promptBarResizeObserverRef.current?.disconnect()
    promptBarResizeObserverRef.current = null
    if (!el) {
      setPromptBarHeight(0)
      return
    }
    const measure = () => setPromptBarHeight(el.clientHeight)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    promptBarResizeObserverRef.current = observer
  }, [])

  // The page counter is a static footer below the image (not an absolute
  // overlay) so it never covers the bottom strip of a generation (#20647).
  // Its height is reserved from the contain-fit budget like the prompt bar.
  const setIndicatorRef = useCallback((el: HTMLDivElement | null) => {
    indicatorResizeObserverRef.current?.disconnect()
    indicatorResizeObserverRef.current = null
    if (!el) {
      setIndicatorHeight(0)
      return
    }
    const measure = () => {
      const height = el.clientHeight
      setIndicatorHeight(height)
      if (height > 0) {
        lastIndicatorHeightRef.current = height
      }
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    indicatorResizeObserverRef.current = observer
  }, [])

  // Footer space shared by the reveal skeleton and the final viewer so a
  // height-limited image keeps the same bounds across the handoff.
  const footerReserve =
    painting.files.length > 0 && currentImageUrl
      ? indicatorHeight > 0
        ? indicatorHeight
        : lastIndicatorHeightRef.current > 0
          ? lastIndicatorHeightRef.current
          : ARTBOARD_FOOTER_FALLBACK_PX
      : 0

  useEffect(() => {
    setDisplayedNaturalSize(null)
  }, [currentFile?.id])

  const displayedImageBoxSize = (() => {
    if (!displayedNaturalSize || !viewerContainer || viewerContainer.width <= 0) {
      return null
    }
    const indicatorReserve = footerReserve
    const availableHeight = Math.max(0, viewerContainer.height - promptBarHeight - indicatorReserve)
    if (availableHeight <= 0) {
      return null
    }
    const scale = Math.min(
      1,
      viewerContainer.width / displayedNaturalSize.width,
      availableHeight / displayedNaturalSize.height
    )
    return { width: displayedNaturalSize.width * scale, height: displayedNaturalSize.height * scale }
  })()

  useEffect(() => {
    setCurrentImageIndex(0)
    resetImageTransform()
  }, [painting.id, resetImageTransform])

  useLayoutEffect(() => {
    resetImageTransform()
  }, [currentFile?.id, resetImageTransform])

  useLayoutEffect(() => {
    // A new painting starts with a clean reveal machine. `revealState` and the
    // loading/awaiting refs live across painting switches (Artboard is not
    // remounted per painting), so without this reset the previous painting's
    // in-flight reveal leaks in — stranding a file-less painting in a permanent
    // fake "generating" skeleton, or replaying a reveal over an already-generated
    // one. `wasLoading` is forced to this painting's own `isLoading` on a switch
    // so a not-loading new painting never inherits the previous one's loading.
    const paintingChanged = paintingIdRef.current !== painting.id
    paintingIdRef.current = painting.id
    if (paintingChanged) {
      awaitingRevealRef.current = false
      setRevealState(null)
    }

    const wasLoading = paintingChanged ? isLoading : previousLoadingRef.current
    previousLoadingRef.current = isLoading

    if (isLoading) {
      awaitingRevealRef.current = false
      setRevealState(null)
      return
    }

    const shouldStartReveal = wasLoading || awaitingRevealRef.current

    if (!shouldStartReveal) {
      setRevealState((state) =>
        state && state.status !== 'awaiting' && (state.fileId !== currentFile?.id || state.imageUrl !== currentImageUrl)
          ? null
          : state
      )
      return
    }

    if (!currentFile || !currentImageUrl) {
      // A canceled or failed generation never produces a file — without this,
      // stopping here would leave `revealState` stuck at `{ status: 'awaiting' }`
      // forever, since none of this effect's deps change again to escape it.
      if (painting.generationStatus === 'canceled' || painting.generationStatus === 'failed') {
        awaitingRevealRef.current = false
        setRevealState(null)
        return
      }
      awaitingRevealRef.current = true
      setRevealState((state) => (state?.status === 'awaiting' ? state : { status: 'awaiting' }))
      return
    }

    let active = true
    const target = { fileId: currentFile.id, imageUrl: currentImageUrl }
    awaitingRevealRef.current = false
    setRevealState({ ...target, status: 'pending' })

    void computeImageNaturalSize(currentImageUrl)
      .then((result) => {
        if (!active) {
          return
        }

        if (!result) {
          setRevealState(null)
          return
        }

        setRevealState({
          ...target,
          naturalWidth: result.naturalWidth,
          naturalHeight: result.naturalHeight,
          status: 'ready'
        })
      })
      .catch((error) => {
        logger.warn('Failed to prepare painting image reveal', { error })
        if (active) {
          setRevealState(null)
        }
      })

    return () => {
      active = false
    }
  }, [painting.id, currentFile, currentImageUrl, isLoading, painting.generationStatus])

  const activeReveal = (() => {
    if (isLoading || !revealState) {
      return null
    }
    if (revealState.status === 'awaiting') {
      return revealState
    }
    return currentFile?.id === revealState.fileId && currentImageUrl === revealState.imageUrl ? revealState : null
  })()

  const finishReveal = useCallback(() => {
    setRevealState(null)
  }, [])

  const promptBar =
    painting.prompt || outputModel?.model || displayedNaturalSize ? (
      <ArtboardPromptBar
        prompt={painting.prompt}
        sizeLabel={sizeLabel}
        outputModel={outputModel}
        outputSize={displayedNaturalSize}
      />
    ) : undefined

  return (
    <div className="flex min-h-0 w-full flex-1 flex-col p-2">
      <div className="[container-type:size] relative flex min-h-0 flex-1 flex-col items-center justify-center">
        {isLoading || activeReveal ? (
          <PaintingImageSkeleton
            imageUrl={activeReveal?.status === 'ready' ? activeReveal.imageUrl : undefined}
            naturalWidth={activeReveal?.status === 'ready' ? activeReveal.naturalWidth : undefined}
            naturalHeight={activeReveal?.status === 'ready' ? activeReveal.naturalHeight : undefined}
            onRevealReady={activeReveal?.status === 'ready' ? finishReveal : undefined}
            painting={painting}
            topBar={promptBar}
            footerReserve={footerReserve}
          />
        ) : painting.files.length > 0 && currentImageUrl ? (
          <div
            ref={setViewerContainerRef}
            data-testid="artboard-viewer"
            className="relative flex min-h-0 w-full flex-1 flex-col items-center justify-center overflow-hidden">
            {/* The prompt bar is a flex-col sibling of the transformed image so it stays
                fixed while the image pans, zooms, or rotates. The layout wrapper is
                sized explicitly (displayedImageBoxSize, which already
                reserves the bar's own measured height — see setPromptBarRef — and the
                page-counter footer's height — see setIndicatorRef) rather than
                via CSS auto-sizing — ImageViewer nests the `<img>` behind a context-menu
                wrapper that breaks intrinsic-size propagation, so an auto-sized flex-col
                here ends up wider than the rendered photo, letterboxing the bar past its
                real edges. */}
            <div className="flex min-h-0 w-full flex-1 items-center justify-center overflow-hidden">
              <div
                data-testid="artboard-image-layout"
                className="flex max-h-full max-w-full flex-col items-stretch"
                style={{
                  ...(displayedImageBoxSize ? { width: displayedImageBoxSize.width } : undefined)
                }}>
                {promptBar && (
                  // The padding keeps the prompt chip's halo inside the viewer's overflow clip.
                  <div ref={setPromptBarRef} data-testid="artboard-prompt-bar-measure" className="px-[3px] pt-[3px]">
                    {promptBar}
                  </div>
                )}
                <ImageViewer
                  alt=""
                  data-testid="artboard-image-transform"
                  className={`max-h-full min-h-0 max-w-full rounded-md object-contain select-none ${
                    isDraggingImage
                      ? 'cursor-grabbing transition-none will-change-transform'
                      : 'cursor-grab transition-transform duration-150'
                  }`}
                  draggable={false}
                  onClick={onImageClick}
                  onLoad={onDisplayedImageLoad}
                  onPointerCancel={stopImageDrag}
                  onPointerDown={onImagePointerDown}
                  onPointerMove={onImagePointerMove}
                  onPointerUp={stopImageDrag}
                  contextMenuTransform={{ rotation: imageRotation }}
                  src={currentImageUrl}
                  style={{
                    touchAction: 'none',
                    transform: `translate(${imageOffset.x}px, ${imageOffset.y}px) scale(${imageScale}) rotate(${imageRotation}deg)`,
                    ...(displayedImageBoxSize ? { height: displayedImageBoxSize.height } : undefined)
                  }}
                />
              </div>
            </div>
            {/* Static footer (not an absolute overlay) so the counter never covers
                the bottom strip of a generation nor hides behind the prompt dock (#20647). */}
            <div
              ref={setIndicatorRef}
              data-testid="artboard-page-indicator"
              className="flex shrink-0 justify-center pt-2">
              <span className="flex items-center gap-1.5 rounded-full bg-foreground/60 px-2 py-1 text-xs text-background">
                <span>
                  {displayedImageIndex + 1} / {painting.files.length}
                </span>
                {formatBadge && (
                  <span
                    data-testid="artboard-format-badge"
                    className="rounded-sm border border-background/60 px-1 text-[10px] leading-4 font-semibold tracking-wide">
                    {formatBadge}
                  </span>
                )}
              </span>
            </div>
            <div
              className={`${paintingClasses.toolbarWrap} ${paintingClasses.toolbarRail}`}
              role="toolbar"
              aria-label={t('preview.label')}>
              {painting.files.length > 1 && (
                <>
                  <ArtboardToolButton label={t('preview.previous')} onClick={onPrevImage}>
                    <ImageUp className="size-[18px]" />
                  </ArtboardToolButton>
                  <ArtboardToolButton label={t('preview.next')} onClick={onNextImage}>
                    <ImageDown className="size-[18px]" />
                  </ArtboardToolButton>
                  <span className="my-0.5 h-px w-4 bg-border-subtle" aria-hidden />
                </>
              )}
              <ArtboardToolButton
                label={t('preview.zoom_out')}
                disabled={imageScale <= MIN_IMAGE_SCALE}
                onClick={zoomOut}>
                <ZoomOut className="size-4" />
              </ArtboardToolButton>
              <ArtboardToolButton
                label={t('preview.zoom_in')}
                disabled={imageScale >= MAX_IMAGE_SCALE}
                onClick={zoomIn}>
                <ZoomIn className="size-4" />
              </ArtboardToolButton>
              <ArtboardToolButton label={t('preview.rotate_left')} onClick={rotateImageLeft}>
                <RotateCcwSquare className="size-4" />
              </ArtboardToolButton>
              <ArtboardToolButton label={t('preview.rotate_right')} onClick={rotateImageRight}>
                <RotateCwSquare className="size-4" />
              </ArtboardToolButton>
              <ArtboardToolButton label={t('preview.reset')} onClick={resetImageTransform}>
                <RefreshCcw className="size-4" />
              </ArtboardToolButton>
              {currentIsSvg && (
                <>
                  <span className="my-0.5 h-px w-4 bg-border-subtle" aria-hidden />
                  <ArtboardToolButton label={t('paintings.svg.download')} onClick={() => void downloadSvg()}>
                    <Download className="size-4" />
                  </ArtboardToolButton>
                  <ArtboardToolButton label={t('paintings.svg.copy_source')} onClick={() => void copySvgSource()}>
                    <FileCode2 className="size-4" />
                  </ArtboardToolButton>
                </>
              )}
              {onIterateAsInput && currentFile && !currentIsSvg && (
                <>
                  <span className="my-0.5 h-px w-4 bg-border-subtle" aria-hidden />
                  <ArtboardToolButton
                    label={t('paintings.iterate_as_input')}
                    disabled={isLoading}
                    onClick={() => currentFile && onIterateAsInput(currentFile)}>
                    <ImagePlus className="size-4" />
                  </ArtboardToolButton>
                </>
              )}
            </div>
          </div>
        ) : imageCover ? (
          imageCover
        ) : (
          <div
            role="img"
            aria-label={t('paintings.image_placeholder')}
            className="relative size-[min(72cqh,96cqw)] rounded-3xl border border-border-subtle bg-[linear-gradient(145deg,var(--muted),transparent_58%)]">
            <div
              aria-hidden
              className="absolute inset-2 rounded-2xl border border-border-subtle bg-background-subtle"
            />
          </div>
        )}
      </div>
    </div>
  )
}

export default Artboard
