import FileText from 'lucide-react/dist/esm/icons/file-text'
import FileWarning from 'lucide-react/dist/esm/icons/file-warning'
import LoaderCircle from 'lucide-react/dist/esm/icons/loader-circle'
import { lazy, type ReactNode, Suspense, useCallback, useId, useLayoutEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { FilePreviewLayout } from '@cherrystudio/file-preview/react'
import { EmptyState } from '@cherrystudio/ui'
import { loggerService } from '@logger'
import { ErrorDetailAction } from '@renderer/components/ErrorDetailAction'
import { MarkdownHostProvider, StaticMarkdown } from '@renderer/components/markdown'
import type { FileLocation } from '@renderer/types/fileLocation'
import { readTextFile } from '@renderer/utils/file'
import { normalizeFilePreviewPath } from '@renderer/utils/filePreview'
import { joinPath } from '@renderer/utils/path'
import { type AbsoluteFilePath, AbsoluteFilePathSchema } from '@shared/types/file'
import { toFileUrl } from '@shared/utils/file'

import type { FilePreviewPluginProps } from '../../types'
import { useOptionalFilePreviewNavigation } from '../../useFilePreviewNavigation'
import { type MarkdownFilePreviewMode, MarkdownFilePreviewToolbar } from './MarkdownFilePreviewToolbar'

const logger = loggerService.withContext('MarkdownFilePreview')
const YAML_FRONTMATTER_PATTERN = /^(?:\uFEFF)?---[^\S\r\n]*\r?\n[\s\S]*?\r?\n(?:---|\.\.\.)[^\S\r\n]*(?:\r?\n|$)/
const FileEditor = lazy(() => import('@renderer/components/FileEditor'))

type MarkdownFileLoadState =
  | { status: 'error'; error: Error }
  | { status: 'loading' }
  | { status: 'ready'; content: string; renderVersion: number; preferSource: boolean }

// Thousands of synchronous KaTeX renders can stall the whole window. Count potential
// delimiters without parsing the document, stopping once the reader should opt in.
function hasHeavyMath(content: string): boolean {
  const delimiters = /\$+|\\(?:[()[\]]|(?:begin|end)\{)/g
  let count = 0
  while (delimiters.test(content)) {
    if (++count >= 4096) return true
  }
  return false
}

function MarkdownPreviewLoading() {
  const { t } = useTranslation()

  return (
    <div role="status" className="flex h-full items-center justify-center gap-2 text-sm text-muted-foreground">
      <LoaderCircle className="size-4 animate-spin" aria-hidden />
      <span>{t('file_preview.loading')}</span>
    </div>
  )
}

function MarkdownPreviewError({ error }: { error: Error }) {
  const { t } = useTranslation()
  const description = t('file_preview.load_error.description')

  return (
    <div role="alert" className="flex h-full flex-col">
      <EmptyState
        icon={FileWarning}
        title={t('file_preview.markdown.read_error.title')}
        description={description}
        className="min-h-0 flex-1"
        detail={
          <ErrorDetailAction error={error} message={description} source="file.preview" operation="file.preview.read" />
        }
      />
    </div>
  )
}

function MarkdownPreviewEmpty() {
  const { t } = useTranslation()

  return (
    <EmptyState
      icon={FileText}
      title={t('file_preview.markdown.empty.title')}
      description={t('file_preview.markdown.empty.description')}
      className="h-full"
    />
  )
}

interface MarkdownPreviewContentProps {
  location?: FilePreviewPluginProps['location']
  filePath: AbsoluteFilePath
  hideFrontmatter: boolean
  loadState: MarkdownFileLoadState
  markdownId: string
  mode: MarkdownFilePreviewMode
}

function resolveMarkdownImageSrc(filePath: AbsoluteFilePath, src: string): string | null {
  if (!src || src.trim() !== src || /^[/?#]|^[a-z][a-z0-9+.-]*:|[\\\p{Cc}]|%2f|%5c/iu.test(src)) return src

  try {
    return new URL(src, toFileUrl(filePath)).href
  } catch {
    return null
  }
}

function resolveMarkdownFileLink(workspacePath: AbsoluteFilePath, href: string | undefined): AbsoluteFilePath | null {
  const linkPath = href
  if (!linkPath) return null

  const candidate = AbsoluteFilePathSchema.safeParse(linkPath).success ? linkPath : joinPath(workspacePath, linkPath)

  try {
    return normalizeFilePreviewPath(candidate)
  } catch {
    return null
  }
}

function MarkdownPreviewContent({
  filePath,
  hideFrontmatter,
  loadState,
  markdownId,
  mode,
  location
}: MarkdownPreviewContentProps): ReactNode {
  const navigation = useOptionalFilePreviewNavigation()
  const resolveImageSrc = useCallback((src: string) => resolveMarkdownImageSrc(filePath, src), [filePath])
  const openFilePath = useCallback(
    (path: string, location?: FileLocation) => {
      if (!navigation) return
      const target = resolveMarkdownFileLink(navigation.workspacePath, path)
      if (target) return location ? navigation.openFile(target, { ...location }) : navigation.openFile(target)
    },
    [navigation]
  )

  if (loadState.status === 'loading') return <MarkdownPreviewLoading />
  if (loadState.status === 'error') return <MarkdownPreviewError error={loadState.error} />

  if (mode === 'source') {
    return (
      <div className="flex min-h-full w-full">
        <Suspense fallback={<MarkdownPreviewLoading />}>
          <FileEditor
            location={location}
            value={loadState.content}
            fileName={filePath}
            wrapLines
            readOnly
            expanded
            className="min-w-0 flex-1"
          />
        </Suspense>
      </div>
    )
  }

  const content = hideFrontmatter ? loadState.content.replace(YAML_FRONTMATTER_PATTERN, '') : loadState.content
  if (content.trim().length === 0) return <MarkdownPreviewEmpty />

  const markdown = (
    <div className="mx-auto w-full max-w-4xl px-4 pt-4">
      <StaticMarkdown id={`${markdownId}:${loadState.renderVersion}`}>{content}</StaticMarkdown>
    </div>
  )

  return (
    <MarkdownHostProvider resolveImageSrc={resolveImageSrc} openFilePath={navigation ? openFilePath : undefined}>
      {markdown}
    </MarkdownHostProvider>
  )
}

export default function MarkdownFilePreview({
  filePath,
  metadata,
  metadataRequest,
  refreshKey,
  type = 'file',
  location
}: FilePreviewPluginProps) {
  const markdownId = useId()
  const [selectedMode, setMode] = useState<MarkdownFilePreviewMode>()
  const [loadState, setLoadState] = useState<MarkdownFileLoadState>({ status: 'loading' })
  const sourceMetadata = metadataRequest ?? metadata.size
  const [previousLocation, setPreviousLocation] = useState(location)
  if (previousLocation !== location) {
    setPreviousLocation(location)
    setMode(undefined)
  }
  const preferSource = !!location || (type === 'file' && loadState.status === 'ready' && loadState.preferSource)
  const defaultMode = preferSource ? 'source' : 'preview'
  const effectiveMode = type === 'artifact' ? defaultMode : (selectedMode ?? defaultMode)

  // Layout cleanup invalidates reads before promise callbacks can beat passive cleanup.
  // Read metadata after ancestor layout setup, including Activity reconnections.
  useLayoutEffect(() => {
    let cancelled = false
    setLoadState((current) => (current.status === 'ready' ? current : { status: 'loading' }))

    void (async () => {
      try {
        const loadedMetadata =
          typeof sourceMetadata === 'function'
            ? await Promise.resolve().then(sourceMetadata)
            : { kind: 'file', size: sourceMetadata }
        if (cancelled || loadedMetadata?.kind !== 'file') return

        const content = await readTextFile(filePath, { detectEncoding: true })
        if (!cancelled) {
          // A completed read resets document-derived renderer state, including failed images.
          const preferSource = hasHeavyMath(content)
          setLoadState((current) => ({
            status: 'ready',
            content,
            preferSource,
            renderVersion: current.status === 'ready' ? current.renderVersion + 1 : 0
          }))
        }
      } catch (error) {
        if (cancelled) return
        const normalized = error instanceof Error ? error : new Error(String(error))
        logger.error(`Failed to read Markdown preview: ${filePath}`, normalized)
        setLoadState({ status: 'error', error: normalized })
      }
    })()

    return () => {
      cancelled = true
    }
  }, [filePath, sourceMetadata, refreshKey])

  return (
    <FilePreviewLayout.Frame>
      {type === 'file' ? (
        <MarkdownFilePreviewToolbar
          disabled={loadState.status !== 'ready'}
          mode={effectiveMode}
          onModeChange={setMode}
        />
      ) : null}
      <FilePreviewLayout.Content>
        <MarkdownPreviewContent
          location={location}
          filePath={filePath}
          hideFrontmatter={type === 'artifact'}
          loadState={loadState}
          markdownId={markdownId}
          mode={effectiveMode}
        />
      </FilePreviewLayout.Content>
    </FilePreviewLayout.Frame>
  )
}
