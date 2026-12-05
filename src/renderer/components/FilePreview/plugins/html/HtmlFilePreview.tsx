import FileCode from 'lucide-react/dist/esm/icons/file-code'
import FileWarning from 'lucide-react/dist/esm/icons/file-warning'
import LoaderCircle from 'lucide-react/dist/esm/icons/loader-circle'
import { lazy, type ReactNode, type Ref, Suspense, use, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { FilePreviewLayout } from '@cherrystudio/file-preview/react'
import { EmptyState } from '@cherrystudio/ui'
import { loggerService } from '@logger'
import HtmlPreviewFrame, {
  HTML_PREVIEW_RESTRICTED_CSP,
  HTML_PREVIEW_RESTRICTED_SANDBOX
} from '@renderer/components/CodeBlockView/HtmlPreviewFrame'
import { WebviewBrowser } from '@renderer/components/WebviewBrowser'
import { CommandFocusScopeContext } from '@renderer/hooks/command'
import { ipcApi } from '@renderer/ipc'
import { getFilePreviewExtension } from '@renderer/utils/filePreview'
import { FILE_EDIT_MAX_SIZE_BYTES } from '@shared/types/file'
import { WEBVIEW_ANNOTATION_LIMITS } from '@shared/types/webviewAnnotation'
import { toSafeFileUrl } from '@shared/utils/file'
import { FILE_PREVIEW_FRAME_NAME_PREFIX } from '@shared/utils/webviewKey'
import { WebviewSecurityProfile } from '@shared/utils/webviewSecurity'

import type { FilePreviewPluginProps } from '../../types'
import { type HtmlFilePreviewMode, HtmlFilePreviewToolbar } from './HtmlFilePreviewToolbar'

const logger = loggerService.withContext('HtmlFilePreview')
const HTML_PREVIEW_MAX_SIZE_MIB = FILE_EDIT_MAX_SIZE_BYTES / (1024 * 1024)
const FileEditor = lazy(() => import('@renderer/components/FileEditor'))
type HtmlFileLoadState =
  | { status: 'error'; error: Error }
  | { status: 'loading' }
  | { status: 'ready'; content: string; refreshKey: number }
  | { status: 'too_large' }

function HtmlPreviewLoading() {
  const { t } = useTranslation()

  return (
    <div role="status" className="flex h-full items-center justify-center gap-2 text-sm text-muted-foreground">
      <LoaderCircle className="size-4 animate-spin" aria-hidden />
      <span>{t('file_preview.loading')}</span>
    </div>
  )
}

function HtmlPreviewError() {
  const { t } = useTranslation()

  return (
    <div role="alert" className="h-full">
      <EmptyState
        icon={FileWarning}
        title={t('file_preview.html.read_error.title')}
        description={t('file_preview.load_error.description')}
        className="h-full"
      />
    </div>
  )
}

function HtmlPreviewTooLarge() {
  const { t } = useTranslation()

  return (
    <div role="alert" className="h-full">
      <EmptyState
        icon={FileWarning}
        title={t('file_preview.html.too_large.title')}
        description={t('file_preview.html.too_large.description', { limit: HTML_PREVIEW_MAX_SIZE_MIB })}
        className="h-full"
      />
    </div>
  )
}

function HtmlPreviewEmpty() {
  const { t } = useTranslation()

  return (
    <EmptyState
      icon={FileCode}
      title={t('file_preview.html.empty.title')}
      description={t('file_preview.html.empty.description')}
      className="h-full"
    />
  )
}

interface HtmlPreviewContentProps {
  location?: FilePreviewPluginProps['location']
  loadState: HtmlFileLoadState
  fileName: string
  baseUrl: string
  mode: HtmlFilePreviewMode
  frameName?: string
  iframeRef?: Ref<HTMLIFrameElement>
}

function HtmlPreviewContent({
  loadState,
  fileName,
  baseUrl,
  mode,
  location,
  frameName,
  iframeRef
}: HtmlPreviewContentProps): ReactNode {
  if (loadState.status === 'loading') return <HtmlPreviewLoading />
  if (loadState.status === 'error') return <HtmlPreviewError />
  if (loadState.status === 'too_large') return <HtmlPreviewTooLarge />

  if (mode === 'source') {
    return (
      <div className="flex min-h-full w-full">
        <Suspense fallback={<HtmlPreviewLoading />}>
          <FileEditor
            location={location}
            value={loadState.content}
            fileName={fileName}
            wrapLines
            readOnly
            expanded
            className="min-w-0 flex-1 overflow-hidden"
          />
        </Suspense>
      </div>
    )
  }

  if (loadState.content.trim().length === 0) return <HtmlPreviewEmpty />

  return (
    <div className="h-full bg-white [&_iframe]:bg-white [&>div]:bg-white">
      <HtmlPreviewFrame
        key={loadState.refreshKey}
        html={loadState.content}
        title={fileName}
        name={frameName}
        iframeRef={iframeRef}
        baseUrl={baseUrl}
        csp={HTML_PREVIEW_RESTRICTED_CSP}
        sandbox={HTML_PREVIEW_RESTRICTED_SANDBOX}
      />
    </div>
  )
}

export default function HtmlFilePreview({
  filePath,
  fileName,
  metadata,
  metadataRequest,
  refreshKey,
  type = 'file',
  location
}: FilePreviewPluginProps) {
  const [mode, setMode] = useState<HtmlFilePreviewMode>(location ? 'source' : 'preview')
  const [loadState, setLoadState] = useState<HtmlFileLoadState>({ status: 'loading' })
  const sourceMetadata = metadataRequest ?? metadata.size
  const baseUrl = useMemo(() => toSafeFileUrl(filePath, getFilePreviewExtension(filePath)), [filePath])
  const [previousLocation, setPreviousLocation] = useState(location)
  if (previousLocation !== location) {
    setPreviousLocation(location)
    setMode(location ? 'source' : 'preview')
  }
  const effectiveMode = type === 'artifact' ? (location ? 'source' : 'preview') : mode
  const renderArtifact = type === 'artifact' && !location
  let filesOwnerScope = use(CommandFocusScopeContext)
  while (filesOwnerScope && filesOwnerScope.options.context()['preview.pane'] !== true) {
    filesOwnerScope = filesOwnerScope.parent
  }
  const hasFilesOwner = type === 'file' && Boolean(filesOwnerScope)
  const frameId = useId()
  const frameName =
    hasFilesOwner && loadState.status === 'ready'
      ? `${FILE_PREVIEW_FRAME_NAME_PREFIX}${frameId}:${loadState.refreshKey}`
      : undefined
  const iframeRef = useRef<HTMLIFrameElement>(null)
  useLayoutEffect(() => {
    if (!frameName || effectiveMode !== 'preview' || !filesOwnerScope || typeof window.api?.ipcApi?.on !== 'function') {
      return
    }

    return ipcApi.on('file.preview_frame_keydown', ({ frameName: incomingName, ...key }) => {
      const iframe = iframeRef.current
      if (
        incomingName !== frameName ||
        !iframe?.isConnected ||
        document.activeElement !== iframe ||
        !filesOwnerScope.isActive() ||
        !filesOwnerScope.options.element()?.contains(iframe)
      )
        return

      const event = new KeyboardEvent('keydown', { ...key, bubbles: false, cancelable: true })
      Object.defineProperty(event, 'target', { value: iframe })
      window.dispatchEvent(event)
    })
  }, [effectiveMode, filesOwnerScope, frameName])
  const artifactTarget = useMemo(() => {
    const prefix = 'artifact-file:'
    const pathSuffix = filePath.slice(-(WEBVIEW_ANNOTATION_LIMITS.targetId - prefix.length))
    return {
      id: `${prefix}${pathSuffix}`,
      label: fileName.slice(0, WEBVIEW_ANNOTATION_LIMITS.targetLabel)
    }
  }, [fileName, filePath])

  // Layout cleanup invalidates reads before promise callbacks can beat passive cleanup.
  // Read metadata after ancestor layout setup, including Activity reconnections.
  useLayoutEffect(() => {
    if (renderArtifact) return
    let cancelled = false
    setLoadState((current) => (current.status === 'ready' ? current : { status: 'loading' }))

    void (async () => {
      try {
        const loadedMetadata =
          typeof sourceMetadata === 'function'
            ? await Promise.resolve().then(sourceMetadata)
            : { kind: 'file', size: sourceMetadata }
        if (cancelled || loadedMetadata?.kind !== 'file') return
        if (loadedMetadata.size > FILE_EDIT_MAX_SIZE_BYTES) {
          setLoadState({ status: 'too_large' })
          return
        }

        const content = await window.api.fs.readText(filePath)
        // Reload the restricted document even when only its referenced resources changed.
        if (!cancelled) setLoadState({ status: 'ready', content, refreshKey })
      } catch (error) {
        if (cancelled) return
        const normalized = error instanceof Error ? error : new Error(String(error))
        logger.error(`Failed to read HTML preview: ${filePath}`, normalized)
        setLoadState({ status: 'error', error: normalized })
      }
    })()

    return () => {
      cancelled = true
    }
  }, [filePath, sourceMetadata, refreshKey, renderArtifact])

  if (renderArtifact) {
    return (
      <FilePreviewLayout.Frame>
        <div className="min-h-0 flex-1">
          <WebviewBrowser
            initialUrl={baseUrl}
            securityProfile={WebviewSecurityProfile.AgentHtmlArtifact}
            reloadKey={refreshKey}
            isHostActive
            target={artifactTarget}
          />
        </div>
      </FilePreviewLayout.Frame>
    )
  }

  return (
    <FilePreviewLayout.Frame>
      {type === 'file' ? (
        <HtmlFilePreviewToolbar disabled={loadState.status !== 'ready'} mode={mode} onModeChange={setMode} />
      ) : null}
      <FilePreviewLayout.Content>
        <HtmlPreviewContent
          location={location}
          loadState={loadState}
          fileName={fileName}
          baseUrl={baseUrl}
          mode={effectiveMode}
          frameName={frameName}
          iframeRef={hasFilesOwner ? iframeRef : undefined}
        />
      </FilePreviewLayout.Content>
    </FilePreviewLayout.Frame>
  )
}
