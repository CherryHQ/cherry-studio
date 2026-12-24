import { type ComponentType, type ReactElement, useMemo } from 'react'
import type { AnimateOptions, BlockProps, Components, PluginConfig } from 'streamdown'
import type { Pluggable } from 'unified'

import { MarkdownCore } from './internal'

export interface StreamingMarkdownProps {
  /** Stable identity used as heading-ID prefix. */
  id: string
  /** Markdown source (the streaming tail). */
  children: string
  components?: Partial<Components>
  plugins?: PluginConfig
  rehypePlugins?: Pluggable[]
  remarkPlugins?: Pluggable[]
  disallowedElements?: readonly string[]
  className?: string
  footnoteLabel?: string
  animated?: false | AnimateOptions
  parseIncompleteMarkdown?: boolean
  /** Override block rendering and provide the block source context for custom controls. */
  BlockComponent?: ComponentType<BlockProps>
  /** Keep custom syntax intact when splitting the stream into renderable blocks. */
  parseMarkdownIntoBlocksFn?: (source: string) => string[]
  incrementalEngine?: boolean
  /** Preserve local file hrefs for a custom anchor while retaining URL hardening. */
  preserveFileLinkHrefs?: boolean
  /** Extra href schemes permitted by the caller. */
  additionalLinkProtocols?: readonly string[]
  /** Preserve relative image destinations for a custom image renderer. */
  preserveRelativeImageSrcs?: boolean
}

const DEFAULT_ANIMATED: AnimateOptions = {
  animation: 'fadeIn',
  duration: 250,
  easing: 'ease-out',
  // Per-word delays can hide a long paragraph after later blocks are already visible.
  stagger: 0
}

export function StreamingMarkdown({
  id,
  children,
  components,
  plugins,
  rehypePlugins,
  remarkPlugins,
  disallowedElements,
  className,
  footnoteLabel,
  animated,
  parseIncompleteMarkdown = true,
  BlockComponent,
  parseMarkdownIntoBlocksFn,
  incrementalEngine,
  preserveFileLinkHrefs,
  additionalLinkProtocols,
  preserveRelativeImageSrcs
}: StreamingMarkdownProps): ReactElement {
  // Stable reference so Streamdown's internal memo on JSON.stringify(animated)
  // sees the same identity across renders.
  const resolvedAnimated = useMemo<AnimateOptions | false>(
    () => (animated === false ? false : (animated ?? DEFAULT_ANIMATED)),
    [animated]
  )

  return (
    <MarkdownCore
      id={id}
      mode="streaming"
      BlockComponent={BlockComponent}
      parseIncompleteMarkdown={parseIncompleteMarkdown}
      parseMarkdownIntoBlocksFn={parseMarkdownIntoBlocksFn}
      incrementalEngine={incrementalEngine}
      components={components}
      plugins={plugins}
      extraRehypePlugins={rehypePlugins}
      extraRemarkPlugins={remarkPlugins}
      animated={resolvedAnimated}
      disallowedElements={disallowedElements}
      className={[
        className,
        (!resolvedAnimated || (resolvedAnimated.animation ?? 'fadeIn') === 'fadeIn') && 'markdown-fade-in'
      ]
        .filter(Boolean)
        .join(' ')}
      footnoteLabel={footnoteLabel}
      preserveFileLinkHrefs={preserveFileLinkHrefs}
      additionalLinkProtocols={additionalLinkProtocols}
      preserveRelativeImageSrcs={preserveRelativeImageSrcs}>
      {children}
    </MarkdownCore>
  )
}
