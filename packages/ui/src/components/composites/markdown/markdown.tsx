/**
 * Static markdown renderer.
 *
 * - Streamdown `mode="static"` — no incomplete-markdown repair, no animation
 *   plugin in the rehype pipeline, no streaming caret.
 * - Use for paste-once content where the source string is final at render
 *   time (release notes, system messages, settings descriptions, etc.).
 * - For chat assistant output that grows token-by-token, use `StreamingMarkdown`.
 */

import type { ReactElement } from 'react'
import type { Pluggable } from 'unified'

import { MarkdownCore } from './internal'
import type { Components, MarkdownLinkLabels, PluginConfig } from './types'

export interface MarkdownProps {
  /** Stable identity used as heading-ID prefix + block memoization key. */
  id: string
  /** Markdown source. */
  children: string
  /** Component overrides merged into the package defaults. */
  components?: Partial<Components>
  /** Plugin presets (code / cjk / math / mermaid). */
  plugins?: PluginConfig
  /** Extra rehype plugins appended after the core sanitize + heading-ID pipeline. */
  rehypePlugins?: Pluggable[]
  /** Extra remark plugins appended after Streamdown defaults + remarkAlert. */
  remarkPlugins?: Pluggable[]
  disallowedElements?: readonly string[]
  className?: string
  /** Override the default 'Footnotes' label for i18n. */
  footnoteLabel?: string
  /** Override the default external-link dialog labels for i18n. */
  linkLabels?: Partial<MarkdownLinkLabels>
  /** Preserve local file hrefs for a custom anchor while retaining URL hardening. */
  preserveFileLinkHrefs?: boolean
  /** Extra href schemes permitted by the caller. */
  additionalLinkProtocols?: readonly string[]
  /** Preserve relative image destinations for a custom image renderer. */
  preserveRelativeImageSrcs?: boolean
}

export function Markdown({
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
  preserveFileLinkHrefs,
  additionalLinkProtocols,
  preserveRelativeImageSrcs
}: MarkdownProps): ReactElement {
  return (
    <MarkdownCore
      id={id}
      mode="static"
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
