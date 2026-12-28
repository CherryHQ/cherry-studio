import type { ReactElement } from 'react'
import type { Pluggable } from 'unified'

import { MarkdownCore } from './internal'
import type { Components, MarkdownLinkLabels, PluginConfig } from './types'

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
  linkLabels?: Partial<MarkdownLinkLabels>
  parseIncompleteMarkdown?: boolean
  /** Preserve local file hrefs for a custom anchor while retaining URL hardening. */
  preserveFileLinkHrefs?: boolean
  /** Extra href schemes permitted by the caller. */
  additionalLinkProtocols?: readonly string[]
  /** Preserve relative image destinations for a custom image renderer. */
  preserveRelativeImageSrcs?: boolean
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
  linkLabels,
  parseIncompleteMarkdown = true,
  preserveFileLinkHrefs,
  additionalLinkProtocols,
  preserveRelativeImageSrcs
}: StreamingMarkdownProps): ReactElement {
  return (
    <MarkdownCore
      id={id}
      mode="streaming"
      parseIncompleteMarkdown={parseIncompleteMarkdown}
      components={components}
      plugins={plugins}
      extraRehypePlugins={rehypePlugins}
      extraRemarkPlugins={remarkPlugins}
      disallowedElements={disallowedElements}
      className={className}
      footnoteLabel={footnoteLabel}
      linkLabels={linkLabels}
      preserveFileLinkHrefs={preserveFileLinkHrefs}
      additionalLinkProtocols={additionalLinkProtocols}
      preserveRelativeImageSrcs={preserveRelativeImageSrcs}>
      {children}
    </MarkdownCore>
  )
}
