/**
 * Shared rendering body for `<Markdown>` and `<StreamingMarkdown>`. Builds the
 * rehype pipeline and renders the incremental engine's hast output through the
 * package's React components.
 */

import type { Element } from 'hast'
import { type ReactElement, useCallback, useMemo, useRef } from 'react'
import remarkDefinitionList, { defListHastHandlers } from 'remark-definition-list'
import remarkAlert from 'remark-github-blockquote-alert'
import { remarkMark } from 'remark-mark-highlight'
import type { Pluggable } from 'unified'

import { MarkdownBlockContext } from './context'
import { defaultMarkdownRehypePlugins, defaultMarkdownRemarkPlugins } from './defaults'
import { EngineMarkdown } from './engine-markdown'
import { FootnoteLink, FootnoteSection } from './footnotes'
import { rehypeHeadingIds, rehypePrefixSvgReferences, rehypePreserveAnchorTargets } from './plugins'
import { rehypeFootnotes } from './plugins/rehype-footnotes'
import { type HardenPlugin, rehypeHardenMarkdown } from './plugins/rehype-harden-markdown'
import {
  FILE_LINK_MARKER_PROPERTY,
  rehypePrepareFileLinks,
  rehypeRestoreFileLinks
} from './plugins/rehype-preserve-file-links'
import rehypeScalableSvg from './plugins/rehype-scalable-svg'
import type { AnimateOptions, Components, MarkdownLinkLabels, PluginConfig } from './types'
import {
  createMarkdownSanitizeSchema,
  DISALLOWED_ELEMENTS,
  type MarkdownSanitizeSchema,
  SVG_ELEMENT_REGEX
} from './utils'
import { rehypeNormalizeLinkScheme } from './utils/normalize-link-scheme'

interface ResolvedDefaultRehypePlugins {
  raw: Pluggable
  sanitizeFn: Pluggable
  sanitizeSchema: MarkdownSanitizeSchema
  hardenFn: HardenPlugin
  hardenOptions: Record<string, unknown>
}

function resolveDefaultRehypePlugins(): ResolvedDefaultRehypePlugins {
  const { raw, sanitize, harden } = defaultMarkdownRehypePlugins
  return {
    raw,
    sanitizeFn: sanitize[0],
    sanitizeSchema: sanitize[1],
    hardenFn: harden[0],
    hardenOptions: harden[1]
  }
}

function isSamePluggableList(a?: readonly Pluggable[], b?: readonly Pluggable[]): boolean {
  if (a === b) return true
  if (!a || !b || a.length !== b.length) return false
  return a.every((plugin, index) => plugin === b[index])
}

function isSameComponents(a?: Partial<Components>, b?: Partial<Components>): boolean {
  if (a === b) return true
  if (!a || !b) return false
  const keys = Object.keys(a)
  if (keys.length !== Object.keys(b).length) return false
  return keys.every((key) => a[key as keyof Components] === b[key as keyof Components])
}

function useStableReference<T>(value: T | undefined, isEqual: (a: T | undefined, b: T | undefined) => boolean) {
  const ref = useRef(value)
  if (!isEqual(ref.current, value)) ref.current = value
  return ref.current
}

const defaultUrlTransform = (value: string) => value

export interface MarkdownCoreProps {
  id: string
  children: string
  /** Component overrides merged into the package defaults. */
  components?: Partial<Components>
  /** Plugin presets (code / cjk / math / mermaid). */
  plugins?: PluginConfig
  /** Caller-supplied extra rehype plugins appended after the core pipeline. */
  extraRehypePlugins?: Pluggable[]
  /** Caller-supplied extra remark plugins appended after core remark plugins. */
  extraRemarkPlugins?: Pluggable[]
  /** Kept for API compatibility; the engine currently paces updates externally. */
  animated?: AnimateOptions | false
  mode: 'static' | 'streaming'
  /** Repair half-typed markdown at the tail (only meaningful in streaming mode). */
  parseIncompleteMarkdown?: boolean
  className?: string
  disallowedElements?: readonly string[]
  /** Override the default 'Footnotes' label (for i18n). */
  footnoteLabel?: string
  /** Override the default external-link dialog labels (for i18n). */
  linkLabels?: Partial<MarkdownLinkLabels>
  /** Preserve local file hrefs for a custom anchor while retaining URL hardening for every link and image. */
  preserveFileLinkHrefs?: boolean
  additionalLinkProtocols?: readonly string[]
  preserveRelativeImageSrcs?: boolean
}

export function MarkdownCore({
  id,
  children,
  components,
  plugins,
  extraRehypePlugins,
  extraRemarkPlugins,
  animated: _animated,
  mode,
  parseIncompleteMarkdown,
  className,
  disallowedElements = DISALLOWED_ELEMENTS,
  footnoteLabel = 'Footnotes',
  linkLabels,
  preserveFileLinkHrefs = false,
  additionalLinkProtocols,
  preserveRelativeImageSrcs = false
}: MarkdownCoreProps): ReactElement {
  const hasSvgElement = useMemo(() => SVG_ELEMENT_REGEX.test(children), [children])
  const stableComponents = useStableReference(components, isSameComponents)
  const footnotePrefix = `footnote-${id}-`
  const renderedComponents = useMemo(
    () => ({ ...stableComponents, 'footnote-link': FootnoteLink, 'footnote-section': FootnoteSection }),
    [stableComponents]
  )
  const stableExtraRehypePlugins = useStableReference(extraRehypePlugins, isSamePluggableList)
  const stableExtraRemarkPlugins = useStableReference(extraRemarkPlugins, isSamePluggableList)

  const remarkPlugins = useMemo(() => {
    const list: Pluggable[] = [...defaultMarkdownRemarkPlugins, remarkDefinitionList, remarkMark, remarkAlert]
    if (stableExtraRemarkPlugins?.length) list.push(...stableExtraRemarkPlugins)
    return list
  }, [stableExtraRemarkPlugins])

  const rehypePlugins = useMemo(() => {
    const { raw, sanitizeFn, sanitizeSchema, hardenFn, hardenOptions } = resolveDefaultRehypePlugins()
    const extendedSchema = createMarkdownSanitizeSchema(sanitizeSchema, additionalLinkProtocols)
    const effectiveSchema = preserveFileLinkHrefs
      ? {
          ...extendedSchema,
          attributes: {
            ...extendedSchema.attributes,
            span: [
              ...(extendedSchema.attributes?.span ?? []),
              ...(extendedSchema.attributes?.a ?? []),
              FILE_LINK_MARKER_PROPERTY
            ]
          }
        }
      : extendedSchema
    const result: Pluggable[] = [raw, ...(preserveFileLinkHrefs ? ([rehypePrepareFileLinks] as Pluggable[]) : [])]
    result.push(
      rehypeNormalizeLinkScheme,
      [sanitizeFn, effectiveSchema] as Pluggable,
      rehypePreserveAnchorTargets as Pluggable,
      ...(hasSvgElement ? ([rehypeScalableSvg] as Pluggable[]) : []),
      [rehypePrefixSvgReferences, (effectiveSchema as { clobberPrefix?: string }).clobberPrefix] as Pluggable,
      [
        rehypeHardenMarkdown,
        {
          harden: hardenFn({ ...hardenOptions, linkBlockPolicy: 'text-only', imageBlockPolicy: 'text-only' }),
          preserveRelativeImageSrcs
        }
      ] as Pluggable,
      ...(preserveFileLinkHrefs ? ([rehypeRestoreFileLinks] as Pluggable[]) : []),
      [rehypeHeadingIds, { prefix: `heading-${id}` }] as Pluggable,
      [
        rehypeFootnotes,
        { prefix: footnotePrefix, clobberPrefix: effectiveSchema.clobberPrefix ?? 'user-content-' }
      ] as Pluggable
    )
    if (stableExtraRehypePlugins?.length) result.push(...stableExtraRehypePlugins)
    return result
  }, [
    hasSvgElement,
    id,
    footnotePrefix,
    stableExtraRehypePlugins,
    preserveFileLinkHrefs,
    preserveRelativeImageSrcs,
    additionalLinkProtocols
  ])

  const urlTransform = useCallback((value: string, key: string, _node: Element) => {
    if (key === 'src' && /^data:image\/(?:png|jpeg);/i.test(value)) return value
    return defaultUrlTransform(value)
  }, [])

  const remarkRehypeOptions = useMemo(
    () => ({
      footnoteLabel,
      clobberPrefix: footnotePrefix,
      footnoteLabelTagName: 'h4' as const,
      footnoteBackContent: '↩',
      handlers: defListHastHandlers
    }),
    [footnoteLabel, footnotePrefix]
  )

  const markdownCtx = useMemo(() => ({ content: children }), [children])

  return (
    <MarkdownBlockContext value={markdownCtx}>
      <div className={['markdown', className].filter(Boolean).join(' ')}>
        <EngineMarkdown
          components={renderedComponents}
          disallowedElements={disallowedElements}
          parseIncompleteMarkdown={mode === 'streaming' && !!parseIncompleteMarkdown}
          plugins={plugins}
          linkLabels={linkLabels}
          rehypePlugins={rehypePlugins}
          remarkPlugins={remarkPlugins}
          remarkRehypeOptions={remarkRehypeOptions}
          urlTransform={urlTransform}>
          {children}
        </EngineMarkdown>
      </div>
    </MarkdownBlockContext>
  )
}
