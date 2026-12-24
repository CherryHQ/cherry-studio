/**
 * Shared rendering body for `<Markdown>` and `<StreamingMarkdown>`. Builds
 * the rehype pipeline (defaultRehypePlugins → extended sanitize schema →
 * conditional SVG scaling → SVG ID prefixing → harden → heading IDs →
 * caller-supplied `extraRehypePlugins`) and hands `children`
 * to Streamdown verbatim. Any pre-processing (LaTeX bracket conversion,
 * SVG cleanup, citation tag injection) is the caller's responsibility —
 * the package stays provider-agnostic.
 */

import { type ComponentType, type ReactElement, useCallback, useMemo, useRef } from 'react'
import remarkDefinitionList, { defListHastHandlers } from 'remark-definition-list'
import remarkAlert from 'remark-github-blockquote-alert'
import { remarkMark } from 'remark-mark-highlight'
import {
  type AnimateOptions,
  Block,
  type BlockProps,
  type Components,
  defaultRehypePlugins,
  defaultRemarkPlugins,
  defaultUrlTransform,
  type PluginConfig,
  Streamdown
} from 'streamdown'
import type { Pluggable } from 'unified'

import { MarkdownBlockContext } from './context'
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
import {
  createMarkdownSanitizeSchema,
  DISALLOWED_ELEMENTS,
  type MarkdownSanitizeSchema,
  SVG_ELEMENT_REGEX
} from './utils'
import { rehypeNormalizeLinkScheme } from './utils/normalize-link-scheme'

const STREAMDOWN_DEFAULT_REMARK_PLUGINS = Object.entries(defaultRemarkPlugins).map(([name, plugin]) => {
  if (name !== 'gfm' || !Array.isArray(plugin)) return plugin

  // Keep GFM extensions while treating single tildes as literal chat text.
  const [gfmPlugin, options] = plugin
  return [gfmPlugin, { ...(options as Record<string, unknown>), singleTilde: false }] as Pluggable
})

function MarkdownBlock({ content, ...props }: BlockProps): ReactElement {
  const markdownCtx = useMemo(() => ({ content }), [content])

  return (
    <MarkdownBlockContext value={markdownCtx}>
      <Block content={content} {...props} />
    </MarkdownBlockContext>
  )
}

interface ResolvedDefaultRehypePlugins {
  raw: Pluggable
  sanitizeFn: Pluggable
  sanitizeSchema: MarkdownSanitizeSchema
  hardenFn: HardenPlugin
  hardenOptions: Record<string, unknown>
}

function resolveDefaultRehypePlugins(): ResolvedDefaultRehypePlugins {
  const plugins = defaultRehypePlugins as Partial<Record<string, unknown>>
  const sanitize = plugins.sanitize
  const harden = plugins.harden

  if (!plugins.raw || !harden || !Array.isArray(sanitize) || sanitize.length < 2) {
    throw new Error('Unexpected Streamdown defaultRehypePlugins shape')
  }

  // Streamdown ships `harden` as [plugin, options]; tolerate a bare plugin so a minor
  // upstream release cannot turn this into a render-time throw.
  const [hardenFn, hardenOptions] = Array.isArray(harden) ? harden : [harden, undefined]

  return {
    raw: plugins.raw as Pluggable,
    sanitizeFn: sanitize[0] as Pluggable,
    sanitizeSchema: sanitize[1] as MarkdownSanitizeSchema,
    hardenFn: hardenFn as HardenPlugin,
    hardenOptions: (hardenOptions ?? {}) as Record<string, unknown>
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

// A new-but-equal identity must not rebuild the plugin lists: Streamdown
// memoizes blocks on those references, so churn re-parses every block tick.
function useStableReference<T>(value: T | undefined, isEqual: (a: T | undefined, b: T | undefined) => boolean) {
  const ref = useRef(value)
  if (!isEqual(ref.current, value)) ref.current = value
  return ref.current
}

export interface MarkdownCoreProps {
  id: string
  children: string
  /** Component overrides merged into Streamdown defaults at the call site. */
  components?: Partial<Components>
  /** Streamdown plugin presets (code / cjk / math / mermaid). */
  plugins?: PluginConfig
  /** Caller-supplied extra rehype plugins appended after the core pipeline. */
  extraRehypePlugins?: Pluggable[]
  /** Caller-supplied extra remark plugins appended after Streamdown defaults + remarkAlert. */
  extraRemarkPlugins?: Pluggable[]
  /** Animation config forwarded to Streamdown's built-in `animated` prop. */
  animated?: AnimateOptions | false
  mode: 'static' | 'streaming'
  /** Repair half-typed markdown at the tail (only meaningful in streaming mode). */
  parseIncompleteMarkdown?: boolean
  BlockComponent?: ComponentType<BlockProps>
  parseMarkdownIntoBlocksFn?: (source: string) => string[]
  incrementalEngine?: boolean
  className?: string
  disallowedElements?: readonly string[]
  /** Override the default 'Footnotes' label (for i18n). */
  footnoteLabel?: string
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
  animated,
  mode,
  parseIncompleteMarkdown,
  BlockComponent = MarkdownBlock,
  parseMarkdownIntoBlocksFn,
  incrementalEngine = false,
  className,
  disallowedElements = DISALLOWED_ELEMENTS,
  footnoteLabel = 'Footnotes',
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
    const list: Pluggable[] = [
      ...STREAMDOWN_DEFAULT_REMARK_PLUGINS,
      remarkDefinitionList as Pluggable,
      remarkMark as Pluggable,
      remarkAlert as Pluggable
    ]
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
      // Sanitize compares protocols case-sensitively, but URI schemes are case-insensitive.
      // Normalize schemes instead of expanding the allow-list.
      rehypeNormalizeLinkScheme,
      [sanitizeFn, effectiveSchema] as Pluggable,
      rehypePreserveAnchorTargets as Pluggable,
      ...(hasSvgElement ? ([rehypeScalableSvg] as Pluggable[]) : []),
      [rehypePrefixSvgReferences, (effectiveSchema as { clobberPrefix?: string }).clobberPrefix] as Pluggable,
      // Harden runs after sanitize, so every URL it rejects was already stripped or vetted there.
      // Keep the author's text/alt instead of defacing it with harden's "[blocked]" placeholders.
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

  const urlTransform = useCallback((value: string, key: string, node: Parameters<typeof defaultUrlTransform>[2]) => {
    if (key === 'src' && /^data:image\/(?:png|jpeg);/i.test(value)) return value
    return defaultUrlTransform(value, key, node)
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
        {mode === 'streaming' && incrementalEngine ? (
          <EngineMarkdown
            components={renderedComponents}
            disallowedElements={disallowedElements}
            parseIncompleteMarkdown={parseIncompleteMarkdown}
            plugins={plugins}
            rehypePlugins={rehypePlugins}
            remarkPlugins={remarkPlugins}
            remarkRehypeOptions={remarkRehypeOptions}
            urlTransform={urlTransform}>
            {children}
          </EngineMarkdown>
        ) : (
          <Streamdown
            BlockComponent={BlockComponent}
            codeBlockMaxHeight={0}
            tableMaxHeight={0}
            mode={mode}
            plugins={plugins}
            rehypePlugins={rehypePlugins}
            remarkPlugins={remarkPlugins}
            components={renderedComponents}
            disallowedElements={disallowedElements}
            urlTransform={urlTransform}
            parseIncompleteMarkdown={parseIncompleteMarkdown}
            parseMarkdownIntoBlocksFn={parseMarkdownIntoBlocksFn}
            normalizeHtmlIndentation
            remarkRehypeOptions={remarkRehypeOptions}
            animated={animated || undefined}
            // Streamdown also uses this flag to mark the last fence incomplete, independently of animated spans.
            isAnimating={mode === 'streaming' && !!parseIncompleteMarkdown}>
            {children}
          </Streamdown>
        )}
      </div>
    </MarkdownBlockContext>
  )
}
