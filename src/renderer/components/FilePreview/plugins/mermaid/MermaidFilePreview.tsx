import Copy from 'lucide-react/dist/esm/icons/copy'
import FileDown from 'lucide-react/dist/esm/icons/file-down'
import FileText from 'lucide-react/dist/esm/icons/file-text'
import FileWarning from 'lucide-react/dist/esm/icons/file-warning'
import ImageDown from 'lucide-react/dist/esm/icons/image-down'
import LoaderCircle from 'lucide-react/dist/esm/icons/loader-circle'
import RefreshCcw from 'lucide-react/dist/esm/icons/refresh-ccw'
import Scan from 'lucide-react/dist/esm/icons/scan'
import ZoomIn from 'lucide-react/dist/esm/icons/zoom-in'
import ZoomOut from 'lucide-react/dist/esm/icons/zoom-out'
import { useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { FilePreviewLayout, FilePreviewToolbar, FilePreviewToolbarButton } from '@cherrystudio/file-preview/react'
import { EmptyState } from '@cherrystudio/ui'
import { loggerService } from '@logger'
import { ErrorDetailAction } from '@renderer/components/ErrorDetailAction'
import MermaidPreview from '@renderer/components/Preview/MermaidPreview'
import type { BasicPreviewHandles } from '@renderer/components/Preview/types'
import { readTextFile } from '@renderer/utils/file'

import type { FilePreviewPluginProps } from '../../types'

const logger = loggerService.withContext('MermaidFilePreview')

type LoadState = { status: 'loading' } | { status: 'error'; error: Error } | { status: 'ready'; source: string }

const ZOOM_STEP = 0.1

/** Renders a `.mmd` / `.mermaid` file as its diagram, edge to edge on the pane's own background. */
export default function MermaidFilePreview({ filePath, metadataRequest, refreshKey }: FilePreviewPluginProps) {
  const { t } = useTranslation()
  const [loadState, setLoadState] = useState<LoadState>({ status: 'loading' })
  const previewRef = useRef<BasicPreviewHandles | null>(null)
  const [renderFailed, setRenderFailed] = useState(false)

  // Layout cleanup invalidates the read before its promise can resolve into a stale file.
  useLayoutEffect(() => {
    let cancelled = false
    Promise.resolve()
      .then(async () => {
        const metadata = await metadataRequest?.()
        if (cancelled || (metadataRequest && metadata?.kind !== 'file')) return undefined
        return readTextFile(filePath, { detectEncoding: true })
      })
      .then(
        (source) => !cancelled && source !== undefined && setLoadState({ status: 'ready', source }),
        (error: unknown) => {
          if (cancelled) return
          const normalized = error instanceof Error ? error : new Error(String(error))
          logger.error(`Failed to read Mermaid file: ${filePath}`, normalized)
          setLoadState({ status: 'error', error: normalized })
        }
      )
    return () => {
      cancelled = true
    }
  }, [filePath, metadataRequest, refreshKey])

  let content
  if (loadState.status === 'loading') {
    content = (
      <div role="status" className="flex h-full items-center justify-center gap-2 text-sm text-muted-foreground">
        <LoaderCircle className="size-4 animate-spin" aria-hidden />
        <span>{t('file_preview.loading')}</span>
      </div>
    )
  } else if (loadState.status === 'error') {
    const description = t('file_preview.load_error.description')
    content = (
      <div role="alert" className="flex h-full flex-col">
        <EmptyState
          icon={FileWarning}
          title={t('file_preview.load_error.title')}
          description={description}
          className="min-h-0 flex-1"
          detail={
            <ErrorDetailAction
              error={loadState.error}
              message={description}
              source="file.preview"
              operation="file.preview.read"
            />
          }
        />
      </div>
    )
  } else if (!loadState.source.trim()) {
    content = (
      <EmptyState
        icon={FileText}
        title={t('file_preview.text.empty.title')}
        description={t('file_preview.text.empty.description')}
        className="h-full"
      />
    )
  } else {
    content = (
      <MermaidPreview ref={previewRef} fit="contain" className="h-full w-full" onErrorChange={setRenderFailed}>
        {loadState.source}
      </MermaidPreview>
    )
  }

  // A failed render keeps the previous SVG under its overlay, so actions would act on a hidden diagram.
  const ready = loadState.status === 'ready' && Boolean(loadState.source.trim()) && !renderFailed
  const actions: Array<{ label: string; icon: typeof ZoomIn; run: (preview: BasicPreviewHandles) => unknown }> = [
    { label: t('preview.zoom_out'), icon: ZoomOut, run: (preview) => preview.zoom(-ZOOM_STEP) },
    { label: t('preview.zoom_in'), icon: ZoomIn, run: (preview) => preview.zoom(ZOOM_STEP) },
    {
      label: t('preview.reset'),
      icon: RefreshCcw,
      run: (preview) => {
        preview.pan(0, 0, true)
        preview.zoom(1, true)
      }
    },
    { label: t('preview.dialog'), icon: Scan, run: (preview) => preview.dialog() },
    { label: t('preview.copy.image'), icon: Copy, run: (preview) => preview.copy() },
    { label: t('code_block.download.svg'), icon: FileDown, run: (preview) => preview.download('svg') },
    { label: t('code_block.download.png'), icon: ImageDown, run: (preview) => preview.download('png') }
  ]

  return (
    <FilePreviewLayout.Frame>
      {/* Format controls join the host's header row through the file-preview toolbar portal, like image previews. */}
      <FilePreviewToolbar aria-label={t('preview.label')}>
        {actions.map(({ label, icon: Icon, run }) => (
          <FilePreviewToolbarButton
            key={label}
            label={label}
            disabled={!ready}
            onClick={() => previewRef.current && void run(previewRef.current)}>
            <Icon aria-hidden />
          </FilePreviewToolbarButton>
        ))}
      </FilePreviewToolbar>
      <FilePreviewLayout.Content composerInset={loadState.status !== 'ready'}>{content}</FilePreviewLayout.Content>
    </FilePreviewLayout.Frame>
  )
}
