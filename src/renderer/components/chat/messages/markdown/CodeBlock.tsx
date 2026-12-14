import type { Node } from 'mdast'
import React, { memo, type ReactNode, useCallback, useMemo } from 'react'

import { GEN_UI_FENCE_LANGUAGE } from '@cherrystudio/gen-ui-protocol'
import { useMarkdownBlockContext } from '@cherrystudio/ui'
import { MessageHtmlArtifact } from '@renderer/components/chat/messages/blocks/MessageHtmlArtifact'
import { MessageGenUiFence } from '@renderer/components/chat/messages/tools/genUi/MessageGenUiFence'
import { CodeBlockView } from '@renderer/components/CodeBlockView/CodeBlockView'
import { MAX_COLLAPSED_CODE_HEIGHT } from '@renderer/components/CodeBlockView/constants'
import HtmlArtifactsCard from '@renderer/components/CodeBlockView/HtmlArtifactsCard'
import { INLINE_CODE_CLASS, useMarkdownCode } from '@renderer/components/markdown'
import { getCodeBlockId } from '@renderer/utils/markdownLight'

import { useOptionalMessageListActions, useOptionalMessageRenderConfig } from '../MessageListProvider'
import type { InlineHtmlPreviewMode } from './ChatMarkdown'
import { classifyHtmlArtifactSource } from './plugins/remarkHtmlArtifact'

interface Props {
  /**
   * Strings for fences and non-animated content; animate-span elements for
   * streamed inline code — and they persist post-settle (streamdown#570).
   */
  children?: ReactNode
  className?: string
  sourceFormat?: 'hast' | 'raw'
  inlineHtmlPreviewMode?: InlineHtmlPreviewMode
  node?: Omit<Node, 'type'>
  blockId: string // Message block id
  isStreaming?: boolean
  [key: string]: any
}

const mergeClassNames = (...classNames: Array<string | undefined>) => classNames.filter(Boolean).join(' ')

const CodeBlock: React.FC<Props> = ({
  children: rawChildren,
  className,
  sourceFormat,
  inlineHtmlPreviewMode,
  node,
  blockId,
  isStreaming = false
}) => {
  const children = rawChildren ?? ''
  const { text, language, isIncomplete } = useMarkdownCode(children, className, sourceFormat)
  const { codeFancyBlock } = useOptionalMessageRenderConfig()
  const blockIndex = useMarkdownBlockContext()?.index

  // 代码块 id
  const id = useMemo(() => getCodeBlockId(node?.position?.start), [node?.position?.start])

  const actions = useOptionalMessageListActions()
  const canSaveCodeBlock = !!id && !!actions?.saveCodeBlock

  const handleSave = useCallback(
    (newContent: string) => {
      if (id != null) {
        void actions?.saveCodeBlock?.({
          msgBlockId: blockId,
          originalContent: text,
          newContent
        })
      }
    },
    [actions, blockId, id, text]
  )

  if (language !== null) {
    if (language.toLowerCase() === GEN_UI_FENCE_LANGUAGE && id !== null) {
      return (
        <MessageGenUiFence
          text={text}
          language={language}
          // Streamdown only flags an unclosed fence while it animates, which long replies skip; once the
          // reply ends, a fence left unclosed reads as complete and can fall back to code.
          open={isStreaming}
          // Positions restart in each Markdown block, so the block index keeps two fences apart.
          fenceId={`${blockId}:${blockIndex ?? 0}:${id}`}
        />
      )
    }

    // Fancy code block
    if (codeFancyBlock) {
      if (language.toLowerCase() === 'html') {
        const isHtmlArtifactStreaming = inlineHtmlPreviewMode === 'generating' || isStreaming || isIncomplete
        // The single classification for the whole artifact pipeline: it picks the streaming
        // surface here and travels down as `kind` to decide the safety gate once complete.
        const htmlKind = classifyHtmlArtifactSource(text)

        if (inlineHtmlPreviewMode) {
          // Too short to classify yet — render nothing rather than pick a surface we would
          // have to swap out a few characters later.
          if (isHtmlArtifactStreaming && htmlKind === undefined) return null

          if (isHtmlArtifactStreaming && htmlKind === 'document') {
            return (
              <CodeBlockView
                language={language}
                editable={false}
                isStreaming={isHtmlArtifactStreaming}
                maxHeight={MAX_COLLAPSED_CODE_HEIGHT}
                showToolbar={false}>
                {text}
              </CodeBlockView>
            )
          }

          return (
            <MessageHtmlArtifact
              artifactId={`${blockId}:${id}`}
              html={text}
              onSave={handleSave}
              editable={canSaveCodeBlock}
              kind={htmlKind ?? 'fragment'}
              isStreaming={isHtmlArtifactStreaming}
            />
          )
        }

        return (
          <HtmlArtifactsCard
            html={text}
            onSave={handleSave}
            editable={canSaveCodeBlock}
            isStreaming={isHtmlArtifactStreaming}
          />
        )
      }
    }

    return (
      <CodeBlockView
        language={language}
        onSave={handleSave}
        editable={canSaveCodeBlock}
        isStreaming={isStreaming || isIncomplete}>
        {text}
      </CodeBlockView>
    )
  }

  return <code className={mergeClassNames(className, INLINE_CODE_CLASS)}>{children}</code>
}

export default memo(CodeBlock)
