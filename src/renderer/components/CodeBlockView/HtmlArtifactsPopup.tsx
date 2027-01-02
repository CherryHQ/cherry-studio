import type { EditorState } from '@uiw/react-codemirror'
import {
  Camera,
  Check,
  Code,
  Eye,
  Maximize2,
  Minimize2,
  SaveIcon,
  ShieldAlert,
  SquareSplitHorizontal,
  X
} from 'lucide-react'
import {
  memo,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore
} from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  type CodeEditorHandles,
  type CodeEditorProps,
  Dialog,
  DialogContent,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
  SegmentedControl,
  Tooltip
} from '@cherrystudio/ui'
import { codeBlockHighlightStyle } from '@cherrystudio/ui/code-block'
import { cn } from '@cherrystudio/ui/lib/utils'
import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import CodeViewer from '@renderer/components/CodeViewer'
import CopyIcon from '@renderer/components/icons/CopyIcon'
import { FilePngIcon } from '@renderer/components/icons/FileIcons'
import { LazyCodeEditor } from '@renderer/components/LazyCodeEditor'
import { WINDOW_CONTROLS_OVERLAY_WIDTH } from '@renderer/components/WindowControls'
import { useCodeStyle } from '@renderer/hooks/useCodeStyle'
import { useTemporaryValue } from '@renderer/hooks/useTemporaryValue'
import { toast } from '@renderer/services/toast'
import { extractHtmlTitle, getFileNameFromHtmlTitle } from '@renderer/utils/formats'
import { captureScrollableIframeAsBlob, captureScrollableIframeAsDataUrl } from '@renderer/utils/image'
import { isMac, isWin } from '@renderer/utils/platform'

import { HtmlArtifactCopyButton } from './HtmlArtifactCopyButton'
import HtmlArtifactPreviewSurface, { htmlArtifactPreviewRequiresInteractive } from './HtmlArtifactPreviewSurface'

const logger = loggerService.withContext('HtmlArtifactsPopup')

// Only the copy button should re-render when typing changes whether the draft is blank.
function createDraftPresence(initialSource: string) {
  let hasContent = initialSource.trim().length > 0
  const listeners = new Set<() => void>()

  return {
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    getSnapshot: () => hasContent,
    update(nextSource: string) {
      const next = nextSource.trim().length > 0
      if (next === hasContent) return
      hasContent = next
      for (const listener of listeners) listener()
    }
  }
}

function PopupCopyButton({
  draftPresence,
  ...props
}: React.ComponentProps<typeof HtmlArtifactCopyButton> & { draftPresence: ReturnType<typeof createDraftPresence> }) {
  const hasContent = useSyncExternalStore(draftPresence.subscribe, draftPresence.getSnapshot, draftPresence.getSnapshot)
  return <HtmlArtifactCopyButton {...props} disabled={!hasContent} />
}

interface CodePanelProps {
  codeEditorRef: React.RefObject<CodeEditorHandles | null>
  stateRef: NonNullable<CodeEditorProps['stateRef']>
  html: string
  theme: CodeEditorProps['theme']
  fontSize: number
  onChange?: (html: string) => void
  onSave?: (html: string) => void
  editable: boolean
  saved: boolean
  onClickSave: () => void
  saveLabel: string
}

const CodePanel = memo<CodePanelProps>(
  ({ codeEditorRef, stateRef, html, theme, fontSize, onChange, onSave, editable, saved, onClickSave, saveLabel }) => {
    const viewer = (
      <CodeViewer
        value={html}
        editorState={stateRef.current}
        language="html"
        fontSize={fontSize}
        height="100%"
        expanded={false}
        wrapped
        options={{ lineNumbers: true }}
      />
    )
    if (!editable) {
      return <div className="grid h-full w-full grid-rows-[minmax(0,1fr)] overflow-hidden">{viewer}</div>
    }

    return (
      <div
        className="relative grid h-full w-full grid-rows-[minmax(0,1fr)] overflow-hidden"
        style={{ backgroundColor: 'var(--code-background)', color: 'var(--code-foreground)' }}>
        <LazyCodeEditor
          ref={codeEditorRef}
          stateRef={stateRef}
          value={html}
          language="html"
          theme={theme}
          syntaxHighlightStyle={codeBlockHighlightStyle}
          fallback={viewer}
          fontSize={fontSize}
          editable={true}
          onChange={onChange}
          onSave={onSave}
          height="100%"
          expanded={false}
          wrapped
          style={{ minHeight: 0 }}
          options={{
            lineNumbers: true,
            keymap: true
          }}
        />
        <div className="absolute right-4 bottom-4 z-10 flex flex-col items-center gap-1">
          <Tooltip content={saveLabel}>
            <Button
              variant="secondary"
              size="icon"
              className="border border-border bg-popover text-popover-foreground shadow-lg hover:bg-accent hover:text-accent-foreground"
              aria-label={saveLabel}
              onClick={onClickSave}>
              {saved ? <Check size={16} className="text-success" /> : <SaveIcon size={16} />}
            </Button>
          </Tooltip>
        </div>
      </div>
    )
  }
)

interface HtmlArtifactsPopupProps {
  open: boolean
  title: string
  html: string
  onSave?: (html: string) => void
  editable?: boolean
  initialViewMode?: ViewMode
  canCapturePreview?: boolean
  restrictCaptureToLocalResources?: boolean
  renderPreview?: (iframeRef: RefObject<HTMLIFrameElement | null>) => ReactNode
  onClose: () => void
}

type ViewMode = 'split' | 'code' | 'preview'

const HtmlArtifactsPopup: React.FC<HtmlArtifactsPopupProps> = ({
  open,
  title,
  html,
  onSave,
  editable = true,
  initialViewMode,
  canCapturePreview = true,
  renderPreview,
  restrictCaptureToLocalResources = true,
  onClose
}) => {
  const { t } = useTranslation()
  const [fontSize] = usePreference('chat.message.font_size')
  const [defaultView] = usePreference('chat.code.html_artifact.default_view')
  const [localViewMode, setViewMode] = useState<ViewMode | null>(initialViewMode ?? null)
  const viewMode = localViewMode ?? defaultView
  const [hasRequestedPreview, setHasRequestedPreview] = useState(false)
  const { codeBlockStyle, isCodeThemeDark } = useCodeStyle()
  const [isFullscreen, setIsFullscreen] = useState(true)
  const [saved, setSaved] = useTemporaryValue(false, 2000)
  const [splitSizes, setSplitSizes] = useState<[number, number]>([50, 50])
  const [captureOpen, setCaptureOpen] = useState(false)
  const [session, setSession] = useState(() => ({
    accepted: html,
    open,
    stateRef: { current: null as EditorState | null },
    draftPresence: createDraftPresence(html),
    epoch: 0
  }))
  if (session.accepted !== html || session.open !== open) {
    const echoed = session.open === open && session.stateRef.current?.sliceDoc() === html
    setSession({
      accepted: html,
      open,
      stateRef: echoed ? session.stateRef : { current: null },
      draftPresence: echoed ? session.draftPresence : createDraftPresence(html),
      epoch: session.epoch + Number(!echoed)
    })
  }
  const source = session.stateRef.current?.sliceDoc() ?? html
  const codeEditorRef = useRef<CodeEditorHandles>(null)
  const previewFrameRef = useRef<HTMLIFrameElement>(null)

  useEffect(() => {
    if (!open || !isFullscreen) return

    const body = document.body
    const originalOverflow = body.style.overflow
    body.style.overflow = 'hidden'

    return () => {
      body.style.overflow = originalOverflow
    }
  }, [isFullscreen, open])

  const handleSave = useCallback(
    (source: string) => {
      onSave?.(source)
      setSaved(true)
    },
    [onSave, setSaved]
  )

  const handleClickSave = useCallback(() => codeEditorRef.current?.save?.(), [])

  const handleCapture = useCallback(
    async (to: 'file' | 'clipboard') => {
      setCaptureOpen(false)

      try {
        const title = extractHtmlTitle(html)
        const fileName = getFileNameFromHtmlTitle(title) || 'html-artifact'

        if (to === 'file') {
          const dataUrl = await captureScrollableIframeAsDataUrl(previewFrameRef, {
            restrictToLocalResources: restrictCaptureToLocalResources
          })
          if (dataUrl) {
            await window.api.file.saveImage(fileName, dataUrl)
          }
        }

        if (to === 'clipboard') {
          await captureScrollableIframeAsBlob(
            previewFrameRef,
            async (blob) => {
              if (blob) {
                await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })])
                toast.success(t('message.copy.success'))
              }
            },
            { restrictToLocalResources: restrictCaptureToLocalResources }
          )
        }
      } catch (error) {
        logger.error('Failed to capture HTML artifact preview', error as Error)
      }
    },
    [html, t, restrictCaptureToLocalResources]
  )

  const renderCodePanel = () => (
    <CodePanel
      key={session.epoch}
      codeEditorRef={codeEditorRef}
      stateRef={session.stateRef}
      html={source}
      theme={isCodeThemeDark ? 'dark' : 'light'}
      fontSize={fontSize - 1}
      onChange={session.draftPresence.update}
      onSave={handleSave}
      editable={editable}
      saved={saved}
      onClickSave={handleClickSave}
      saveLabel={t('code_block.edit.save.label')}
    />
  )

  // Security default: static tier on open; only the explicit run action authorizes
  // the webview (mirrors the inline consent card — "open" is not authorization).
  const requiresInteractivePreview = useMemo(() => htmlArtifactPreviewRequiresInteractive(html), [html])
  // Authorization is scoped to the exact content: the stored html must match in the
  // same render, so new bytes never inherit a previous run action — no effect-timing window.
  const interactiveDisclosureId = useId()
  const [interactiveAuth, setInteractiveAuth] = useState<{ html: string; authorized: boolean }>({
    html: '',
    authorized: false
  })
  const interactiveAuthorized = interactiveAuth.html === html && interactiveAuth.authorized
  // The webview tier has no capture iframe; an explicit canCapturePreview={false} wins.
  const effectiveCanCapturePreview = renderPreview
    ? canCapturePreview
    : canCapturePreview && !(requiresInteractivePreview && interactiveAuthorized)

  const renderPreviewPanel = () =>
    renderPreview ? (
      renderPreview(previewFrameRef)
    ) : (
      <div className="relative h-full w-full">
        <HtmlArtifactPreviewSurface
          iframeRef={previewFrameRef}
          html={html}
          title={t('common.html_preview')}
          authorized={interactiveAuthorized}
          emptyText={t('html_artifacts.empty_preview', 'No content to preview')}
          forwardBoundaryWheel={false}
        />
        {requiresInteractivePreview && !interactiveAuthorized && (
          <div className="pointer-events-none absolute inset-x-0 bottom-0 z-10 flex justify-center p-3">
            <Tooltip content={t('html_artifacts.interactive_preview.description')} delay={200}>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                className="pointer-events-auto border border-border bg-popover text-popover-foreground shadow-lg hover:bg-accent"
                aria-label={t('html_artifacts.interactive_preview.action')}
                aria-describedby={interactiveDisclosureId}
                onClick={() => setInteractiveAuth({ html, authorized: true })}>
                <ShieldAlert className="size-3.5 text-warning" />
                {t('html_artifacts.interactive_preview.action')}
                <span id={interactiveDisclosureId} className="sr-only">
                  {t('html_artifacts.interactive_preview.description')}
                </span>
              </Button>
            </Tooltip>
          </div>
        )}
      </div>
    )

  const renderContent = () => {
    if (viewMode === 'code') {
      return (
        <>
          {renderCodePanel()}
          {hasRequestedPreview && <div className="hidden">{renderPreviewPanel()}</div>}
        </>
      )
    }

    if (viewMode === 'preview') {
      return renderPreviewPanel()
    }

    return (
      <ResizablePanelGroup
        direction="horizontal"
        onLayoutChanged={(layout) => {
          const codeSize = layout.code
          const previewSize = layout.preview
          if (typeof codeSize === 'number' && typeof previewSize === 'number') {
            setSplitSizes([codeSize, previewSize])
          }
        }}>
        <ResizablePanel id="code" defaultSize={splitSizes[0]} minSize={25}>
          {renderCodePanel()}
        </ResizablePanel>
        <ResizableHandle withHandle />
        <ResizablePanel id="preview" defaultSize={splitSizes[1]} minSize={25}>
          {renderPreviewPanel()}
        </ResizablePanel>
      </ResizablePanelGroup>
    )
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          onClose()
        }
      }}>
      <DialogContent
        showCloseButton={false}
        closeOnOverlayClick={false}
        overlayClassName={isFullscreen ? 'hidden' : 'bg-black/35 backdrop-blur-[2px]'}
        onPointerDownOutside={(event) => event.preventDefault()}
        className={cn(
          'grid gap-0 overflow-hidden p-0',
          isFullscreen
            ? 'top-0! left-0! z-10000 h-screen w-screen max-w-none translate-x-0! translate-y-0! rounded-none border-0 shadow-none sm:max-w-none'
            : 'h-[80vh] w-[90vw] max-w-350 sm:max-w-350'
        )}>
        <div className="grid h-full min-h-0 grid-rows-[45px_minmax(0,1fr)]">
          <header
            className={cn(
              'relative flex items-center justify-between gap-4 border-b border-border bg-background px-2.5',
              isFullscreen && '[-webkit-app-region:drag]'
            )}
            style={
              isFullscreen && !isMac
                ? {
                    paddingRight: `calc(${WINDOW_CONTROLS_OVERLAY_WIDTH} + ${isWin ? '0.25rem' : '0.625rem'})`
                  }
                : undefined
            }
            onDoubleClick={() => setIsFullscreen(!isFullscreen)}>
            <div className={cn('min-w-0 flex-1', isFullscreen && isMac ? 'pl-20' : 'pl-3')}>
              <DialogTitle className="max-w-[45vw] truncate text-sm font-bold text-foreground">{title}</DialogTitle>
            </div>

            <div className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 [-webkit-app-region:no-drag]">
              <SegmentedControl<ViewMode>
                size="sm"
                value={viewMode}
                onValueChange={(mode) => {
                  if (viewMode !== 'code') setHasRequestedPreview(true)
                  setViewMode(mode)
                }}
                aria-label={t('html_artifacts.view_mode')}
                options={[
                  {
                    value: 'split',
                    label: (
                      <>
                        <SquareSplitHorizontal className="size-3.5" />
                        {t('html_artifacts.split')}
                      </>
                    )
                  },
                  {
                    value: 'code',
                    label: (
                      <>
                        <Code className="size-3.5" />
                        {t('html_artifacts.code')}
                      </>
                    )
                  },
                  {
                    value: 'preview',
                    label: (
                      <>
                        <Eye className="size-3.5" />
                        {t('html_artifacts.preview')}
                      </>
                    )
                  }
                ]}
              />
            </div>

            <div
              className="flex flex-1 items-center justify-end gap-2 pr-1"
              onDoubleClick={(event) => event.stopPropagation()}>
              {effectiveCanCapturePreview && viewMode !== 'code' && (
                <DropdownMenu open={captureOpen} onOpenChange={setCaptureOpen}>
                  <Tooltip content={t('html_artifacts.capture.label')}>
                    <DropdownMenuTrigger asChild>
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label={t('html_artifacts.capture.label')}
                        className="text-muted-foreground [-webkit-app-region:no-drag]">
                        <Camera className="size-3.5" />
                      </Button>
                    </DropdownMenuTrigger>
                  </Tooltip>
                  <DropdownMenuContent align="end" className="w-52">
                    <DropdownMenuItem onSelect={() => void handleCapture('file')}>
                      <FilePngIcon size={14} className="lucide-custom" />
                      {t('html_artifacts.capture.to_file')}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => void handleCapture('clipboard')}>
                      <CopyIcon size={14} className="lucide-custom" />
                      {t('html_artifacts.capture.to_clipboard')}
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              )}
              <PopupCopyButton
                draftPresence={session.draftPresence}
                source={source}
                getSource={() => codeEditorRef.current?.getContent?.() ?? session.stateRef.current?.sliceDoc() ?? html}
                className="text-muted-foreground [-webkit-app-region:no-drag]"
              />
              <Button
                onClick={() => setIsFullscreen(!isFullscreen)}
                variant="ghost"
                size="icon-sm"
                className="text-muted-foreground [-webkit-app-region:no-drag]">
                {isFullscreen ? <Minimize2 className="size-3.5" /> : <Maximize2 className="size-3.5" />}
              </Button>
              <Button
                onClick={onClose}
                variant="ghost"
                size="icon-sm"
                className="text-muted-foreground [-webkit-app-region:no-drag]">
                <X className="size-3.5" />
              </Button>
            </div>
          </header>

          <div className="min-h-0 overflow-hidden bg-background" style={codeBlockStyle}>
            {renderContent()}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}

export default HtmlArtifactsPopup
