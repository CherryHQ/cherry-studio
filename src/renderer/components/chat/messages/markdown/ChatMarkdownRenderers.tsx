import { type ComponentProps, type JSX, type ReactNode, useMemo } from 'react'

import type { Components, ExtraProps } from '@cherrystudio/ui'
import { isKnownNavigationPath, NavigateToolInline } from '@renderer/components/chat/messages/tools/NavigateTool'
import { ClickableFilePath } from '@renderer/components/chat/messages/tools/shared/ClickableFilePath'
import { useIsInsideFilePath } from '@renderer/components/chat/messages/tools/shared/FilePathAction'
import { useMarkdownCode } from '@renderer/components/markdown'
import { useFileStat } from '@renderer/hooks/useFileStat'
import { isInlineFilePath, normalizeInlineFilePath, parseInlineFileTarget } from '@renderer/utils/filePath'
import { isWin } from '@renderer/utils/platform'
import { AbsoluteFilePathSchema } from '@shared/types/file'

import { useOptionalMarkdownActions } from '../MessageListProvider'
import { useChatMarkdownRenderContext } from './ChatMarkdownRenderContext'
import CitationSup from './CitationSup'
import CodeBlock from './CodeBlock'
import Link from './Link'
import { BARE_FILE_PATH_PROPERTY } from './plugins/rehypeBareFilePaths'

type MarkdownRendererProps<Tag extends keyof JSX.IntrinsicElements> = JSX.IntrinsicElements[Tag] & ExtraProps

const STREAMING_BARE_PATH_STAT_DELAY_MS = 100

function ChatLinkRenderer(props: MarkdownRendererProps<'a'>) {
  const { citationRegistry, openFilePath } = useChatMarkdownRenderContext()
  return <Link {...props} citationRegistry={citationRegistry} openFilePath={openFilePath} />
}

function ChatCitationSupRenderer(props: MarkdownRendererProps<'sup'>) {
  const { citationRegistry } = useChatMarkdownRenderContext()
  return <CitationSup {...props} citationRegistry={citationRegistry} />
}

function getCodeFilePath({ text, language, isIncomplete }: ReturnType<typeof useMarkdownCode>) {
  if (isIncomplete || (language !== null && language !== 'text')) return null
  const path = normalizeInlineFilePath(text)
  return path && (isKnownNavigationPath(path) || isInlineFilePath(text, isWin ? 'windows' : 'posix')) ? path : null
}

function useVerifiedMarkdownFilePath(
  rawPath: string | null,
  options: { preserveWrappingPunctuation?: boolean; delayMs?: number } = {}
): boolean {
  const resolvePath = useOptionalMarkdownActions()?.resolvePath
  const preserveWrappingPunctuation = options.preserveWrappingPunctuation ?? false
  const candidatePath = useMemo(() => {
    if (!rawPath) return null
    const targetPath = parseInlineFileTarget(rawPath, { preserveWrappingPunctuation }).path
    let resolved = targetPath
    if (resolvePath) {
      try {
        resolved = resolvePath(targetPath)
      } catch {
        return null
      }
    }
    const parsed = AbsoluteFilePathSchema.safeParse(resolved)
    return parsed.success ? parsed.data : null
  }, [preserveWrappingPunctuation, rawPath, resolvePath])

  return useFileStat(candidatePath, { delayMs: options.delayMs }) != null
}

function ChatCodeRenderer(props: MarkdownRendererProps<'code'>) {
  const { blockId, inlineHtmlPreviewMode, isStreaming } = useChatMarkdownRenderContext()
  const isInsideFilePath = useIsInsideFilePath()
  const code = useMarkdownCode(props.children, props.className)

  // Keep growing fences as code until streaming completes, and avoid nesting file links.
  const path = isInsideFilePath ? null : getCodeFilePath(code)
  const isNavPath = Boolean(path && isKnownNavigationPath(path))
  const fileExists = useVerifiedMarkdownFilePath(path && !isNavPath ? code.text : null)
  if (isNavPath && path) return <NavigateToolInline input={{ path }} />
  if (path && fileExists) return <ClickableFilePath path={code.text} />

  return (
    <CodeBlock
      {...(props as ComponentProps<typeof CodeBlock>)}
      blockId={blockId}
      inlineHtmlPreviewMode={inlineHtmlPreviewMode}
      isStreaming={isStreaming}
    />
  )
}

function ChatPreRenderer({ node, children, ...props }: MarkdownRendererProps<'pre'>) {
  const child = node?.children.length === 1 ? node.children[0] : undefined
  const codeChild = child?.type === 'element' && child.tagName === 'code' ? child : undefined
  const className = codeChild?.properties.className
  const code = useMarkdownCode(children, Array.isArray(className) ? className.join(' ') : String(className ?? ''))
  const path = codeChild ? getCodeFilePath(code) : null
  const isNavPath = Boolean(path && isKnownNavigationPath(path))
  const fileExists = useVerifiedMarkdownFilePath(path && !isNavPath ? code.text : null)
  // Ordinary code and raw HTML retain the pre surface's typography, whitespace and spacing.
  if (isNavPath || (path && fileExists)) return <>{children}</>
  return (
    <pre style={{ overflow: 'visible' }} {...props}>
      {children}
    </pre>
  )
}

function VerifiedBareFilePath({ path, children }: { path: string; children?: ReactNode }) {
  const { isStreaming } = useChatMarkdownRenderContext()
  const fileExists = useVerifiedMarkdownFilePath(path, {
    preserveWrappingPunctuation: true,
    delayMs: isStreaming ? STREAMING_BARE_PATH_STAT_DELAY_MS : 0
  })
  if (fileExists) return <ClickableFilePath path={path} displayName={path} preserveWrappingPunctuation />
  return <>{children}</>
}

function ChatSpanRenderer({ node, children, ...props }: MarkdownRendererProps<'span'>) {
  const path = node?.properties?.[BARE_FILE_PATH_PROPERTY]
  if (typeof path === 'string') {
    if (isKnownNavigationPath(path)) return <NavigateToolInline input={{ path }} />
    return <VerifiedBareFilePath path={path}>{children}</VerifiedBareFilePath>
  }
  return <span {...props}>{children}</span>
}

export const CHAT_MARKDOWN_COMPONENTS = {
  a: ChatLinkRenderer,
  sup: ChatCitationSupRenderer,
  code: ChatCodeRenderer,
  pre: ChatPreRenderer,
  span: ChatSpanRenderer
} satisfies Partial<Components>
