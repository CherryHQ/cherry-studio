import { omit } from 'es-toolkit/compat'
import { ImageOff } from 'lucide-react'
import {
  Children,
  cloneElement,
  isValidElement,
  type CSSProperties,
  type JSX,
  type MouseEvent as ReactMouseEvent,
  type ReactElement,
  type ReactNode,
  useMemo,
  useState
} from 'react'
import { useTranslation } from 'react-i18next'
import type { Components, ExtraProps } from 'streamdown'

import {
  JustifiedParagraph,
  ParagraphAtomic,
  ParagraphText
} from '@cherrystudio/ui/components/composites/justified-paragraph'
import { loggerService } from '@logger'
import { CodeBlockView } from '@renderer/components/CodeBlockView/CodeBlockView'
import Favicon from '@renderer/components/icons/FallbackFavicon'
import ImageViewer, { type ImageViewerProps } from '@renderer/components/ImageViewer'
import MarkdownShadowDomRenderer from '@renderer/components/MarkdownShadowDomRenderer'
import { parseFileLinkTarget } from '@renderer/utils/filePath'
import { cn } from '@renderer/utils/style'
import { isSafeExternalUrl } from '@shared/utils/externalUrlSafety'

import MarkdownHyperlink from './MarkdownHyperlink'
import MarkdownSvgRenderer from './MarkdownSvgRenderer'
import MarkdownTable from './MarkdownTable'
import { INLINE_CODE_CLASS, useMarkdownCode } from './useMarkdownCode'
import { useMarkdownHost, type MarkdownHost } from './useMarkdownHost'
import { useMarkdownStreaming } from './useMarkdownStreaming'
import { useParagraphLayout } from './useParagraphLayout'

const paragraphLogger = loggerService.withContext('MarkdownParagraph')
const reportParagraphError = (error: unknown) => paragraphLogger.error('Paragraph layout failed', { error })

type MarkdownRendererProps<Tag extends keyof JSX.IntrinsicElements> = JSX.IntrinsicElements[Tag] & ExtraProps

const IMAGE_STYLE: CSSProperties = { maxWidth: 500, maxHeight: 500 }
const PRE_STYLE: CSSProperties = { overflow: 'visible' }

const IMAGE_URL_PATTERN = /^https?:\/\/[^\s?#]+\.(?:avif|bmp|gif|jpe?g|png|svg|webp)(?:[?#]\S*)?$/i

const URL_SCHEME_PATTERN = /^[a-z][a-z0-9+.-]*:/i

/**
 * The pipeline rewrites a link's href but not its label: remark-rehype percent-encodes
 * non-ASCII characters and rehypeNormalizeLinkScheme lowercases the scheme. A label is the
 * same bare URL when the URL parser equates the two - parsing encodes raw non-ASCII
 * (IDN hosts included), preserves valid percent-escapes, and lowercases the scheme and
 * host - or when the label equals the href percent-decoded, which covers characters the
 * URL parser preserves verbatim but normalize-uri encodes (a stray `%`). The label is
 * never decoded: decoding it too would alias distinct spellings (a `%252F` label against
 * a `%2F` destination) and blur the labelled-link boundary.
 */
function isSameBareUrl(label: string, href: string): boolean {
  try {
    if (new URL(label).href === new URL(href).href) return true
  } catch {
    // A label the URL parser rejects can still match the decoded href below.
  }
  try {
    const lowerScheme = (value: string) => value.replace(URL_SCHEME_PATTERN, (scheme) => scheme.toLowerCase())
    return lowerScheme(label) === decodeURI(lowerScheme(href))
  } catch {
    // Malformed percent-encoding in the href.
    return false
  }
}

/**
 * Reads the text of a bare-URL link label. During animated streaming Streamdown splits the
 * label into `data-sd-animate` spans, so plain `typeof children === 'string'` misses them.
 * The attribute is the marker (surfaces may map `span` to their own component, e.g. chat's
 * ChatSpanRenderer); sanitize strips it from author-supplied markup, so only Streamdown's
 * animation output carries it. Any other element keeps the labelled-link boundary by
 * returning null.
 */
function extractBareUrlText(node: ReactNode): string | null {
  if (typeof node === 'string') return node
  if (typeof node === 'number') return String(node)
  if (Array.isArray(node)) {
    let text = ''
    for (const child of node) {
      const part = extractBareUrlText(child)
      if (part === null) return null
      text += part
    }
    return text
  }
  if (isValidElement(node)) {
    const props = node.props as { children?: ReactNode; 'data-sd-animate'?: unknown }
    if (props['data-sd-animate'] !== undefined) {
      return extractBareUrlText(props.children)
    }
  }
  return null
}

function isBareImageUrlLink(href: string | undefined, children: ReactNode): href is string {
  if (!href || !IMAGE_URL_PATTERN.test(href)) return false
  const text = extractBareUrlText(children)
  return text !== null && text !== '' && isSameBareUrl(text, href)
}

export function shouldShowMarkdownLinkFavicon(node: ExtraProps['node']): boolean {
  if (!node) return true
  if (node.children.some((child) => child.type === 'element')) return false

  const onlyChild = node.children.length === 1 ? node.children[0] : null
  return !(
    onlyChild?.type === 'text' &&
    typeof onlyChild.value === 'string' &&
    /^https?:\/\/\S+$/i.test(onlyChild.value.trim())
  )
}

export function scrollToMarkdownAnchor(event: ReactMouseEvent<HTMLAnchorElement>): void {
  event.stopPropagation()

  const href = event.currentTarget.getAttribute('href')
  if (!href?.startsWith('#')) return

  let fragment: string
  try {
    fragment = decodeURIComponent(href.slice(1))
  } catch {
    return
  }
  if (!fragment) return

  const markdown = event.currentTarget.closest('.markdown')
  const target = Array.from(markdown?.querySelectorAll<HTMLElement>('[id]') ?? []).find(
    (element) =>
      element.id === fragment || element.id === `user-content-${fragment}` || element.id.endsWith(`--${fragment}`)
  )
  if (!target) return

  event.preventDefault()
  target.scrollIntoView({ block: 'start' })
}

export function MarkdownLinkRenderer({
  openFilePath: fileOpener,
  openExternalUrl: urlOpener,
  ...props
}: MarkdownRendererProps<'a'> & Pick<MarkdownHost, 'openFilePath' | 'openExternalUrl'>) {
  const { t } = useTranslation()
  const host = useMarkdownHost()
  const openFilePath = fileOpener ?? host.openFilePath
  const openExternalUrl = urlOpener ?? host.openExternalUrl
  const { hostname, protocol } = useMemo(() => {
    const empty = { hostname: '', protocol: '' }
    if (!props.href) return empty
    try {
      const url = new URL(props.href)
      return {
        protocol: url.protocol,
        hostname: url.protocol === 'http:' || url.protocol === 'https:' ? url.hostname : ''
      }
    } catch {
      return empty
    }
  }, [props.href])

  if (props.href?.startsWith('#')) {
    return (
      <a
        {...omit(props, ['node'])}
        className={cn('text-link', !props.className && 'hover:underline', props.className)}
        onClick={(event) => {
          props.onClick?.(event)
          if (!event.defaultPrevented) scrollToMarkdownAnchor(event)
        }}>
        {props.children}
      </a>
    )
  }

  if (isBareImageUrlLink(props.href, props.children)) {
    // The link this replaces was keyboard-focusable, so expose the preview with button
    // semantics: focusable, named, and activated by Enter/Space (the img click action).
    return (
      <MarkdownImageRenderer
        src={props.href}
        alt={props.href}
        role="button"
        aria-label={t('preview.image', { url: props.href })}
        tabIndex={0}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            event.currentTarget.click()
          }
        }}
      />
    )
  }

  const fileLinkPath = openFilePath ? parseFileLinkTarget(props.href) : null
  if (fileLinkPath && openFilePath) {
    return (
      <a
        {...omit(props, ['node'])}
        href={props.href}
        className={cn('text-link', !props.className && 'hover:underline', props.className)}
        onClick={(event) => {
          event.preventDefault()
          event.stopPropagation()
          void Promise.resolve(
            fileLinkPath.location
              ? openFilePath(fileLinkPath.path, fileLinkPath.location)
              : openFilePath(fileLinkPath.path)
          ).catch(() => {})
        }}>
        {props.children}
      </a>
    )
  }

  const linkContent =
    hostname &&
    !Children.toArray(props.children).some((child) => isValidElement(child) && child.type === Favicon) &&
    shouldShowMarkdownLinkFavicon(props.node) ? (
      <>
        <ParagraphAtomic>
          <span
            className="markdown-link-favicon mr-1 inline-flex size-4 items-center justify-center align-[-0.125em]"
            aria-hidden="true">
            <Favicon hostname={hostname} alt="" />
          </span>
        </ParagraphAtomic>
        {props.children}
      </>
    ) : (
      props.children
    )
  const anchor = (
    <a
      {...omit(props, ['node'])}
      target="_blank"
      rel="noreferrer"
      className={cn('text-link', !props.className && 'hover:underline', props.className)}
      onClick={(event) => {
        event.stopPropagation()
        props.onClick?.(event)
        if (
          event.defaultPrevented ||
          event.button !== 0 ||
          event.metaKey ||
          event.ctrlKey ||
          event.shiftKey ||
          event.altKey ||
          !isSafeExternalUrl(props.href ?? '') ||
          !openExternalUrl
        )
          return
        event.preventDefault()
        void openExternalUrl(props.href!)
      }}>
      {linkContent}
    </a>
  )

  if (protocol && protocol !== 'http:' && protocol !== 'https:') return anchor

  return (
    <MarkdownHyperlink href={props.href ?? ''} onOpenLink={hostname ? openExternalUrl : undefined}>
      {anchor}
    </MarkdownHyperlink>
  )
}

function MarkdownCodeRenderer({ children: rawChildren, className, node: _node }: MarkdownRendererProps<'code'>) {
  void _node
  const { text, language, isIncomplete } = useMarkdownCode(rawChildren, className)
  const isStreaming = useMarkdownStreaming()

  if (language === null) {
    return <code className={cn(className, INLINE_CODE_CLASS)}>{rawChildren}</code>
  }

  return (
    <CodeBlockView
      language={language}
      editable={false}
      allowExecution={false}
      isStreaming={isStreaming || isIncomplete}>
      {text}
    </CodeBlockView>
  )
}

export function MarkdownImageRenderer(props: MarkdownRendererProps<'img'>) {
  const { alt, node: _node, onError, src, style, ...imageProps } = props
  const { resolveImageSrc } = useMarkdownHost()
  const [failedSource, setFailedSource] = useState<string | null>(null)
  void _node

  if (!src) return null

  const effectiveSrc = resolveImageSrc ? resolveImageSrc(src) : src
  const isResolvedRelative = Boolean(resolveImageSrc && effectiveSrc !== src)

  if (effectiveSrc === null || failedSource === effectiveSrc) {
    const label = isResolvedRelative ? alt?.trim() || src : alt
    if (!label) return null

    return (
      <span
        role="img"
        aria-label={label}
        className="inline-flex min-h-8 max-w-full items-center justify-center gap-1.5 rounded-md border-[0.5px] border-border-subtle bg-background-subtle px-2 py-1 text-sm text-muted-foreground"
        style={{ width: imageProps.width, height: imageProps.height, ...(style ?? IMAGE_STYLE) }}>
        <ImageOff className="size-4 shrink-0" aria-hidden="true" />
        <span className="truncate">{label}</span>
      </span>
    )
  }

  return (
    <ImageViewer
      {...(imageProps as ImageViewerProps)}
      alt={alt}
      src={effectiveSrc}
      style={style ?? IMAGE_STYLE}
      onError={(event) => {
        setFailedSource(effectiveSrc ?? null)
        onError?.(event)
      }}
    />
  )
}

function MarkdownPreRenderer({ node: _node, ...props }: MarkdownRendererProps<'pre'>) {
  void _node
  return <pre style={PRE_STYLE} {...props} />
}

function paragraphChildren(children: ReactNode): ReactNode {
  // eslint-disable-next-line @eslint-react/no-children-map -- Streamdown supplies nested React children with their own keys.
  return Children.map(children, (child) => {
    if (typeof child === 'string' || typeof child === 'number') return <ParagraphText>{String(child)}</ParagraphText>
    if (!isValidElement(child)) return child
    const element = child as ReactElement<{ children?: ReactNode; className?: string; node?: ExtraProps['node'] }>
    const tag = typeof element.type === 'string' ? element.type : element.props.node?.tagName
    if (tag === 'code' || element.props.className?.split(' ').includes('katex'))
      return <ParagraphAtomic>{element}</ParagraphAtomic>
    if (element.props.children === undefined) return child
    // eslint-disable-next-line @eslint-react/no-clone-element -- Preserve the renderer's props and handlers while wrapping its text.
    return cloneElement(element, undefined, paragraphChildren(element.props.children))
  })
}

function MarkdownParagraphRenderer({ node, children, ...props }: MarkdownRendererProps<'p'>) {
  const enabled = useParagraphLayout()
  const content = useMemo(() => (enabled ? paragraphChildren(children) : children), [children, enabled])
  const hasImage = node?.children.some((child) => child.type === 'element' && child.tagName === 'img')
  if (hasImage) return <div {...props}>{children}</div>
  return enabled ? (
    <JustifiedParagraph {...props} onLayoutError={reportParagraphError}>
      {content}
    </JustifiedParagraph>
  ) : (
    <p {...props}>{children}</p>
  )
}

const MARKDOWN_COMPONENTS = {
  a: MarkdownLinkRenderer,
  code: MarkdownCodeRenderer,
  table: MarkdownTable,
  img: MarkdownImageRenderer,
  pre: MarkdownPreRenderer,
  p: MarkdownParagraphRenderer,
  svg: MarkdownSvgRenderer as Components['svg']
} satisfies Partial<Components>

const MARKDOWN_COMPONENTS_WITH_STYLE = {
  ...MARKDOWN_COMPONENTS,
  style: MarkdownShadowDomRenderer as Components['style']
} satisfies Partial<Components>

interface UseMarkdownComponentsOptions {
  components?: Partial<Components>
  hasStyleElement: boolean
}

export function useMarkdownComponents({ components, hasStyleElement }: UseMarkdownComponentsOptions) {
  const appComponents = hasStyleElement ? MARKDOWN_COMPONENTS_WITH_STYLE : MARKDOWN_COMPONENTS
  return useMemo(() => (components ? { ...appComponents, ...components } : appComponents), [appComponents, components])
}
