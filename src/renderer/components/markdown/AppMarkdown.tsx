import '@cherrystudio/ui/components/composites/markdown/styles'
import '@cherrystudio/ui/styles/paragraph-layout.css'
import '@renderer/assets/styles/vendor/katex.css'
import { use, useId, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { Components } from 'streamdown'
import type { Pluggable } from 'unified'

import {
  createCodeHighlightPlugin,
  defaultMarkdownPlugins,
  Markdown,
  StreamingMarkdown,
  withMath
} from '@cherrystudio/ui'
import { CodeStyleContext } from '@renderer/hooks/useCodeStyle'
import { codeHighlightService } from '@renderer/services/CodeHighlightService'
import { removeSvgEmptyLines } from '@renderer/utils/formats'
import { remarkLatexMath } from '@renderer/utils/remarkLatexMath'
import { streamFenceMarker } from '@renderer/utils/streamUnits'
import { EXTERNAL_LINK_PROTOCOLS } from '@shared/utils/externalUrlSafety'

import { useMarkdownComponents } from './MarkdownRenderers'
import { copyComposedParagraphs } from './paragraphCopy'
import { createLatexMarkdownBlockParser } from './parseLatexMarkdownBlocks'
import { remarkLiteralAutolinkFix } from './remarkLiteralAutolinkFix'
import { useMarkdownHost } from './useMarkdownHost'
import { MarkdownStreamingContext } from './useMarkdownStreaming'
import { ParagraphLayoutContext } from './useParagraphLayout'

export interface AppMarkdownProps {
  children: string
  /** Content identity. Changing it resets renderer state and the block parser. */
  id?: string
  isStreaming?: boolean
  singleDollarMath?: boolean
  className?: string
  components?: Partial<Components>
  remarkPlugins?: Pluggable[]
  rehypePlugins?: Pluggable[]
  /** Replaces default source cleanup when the host protects embedded content. */
  transformSource?: (source: string) => string
  paragraphLayout?: 'native' | 'justified'
}

const REMARK_PLUGINS: Pluggable[] = [remarkLiteralAutolinkFix, remarkLatexMath]

const MAX_STREAMING_TRANSFORM_LENGTH = 256 * 1024

// Supply only a transient tail. Persisted Markdown and completed messages retain the exact source.
function previewTail(source: string) {
  const header = source.endsWith('|\n')
  const marker = /(?:^|\s)\*{1,2}$/.exec(source)
  if (!header && !marker) return source

  let fence = ''
  for (const [line] of source.matchAll(/^ {0,3}[`~].*/gm)) {
    const delimiter = streamFenceMarker(line, fence)
    if (delimiter) fence = fence ? '' : delimiter
  }
  if (fence) return source
  if (marker) return source.slice(0, source.length - marker[0].trim().length)

  const start = source.lastIndexOf('\n', source.length - 2) + 1
  const row = source.slice(start, -1).trim()
  if (!row.startsWith('|') || (start > 0 && source[start - 2] !== '\n')) return source
  const columns = row.split(/(?<!\\)\|/).length - 2
  return columns > 0 ? source + '|' + '---|'.repeat(columns) : source
}

export function AppMarkdown(props: AppMarkdownProps) {
  const generatedId = useId()
  const id = props.id ?? generatedId
  return <MarkdownContent key={id} {...props} id={id} />
}

function MarkdownContent({
  children,
  id,
  isStreaming = false,
  singleDollarMath = true,
  className,
  components,
  remarkPlugins,
  rehypePlugins,
  transformSource = removeSvgEmptyLines,
  paragraphLayout = 'native'
}: AppMarkdownProps & { id: string }) {
  const { t } = useTranslation()
  const { openFilePath, resolveImageSrc } = useMarkdownHost()
  const [hasStreamed, setHasStreamed] = useState(isStreaming)
  if (isStreaming && !hasStreamed) setHasStreamed(true)

  const parseMarkdownBlocks = useMemo(createLatexMarkdownBlockParser, [])
  const codeStyle = use(CodeStyleContext)
  const code = useMemo(
    () => createCodeHighlightPlugin({ execute: codeHighlightService.highlightSnapshot, themes: codeStyle?.codeThemes }),
    [codeStyle?.codeThemes]
  )
  const plugins = useMemo(
    () => ({ ...defaultMarkdownPlugins, code, math: withMath({ singleDollar: singleDollarMath }) }),
    [singleDollarMath, code]
  )
  const content = useMemo(() => {
    if (isStreaming && children.length > MAX_STREAMING_TRANSFORM_LENGTH) return children
    const source = transformSource(children)
    return isStreaming ? previewTail(source) : source
  }, [children, isStreaming, transformSource])
  const resolvedRemarkPlugins = useMemo(
    () => (remarkPlugins ? [...REMARK_PLUGINS, ...remarkPlugins] : REMARK_PLUGINS),
    [remarkPlugins]
  )
  const markdownComponents = useMarkdownComponents({ components, hasStyleElement: /<style\b[^>]*>/i.test(content) })
  const commonProps = {
    additionalLinkProtocols: EXTERNAL_LINK_PROTOCOLS,
    id,
    plugins,
    components: markdownComponents,
    remarkPlugins: resolvedRemarkPlugins,
    rehypePlugins,
    className,
    footnoteLabel: t('common.footnotes'),
    preserveFileLinkHrefs: Boolean(openFilePath)
  }

  const markdown = (
    <MarkdownStreamingContext value={isStreaming}>
      {hasStreamed || isStreaming ? (
        <StreamingMarkdown
          {...commonProps}
          preserveRelativeImageSrcs={Boolean(resolveImageSrc)}
          animated={false}
          parseIncompleteMarkdown={isStreaming}
          parseMarkdownIntoBlocksFn={parseMarkdownBlocks}>
          {content}
        </StreamingMarkdown>
      ) : (
        <Markdown {...commonProps} preserveRelativeImageSrcs={Boolean(resolveImageSrc)}>
          {content}
        </Markdown>
      )}
    </MarkdownStreamingContext>
  )
  return paragraphLayout === 'justified' ? (
    <ParagraphLayoutContext value={!isStreaming}>
      <div className="contents" onCopy={copyComposedParagraphs}>
        {markdown}
      </div>
    </ParagraphLayoutContext>
  ) : (
    markdown
  )
}
