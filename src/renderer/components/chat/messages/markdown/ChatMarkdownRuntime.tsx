import { isEmpty } from 'es-toolkit/compat'
import { type FC, useCallback, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import type { Pluggable } from 'unified'

import {
  useOptionalMessageListActions,
  useOptionalMessageRenderConfig
} from '@renderer/components/chat/messages/MessageListProvider'
import { AppMarkdown, MarkdownHostProvider } from '@renderer/components/markdown'
import type { FileLocation } from '@renderer/types/fileLocation'
import { removeSvgEmptyLines } from '@renderer/utils/formats'
import { openFileTarget } from '@renderer/utils/openFileTarget'
import { isWin } from '@renderer/utils/platform'
import { AbsoluteFilePathSchema } from '@shared/types/file'
import { toFileUrl } from '@shared/utils/file'

import { useMessagePartsScopeId } from '../blocks/MessagePartsContext'
import type { ChatMarkdownProps } from './ChatMarkdown'
import { ChatMarkdownRenderProvider } from './ChatMarkdownRenderContext'
import { CHAT_MARKDOWN_COMPONENTS } from './ChatMarkdownRenderers'
import { rehypeBareFilePaths } from './plugins/rehypeBareFilePaths'
import { remarkHtmlArtifact, transformMarkdownOutsideHtmlArtifacts } from './plugins/remarkHtmlArtifact'

const HTML_ARTIFACT_REMARK_PLUGINS: Pluggable[] = [remarkHtmlArtifact]
const FILE_PATH_REHYPE_PLUGINS: Pluggable[] = [[rehypeBareFilePaths, { platform: isWin ? 'windows' : 'posix' }]]
const EMPTY_CITATION_REGISTRY = new Map()

const ChatMarkdownRuntime: FC<ChatMarkdownProps> = ({
  block,
  inlineHtmlPreviewMode,
  postProcess,
  className,
  components,
  trustedCitations,
  linkifyFilePaths = false
}) => {
  const { t } = useTranslation()
  const { mathEnableSingleDollar } = useOptionalMessageRenderConfig()
  const actions = useOptionalMessageListActions()
  const scopeMessageId = useMessagePartsScopeId()
  const isStreaming = block.status === 'streaming'
  const content =
    block.status === 'paused' && isEmpty(block.content) ? t('message.chat.completion.paused') : block.content
  const transformSource = useCallback(
    (source: string) => {
      const transform = (text: string) => {
        const cleaned = removeSvgEmptyLines(text)
        return postProcess ? postProcess(cleaned) : cleaned
      }
      return inlineHtmlPreviewMode ? transformMarkdownOutsideHtmlArtifacts(source, transform) : transform(source)
    },
    [inlineHtmlPreviewMode, postProcess]
  )

  const citationRegistry = useMemo(() => {
    if (!trustedCitations?.length) return EMPTY_CITATION_REGISTRY
    return new Map(trustedCitations.map((citation) => [citation.number, citation]))
  }, [trustedCitations])
  const mergedComponents = useMemo(
    () => (components ? { ...CHAT_MARKDOWN_COMPONENTS, ...components } : CHAT_MARKDOWN_COMPONENTS),
    [components]
  )
  const remarkPlugins = inlineHtmlPreviewMode ? HTML_ARTIFACT_REMARK_PLUGINS : undefined
  // Host file openers own path resolution; relative paths without a workspace are rejected.
  // Surfaces without a file opener retain link hardening.
  const openFilePath = useMemo(
    () =>
      actions?.openArtifactFile || actions?.openPath
        ? (path: string, location?: FileLocation) =>
            openFileTarget(
              path,
              {
                openArtifactFile: actions.openArtifactFile
                  ? (rawPath, targetLocation) =>
                      targetLocation
                        ? actions.openArtifactFile!(
                            actions.resolvePath?.(rawPath, scopeMessageId) ?? rawPath,
                            targetLocation
                          )
                        : actions.openArtifactFile!(actions.resolvePath?.(rawPath, scopeMessageId) ?? rawPath)
                  : undefined,
                openPath: actions.openPath
                  ? (rawPath) =>
                      scopeMessageId ? actions.openPath!(rawPath, scopeMessageId) : actions.openPath!(rawPath)
                  : undefined,
                isDirectory: actions.isDirectory
                  ? (rawPath) =>
                      scopeMessageId ? actions.isDirectory!(rawPath, scopeMessageId) : actions.isDirectory!(rawPath)
                  : undefined,
                onError: () => actions.notifyError?.(t('chat.input.tools.open_file_error', { path }))
              },
              location
            )
        : undefined,
    [actions, scopeMessageId, t]
  )

  const resolveImageSrc = useMemo(() => {
    const resolvePath = actions?.resolvePath
    if (!resolvePath) return undefined
    return (src: string): string | null => {
      if (!src || src.trim() !== src || /^[/?#]|^[a-z][a-z0-9+.-]*:|[\\\p{Cc}]|%2f|%5c/iu.test(src)) {
        return src
      }
      const relativePath = src.replace(/[?#].*$/, '')
      let decodedPath: string
      try {
        decodedPath = decodeURIComponent(relativePath)
      } catch {
        return null
      }
      if (
        !decodedPath ||
        decodedPath === '.' ||
        decodedPath.startsWith('/') ||
        decodedPath.endsWith('/') ||
        decodedPath.includes('\\') ||
        decodedPath.split('/').some((segment) => segment === '..')
      ) {
        return null
      }
      try {
        const parsedPath = AbsoluteFilePathSchema.safeParse(resolvePath(decodedPath))
        if (!parsedPath.success) return null
        const fragment = src.includes('#') ? src.slice(src.indexOf('#')) : ''
        return `${toFileUrl(parsedPath.data)}${fragment}`
      } catch {
        return null
      }
    }
  }, [actions?.resolvePath])

  return (
    <ChatMarkdownRenderProvider
      blockId={block.id}
      citationRegistry={citationRegistry}
      inlineHtmlPreviewMode={inlineHtmlPreviewMode}
      isStreaming={isStreaming}
      openFilePath={openFilePath}>
      <MarkdownHostProvider
        openFilePath={openFilePath}
        resolveImageSrc={resolveImageSrc}
        openExternalUrl={actions?.openExternalUrl}
        copyRichContent={actions?.copyRichContent}
        exportTableAsExcel={actions?.exportTableAsExcel}
        notifySuccess={actions?.notifySuccess}
        notifyError={actions?.notifyError}>
        <AppMarkdown
          id={block.id}
          isStreaming={isStreaming}
          singleDollarMath={mathEnableSingleDollar}
          components={mergedComponents}
          remarkPlugins={remarkPlugins}
          rehypePlugins={linkifyFilePaths ? FILE_PATH_REHYPE_PLUGINS : undefined}
          className={className}
          transformSource={transformSource}>
          {content}
        </AppMarkdown>
      </MarkdownHostProvider>
    </ChatMarkdownRenderProvider>
  )
}

export default ChatMarkdownRuntime
