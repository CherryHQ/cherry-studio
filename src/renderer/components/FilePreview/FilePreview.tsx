import { FileQuestion, FileWarning, FileX2, FolderOpen, LoaderCircle } from 'lucide-react'
import {
  type ComponentType,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from 'react'
import { useTranslation } from 'react-i18next'

import { FilePreviewLayout } from '@cherrystudio/file-preview/react'
import { EmptyState, ErrorBoundary, type FallbackProps } from '@cherrystudio/ui'
import { loggerService } from '@logger'
import { ErrorDetailAction } from '@renderer/components/ErrorDetailAction'
import { useFileObservation } from '@renderer/hooks/useFileObservation'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import type { FileLocation } from '@renderer/types/fileLocation'
import { safeOpen } from '@renderer/utils/file/safeOpen'
import { getFilePreviewFileName, normalizeFilePreviewPath } from '@renderer/utils/filePreview'
import type { FileEntryOrigin } from '@shared/data/types/file'
import type { AbsoluteFilePath } from '@shared/types/file'
import { createFilePathHandle } from '@shared/utils/file'

import { filePreviewRegistry, resolveExtensionPlugin } from './filePreviewRegistry'
import { textFilePreviewPlugin } from './plugins/text/textFilePreviewPlugin'
import type {
  FilePreviewFileMetadata,
  FilePreviewMetadataRequest,
  FilePreviewPlugin,
  FilePreviewPluginProps,
  FilePreviewType
} from './types'

const logger = loggerService.withContext('FilePreview')
const TEXT_CONTENT_PLUGIN_IDS = new Set(['html', 'markdown', 'text'])

type FilePreviewStateKind = 'directory' | 'invalid_path' | 'load_error' | 'unavailable' | 'unsupported'

const FILE_PREVIEW_STATE_KEYS = {
  directory: {
    description: 'file_preview.directory.description',
    title: 'file_preview.directory.title'
  },
  invalid_path: {
    description: 'file_preview.invalid_path.description',
    title: 'file_preview.invalid_path.title'
  },
  load_error: {
    description: 'file_preview.load_error.description',
    title: 'file_preview.load_error.title'
  },
  unavailable: {
    description: 'file_preview.unavailable.description',
    title: 'file_preview.unavailable.title'
  },
  unsupported: {
    description: 'file_preview.unsupported.description',
    title: 'file_preview.unsupported.title'
  }
} as const satisfies Record<FilePreviewStateKind, { description: string; title: string }>

interface FilePreviewStateProps {
  kind: FilePreviewStateKind
  filePath?: AbsoluteFilePath
  origin?: FileEntryOrigin
  error?: unknown
}

function FilePreviewState({ kind, filePath, origin, error }: FilePreviewStateProps) {
  const { t } = useTranslation()
  const Icon =
    kind === 'unsupported'
      ? FileQuestion
      : kind === 'directory'
        ? FolderOpen
        : kind === 'invalid_path'
          ? FileX2
          : FileWarning
  const keys = FILE_PREVIEW_STATE_KEYS[kind]
  const descriptionKey =
    kind === 'unavailable' && origin === 'internal' ? 'file_preview.unavailable.internal_description' : keys.description
  const description = t(descriptionKey)
  // Only the "unsupported" state can fall back to an external open: the path is
  // already validated (unlike invalid_path) and points at a real file we simply
  // cannot render inline. `safeOpen` enforces the unsafe-extension policy.
  const openablePath = kind === 'unsupported' ? filePath : undefined
  const handleOpenWithDefaultApp = () => {
    if (!openablePath) return
    void safeOpen(createFilePathHandle(openablePath)).catch(() => toast.error(t('file_preview.open_error')))
  }

  return (
    <FilePreviewLayout.Frame>
      <FilePreviewLayout.Content>
        <EmptyState
          icon={Icon}
          title={t(keys.title)}
          description={description}
          className="h-full"
          actionLabel={openablePath ? t('file_preview.unsupported.action') : undefined}
          onAction={openablePath ? handleOpenWithDefaultApp : undefined}
          detail={
            error != null && (kind === 'load_error' || kind === 'unavailable') ? (
              <ErrorDetailAction
                error={error}
                message={description}
                source="file.preview"
                operation={kind === 'load_error' ? 'file.preview.render' : 'file.preview.load'}
              />
            ) : undefined
          }
        />
      </FilePreviewLayout.Content>
    </FilePreviewLayout.Frame>
  )
}

function FilePreviewLoading() {
  const { t } = useTranslation()

  return (
    <FilePreviewLayout.Frame>
      <FilePreviewLayout.Content>
        <div className="flex h-full items-center justify-center gap-2 text-sm text-muted-foreground">
          <LoaderCircle className="size-4 animate-spin" aria-hidden />
          <span>{t('file_preview.loading')}</span>
        </div>
      </FilePreviewLayout.Content>
    </FilePreviewLayout.Frame>
  )
}

function PluginErrorFallback({ error }: FallbackProps) {
  return <FilePreviewState kind="load_error" error={error} />
}

interface FilePreviewPluginRendererProps {
  location?: FileLocation
  fileName: string
  filePath: AbsoluteFilePath
  metadata: FilePreviewFileMetadata
  metadataRequest?: FilePreviewMetadataRequest
  onSelectionReference?: FilePreviewPluginProps['onSelectionReference']
  onLineComment?: FilePreviewPluginProps['onLineComment']
  committedComments?: FilePreviewPluginProps['committedComments']
  onRemoveCommittedComment?: FilePreviewPluginProps['onRemoveCommittedComment']
  plugin: { descriptor: FilePreviewPlugin; component: ComponentType<FilePreviewPluginProps> }
  refreshKey: number
  type: FilePreviewType
}

interface PreloadedFilePreviewPlugin {
  descriptor: FilePreviewPlugin
  modulePromise: ReturnType<FilePreviewPlugin['load']>
}

function preloadFilePreviewPlugin(descriptor: FilePreviewPlugin): PreloadedFilePreviewPlugin {
  const modulePromise = Promise.resolve().then(() => descriptor.load())
  // Metadata may reject the candidate before its module settles.
  void modulePromise.catch(() => {})
  return { descriptor, modulePromise }
}

function FilePreviewPluginRenderer({
  fileName,
  filePath,
  metadata,
  metadataRequest,
  onSelectionReference,
  onLineComment,
  committedComments,
  onRemoveCommittedComment,
  location,
  plugin,
  refreshKey,
  type
}: FilePreviewPluginRendererProps) {
  const PluginPreview = plugin.component

  return (
    <ErrorBoundary
      key={`${plugin.descriptor.id}:${filePath}`}
      resetKeys={[refreshKey]}
      FallbackComponent={PluginErrorFallback}
      onError={(error, info) =>
        logger.error(`Failed to render file preview plugin: ${plugin.descriptor.id}`, error, {
          componentStack: info.componentStack,
          operation: 'react.render',
          failure: { source: 'application', kind: 'defect', reason: 'render_failed', outcome: 'failed' }
        })
      }>
      <PluginPreview
        filePath={filePath}
        fileName={fileName}
        metadata={metadata}
        metadataRequest={metadataRequest}
        onSelectionReference={onSelectionReference}
        onLineComment={onLineComment}
        committedComments={committedComments}
        onRemoveCommittedComment={onRemoveCommittedComment}
        location={location}
        refreshKey={refreshKey}
        type={type}
      />
    </ErrorBoundary>
  )
}

export interface FilePreviewProps {
  onLoadStateChange?: (state: { refreshKey: number; status: 'loading' | 'ready' | 'error' }) => void
  location?: FileLocation
  filePath: AbsoluteFilePath
  header?: ReactNode
  origin?: FileEntryOrigin
  refreshKey?: number
  type?: FilePreviewType
  /** See {@link FilePreviewPluginProps.onSelectionReference}; callbacks from obsolete metadata are ignored. */
  onSelectionReference?: FilePreviewPluginProps['onSelectionReference']
  onLineComment?: FilePreviewPluginProps['onLineComment']
  committedComments?: FilePreviewPluginProps['committedComments']
  onRemoveCommittedComment?: FilePreviewPluginProps['onRemoveCommittedComment']
}

interface NormalizedFilePreviewTarget {
  fileName: string
  filePath: AbsoluteFilePath
}

type FilePreviewResolution =
  | { requestKey: string; status: 'directory' }
  | { requestKey: string; status: 'loading' }
  | { error?: unknown; requestKey: string; status: 'unavailable' }
  | { error?: unknown; requestKey: string; status: 'load_error' }
  | {
      file: NormalizedFilePreviewTarget
      metadata: FilePreviewFileMetadata
      metadataPromise: ReturnType<FilePreviewMetadataRequest>
      plugin: FilePreviewPluginRendererProps['plugin'] | null
      requestKey: string
      status: 'ready'
    }

export function FilePreview({
  filePath,
  header,
  origin,
  refreshKey = 0,
  type = 'file',
  onSelectionReference,
  onLineComment,
  committedComments,
  onRemoveCommittedComment,
  onLoadStateChange,
  location
}: FilePreviewProps) {
  const file = useMemo(() => {
    try {
      const normalizedPath = normalizeFilePreviewPath(filePath)
      return { fileName: getFilePreviewFileName(normalizedPath), filePath: normalizedPath }
    } catch {
      return null
    }
  }, [filePath])
  const observation = useFileObservation(file?.filePath)
  const { t } = useTranslation()
  const waitForObservation = observation.whenReady
  const sourceRevision = `${refreshKey}:${observation.version}`
  const pluginGeneration = useRef({ sourceRevision, value: refreshKey })
  if (pluginGeneration.current.sourceRevision !== sourceRevision) {
    pluginGeneration.current = { sourceRevision, value: pluginGeneration.current.value + 1 }
  }
  const metadataRequest = useMemo(() => {
    if (!file) return null
    let promise: ReturnType<FilePreviewMetadataRequest> | undefined
    let current: symbol | undefined
    return {
      key: `${file.filePath}\0${sourceRevision}`,
      start() {
        const generation = Symbol()
        current = generation
        promise = waitForObservation()
          .catch(() => {})
          .then(() => {
            if (current !== generation) throw new Error('Preview metadata request superseded')
            return ipcApi.request('file.get_metadata', createFilePathHandle(file.filePath))
          })
        // The host and retained source attach in passive effects, after this layout effect.
        void promise.catch(() => {})
        return promise
      },
      stop() {
        current = undefined
      },
      read() {
        if (!promise) throw new Error('Preview metadata request has not started')
        return promise
      }
    }
  }, [file, sourceRevision, waitForObservation])
  const requestKey = metadataRequest?.key ?? ''
  const [resolution, setResolution] = useState<FilePreviewResolution>({ requestKey: '', status: 'loading' })
  useEffect(() => {
    onLoadStateChange?.({
      refreshKey,
      status: !file
        ? 'error'
        : resolution.requestKey !== requestKey || resolution.status === 'loading'
          ? 'loading'
          : resolution.status === 'unavailable' || resolution.status === 'load_error'
            ? 'error'
            : 'ready'
    })
  }, [file, onLoadStateChange, refreshKey, requestKey, resolution])
  const selectionRequestRef = useRef<ReturnType<FilePreviewMetadataRequest> | null>(null)
  useLayoutEffect(() => {
    selectionRequestRef.current = metadataRequest?.start() ?? null
    return () => {
      selectionRequestRef.current = null
      metadataRequest?.stop()
    }
  }, [metadataRequest])
  const reportSelection = useCallback<NonNullable<FilePreviewPluginProps['onSelectionReference']>>(
    (reference) => {
      // A retained plugin can finish an old selection while new metadata is pending.
      // Only the resolution belonging to the current request may publish results.
      if (resolution.status === 'ready' && selectionRequestRef.current === resolution.metadataPromise) {
        onSelectionReference?.(reference)
      }
    },
    [onSelectionReference, resolution]
  )

  useEffect(() => {
    if (!file || !metadataRequest) return

    let cancelled = false

    void (async () => {
      try {
        const metadataPromise = metadataRequest.read()
        const candidateDescriptor = resolveExtensionPlugin(file.filePath, filePreviewRegistry)
        const candidatePlugin = candidateDescriptor ? preloadFilePreviewPlugin(candidateDescriptor) : null
        const metadata = await metadataPromise
        if (cancelled) return

        if (!metadata) {
          setResolution({ requestKey, status: 'unavailable' })
          return
        }

        if (metadata.kind === 'directory') {
          setResolution({ requestKey, status: 'directory' })
          return
        }

        let plugin = candidatePlugin
        if (!plugin || TEXT_CONTENT_PLUGIN_IDS.has(plugin.descriptor.id)) {
          const isText = metadata.type === 'text'

          if (!plugin && isText) {
            plugin = preloadFilePreviewPlugin(textFilePreviewPlugin)
          } else if (plugin && !isText) {
            plugin = null
          }
        }

        let moduleError: unknown
        const module = plugin
          ? await plugin.modulePromise.catch((error: unknown) => {
              moduleError = error
              logger.error(
                `Failed to load file preview plugin: ${plugin.descriptor.id}`,
                error instanceof Error ? error : new Error(String(error))
              )
              return null
            })
          : null
        if (cancelled) return
        if (plugin && !module) {
          setResolution({ error: moduleError, requestKey, status: 'load_error' })
          return
        }
        setResolution({
          file,
          metadata,
          metadataPromise,
          requestKey,
          status: 'ready',
          plugin: plugin && module ? { descriptor: plugin.descriptor, component: module.default } : null
        })
      } catch (error) {
        if (!cancelled) setResolution({ error, requestKey, status: 'unavailable' })
      }
    })()

    return () => {
      cancelled = true
    }
  }, [file, metadataRequest, requestKey])

  let preview: ReactNode

  if (!file) {
    preview = <FilePreviewState kind="invalid_path" />
  } else if (
    resolution.status === 'loading' ||
    (resolution.requestKey !== requestKey &&
      !(resolution.status === 'ready' && resolution.file.filePath === file.filePath))
  ) {
    preview = <FilePreviewLoading />
  } else if (resolution.status === 'directory') {
    preview = <FilePreviewState kind="directory" />
  } else if (resolution.status === 'unavailable') {
    preview = <FilePreviewState kind="unavailable" origin={origin} error={resolution.error} />
  } else if (resolution.status === 'load_error') {
    preview = <FilePreviewState kind="load_error" error={resolution.error} />
  } else if (resolution.plugin) {
    preview = (
      <FilePreviewPluginRenderer
        {...resolution.file}
        metadata={resolution.metadata}
        metadataRequest={metadataRequest?.read}
        onSelectionReference={onSelectionReference ? reportSelection : undefined}
        onLineComment={onLineComment}
        committedComments={committedComments}
        onRemoveCommittedComment={onRemoveCommittedComment}
        location={location}
        plugin={resolution.plugin}
        refreshKey={pluginGeneration.current.value}
        type={type}
      />
    )
  } else {
    preview = <FilePreviewState kind="unsupported" filePath={resolution.file.filePath} />
  }

  return (
    <FilePreviewLayout.Shell header={header}>
      {observation.coverage === 'unavailable' && (
        <div
          role="status"
          className="shrink-0 border-b border-warning-border bg-warning-subtle px-3 py-2 text-xs text-warning-subtle-foreground">
          {t('file_preview.observation_unavailable')}
        </div>
      )}
      {preview}
    </FilePreviewLayout.Shell>
  )
}
