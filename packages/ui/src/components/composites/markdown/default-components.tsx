import type { JSX, ReactNode } from 'react'
import { createContext, createElement, Fragment, memo, use, useEffect, useId, useMemo, useRef, useState } from 'react'

import type { Components, ExtraProps, HighlightResult, MarkdownLinkLabels, PluginConfig, ThemeInput } from './types'

const MarkdownPluginContext = createContext<PluginConfig | null>(null)
const DEFAULT_LINK_LABELS: MarkdownLinkLabels = {
  externalLink: 'External link',
  openLink: 'Open link',
  close: 'Close'
}
const MarkdownLinkLabelsContext = createContext<MarkdownLinkLabels>(DEFAULT_LINK_LABELS)

export function MarkdownPluginProvider({ plugins, children }: { plugins?: PluginConfig; children: ReactNode }) {
  return <MarkdownPluginContext value={plugins ?? null}>{children}</MarkdownPluginContext>
}

export function MarkdownLinkLabelsProvider({
  labels,
  children
}: {
  labels?: Partial<MarkdownLinkLabels>
  children: ReactNode
}) {
  const externalLink = labels?.externalLink ?? DEFAULT_LINK_LABELS.externalLink
  const openLink = labels?.openLink ?? DEFAULT_LINK_LABELS.openLink
  const close = labels?.close ?? DEFAULT_LINK_LABELS.close
  const value = useMemo(() => ({ externalLink, openLink, close }), [close, externalLink, openLink])
  return <MarkdownLinkLabelsContext value={value}>{children}</MarkdownLinkLabelsContext>
}

function useMarkdownPlugins() {
  return use(MarkdownPluginContext)
}

function useMarkdownLinkLabels() {
  return use(MarkdownLinkLabelsContext)
}

type ElementProps<Tag extends keyof JSX.IntrinsicElements> = JSX.IntrinsicElements[Tag] & ExtraProps

function elementProps<Tag extends keyof JSX.IntrinsicElements>({ node: _node, ...props }: ElementProps<Tag>) {
  return props
}

function MarkdownHeading({ level, ...props }: ElementProps<'h1'> & { level: number }) {
  const rest = elementProps(props)
  const Tag = `h${level}` as keyof JSX.IntrinsicElements
  const classes: Record<number, string> = {
    1: 'mt-6 mb-2 font-semibold text-3xl',
    2: 'mt-6 mb-2 font-semibold text-2xl',
    3: 'mt-6 mb-2 font-semibold text-xl',
    4: 'mt-6 mb-2 font-semibold text-lg',
    5: 'mt-6 mb-2 font-semibold text-base',
    6: 'mt-6 mb-2 font-semibold text-sm'
  }
  return createElement(
    Tag,
    {
      ...rest,
      className: [classes[level], rest.className].filter(Boolean).join(' '),
      'data-streamdown': `heading-${level}`
    },
    props.children
  )
}

function MarkdownParagraph(props: ElementProps<'p'>) {
  return <p {...(elementProps(props) as Record<string, unknown>)}>{props.children}</p>
}

function MarkdownLink({ node: _node, href, children, ...props }: ElementProps<'a'>) {
  const labels = useMarkdownLinkLabels()
  const [open, setOpen] = useState(false)
  const external = typeof href === 'string' && /^https?:\/\//i.test(href)
  if (!external) {
    return (
      <a
        {...props}
        className={['wrap-anywhere font-medium text-primary underline', props.className].filter(Boolean).join(' ')}
        data-streamdown="link"
        href={href}>
        {children}
      </a>
    )
  }
  return (
    <>
      <button
        className={['wrap-anywhere appearance-none text-start font-medium text-primary underline', props.className]
          .filter(Boolean)
          .join(' ')}
        data-href={href}
        data-streamdown="link"
        onClick={() => setOpen(true)}
        type="button">
        {children}
      </button>
      {open ? (
        <div aria-label={labels.externalLink} role="dialog">
          <p>{href}</p>
          <button
            onClick={() => {
              if (typeof window !== 'undefined') window.open(href ?? '', '_blank', 'noreferrer')
              setOpen(false)
            }}
            type="button">
            {labels.openLink}
          </button>
          <button onClick={() => setOpen(false)} type="button">
            {labels.close}
          </button>
        </div>
      ) : null}
    </>
  )
}

function MarkdownImage({ node: _node, ...props }: ElementProps<'img'>) {
  return <img {...props} />
}

function renderTokens(result: HighlightResult): ReactNode {
  return result.tokens.map((line, lineIndex) => (
    <Fragment key={lineIndex}>
      {line.map((token, tokenIndex) => (
        <span
          key={tokenIndex}
          style={{
            ...(token.color ? { color: token.color } : {}),
            ...(token.bgColor ? { backgroundColor: token.bgColor } : {}),
            ...token.htmlStyle
          }}>
          {token.content}
        </span>
      ))}
      {lineIndex < result.tokens.length - 1 ? '\n' : null}
    </Fragment>
  ))
}

function MarkdownCode({ node: _node, className, children, ...props }: ElementProps<'code'>) {
  const plugins = useMarkdownPlugins()
  const text = String(children ?? '')
  const languageMatch = /language-([\w-+]+)/.exec(className ?? '')
  const isBlock = Boolean(languageMatch) || text.endsWith('\n')
  const plugin = plugins?.code
  const mermaid = plugins?.mermaid
  const mermaidId = useId()
  const language = languageMatch?.[1] ?? 'text'
  const code = isBlock && text.endsWith('\n') ? text.slice(0, -1) : text
  const isMermaid = isBlock && Boolean(mermaid) && language === mermaid?.language
  const [result, setResult] = useState<HighlightResult | null>(null)
  const [mermaidSvg, setMermaidSvg] = useState<string | null>(null)
  const requestRef = useRef(0)
  useEffect(() => {
    if (!isMermaid || !mermaid) return
    let cancelled = false
    try {
      const instance = mermaid.getMermaid()
      instance.initialize({})
      void instance
        .render(`mermaid-${mermaidId.replace(/[^a-zA-Z0-9_-]/g, '')}`, code)
        .then(({ svg }) => {
          if (!cancelled) setMermaidSvg(svg)
        })
        .catch(() => {
          if (!cancelled) setMermaidSvg(null)
        })
    } catch {
      if (!cancelled) setMermaidSvg(null)
    }
    return () => {
      cancelled = true
    }
  }, [code, isMermaid, mermaid, mermaidId])
  useEffect(() => {
    if (!isBlock) return
    let cancelled = false
    const request = ++requestRef.current
    setResult(null)
    if (!plugin || !plugin.supportsLanguage(language)) return
    const themes: [ThemeInput, ThemeInput] = plugin.getThemes()
    const sync = plugin.highlight({ code, language, themes }, (highlighted) => {
      if (!cancelled && requestRef.current === request) setResult(highlighted)
    })
    if (sync !== null) setResult(sync)
    return () => {
      cancelled = true
      requestRef.current += 1
    }
  }, [code, isBlock, language, plugin])

  if (!isBlock) {
    return (
      <code
        {...props}
        className={['rounded bg-muted px-1.5 py-0.5 font-mono text-sm', className].filter(Boolean).join(' ')}
        data-streamdown="inline-code">
        {children}
      </code>
    )
  }
  if (isMermaid) {
    return (
      <div data-streamdown="mermaid-block">
        {mermaidSvg ? (
          <div dangerouslySetInnerHTML={{ __html: mermaidSvg }} />
        ) : (
          <pre>
            <code className={className}>{code}</code>
          </pre>
        )}
      </div>
    )
  }
  return (
    <code {...props} className={className} data-streamdown="code-block">
      {result ? renderTokens(result) : code}
    </code>
  )
}

function MarkdownPre({ node: _node, ...props }: ElementProps<'pre'>) {
  return <pre {...props} style={{ overflow: 'visible', ...props.style }} />
}

function MarkdownList({ ordered, ...props }: ElementProps<'ul'> & { ordered: boolean }) {
  const Tag = ordered ? 'ol' : 'ul'
  return createElement(
    Tag,
    {
      ...props,
      className: [
        ordered
          ? 'list-inside list-decimal whitespace-normal [li_&]:ps-6'
          : 'list-inside list-disc whitespace-normal [li_&]:ps-6',
        props.className
      ]
        .filter(Boolean)
        .join(' '),
      'data-streamdown': ordered ? 'ordered-list' : 'unordered-list'
    },
    props.children
  )
}

function MarkdownListItem({ node: _node, ...props }: ElementProps<'li'>) {
  return (
    <li
      {...props}
      className={['py-1 [&>p]:inline', props.className].filter(Boolean).join(' ')}
      data-streamdown="list-item"
    />
  )
}

function MarkdownBlockquote({ node: _node, ...props }: ElementProps<'blockquote'>) {
  return (
    <blockquote
      {...props}
      className={['my-4 border-muted-foreground/30 border-s-4 ps-4 text-muted-foreground italic', props.className]
        .filter(Boolean)
        .join(' ')}
      data-streamdown="blockquote"
    />
  )
}

function MarkdownStrong({ node: _node, ...props }: ElementProps<'strong'>) {
  return (
    <strong
      {...props}
      className={['font-semibold', props.className].filter(Boolean).join(' ')}
      data-streamdown="strong"
    />
  )
}

function MarkdownSup({ node: _node, ...props }: ElementProps<'sup'>) {
  return (
    <sup {...props} className={['text-sm', props.className].filter(Boolean).join(' ')} data-streamdown="superscript" />
  )
}

function MarkdownSub({ node: _node, ...props }: ElementProps<'sub'>) {
  return (
    <sub {...props} className={['text-sm', props.className].filter(Boolean).join(' ')} data-streamdown="subscript" />
  )
}

function MarkdownTable({ node: _node, ...props }: ElementProps<'table'>) {
  return (
    <table
      {...props}
      className={['w-full border-collapse border border-border', props.className].filter(Boolean).join(' ')}
      data-streamdown="table"
    />
  )
}

function MarkdownTableRow({ node: _node, ...props }: ElementProps<'tr'>) {
  return (
    <tr
      {...props}
      className={['border-border', props.className].filter(Boolean).join(' ')}
      data-streamdown="table-row"
    />
  )
}

function MarkdownTableHeaderCell({ node: _node, ...props }: ElementProps<'th'>) {
  return (
    <th
      {...props}
      className={['whitespace-nowrap px-4 py-2 text-start font-semibold text-sm', props.className]
        .filter(Boolean)
        .join(' ')}
      data-streamdown="table-header-cell"
    />
  )
}

function MarkdownTableCell({ node: _node, ...props }: ElementProps<'td'>) {
  return (
    <td
      {...props}
      className={['px-4 py-2 text-sm', props.className].filter(Boolean).join(' ')}
      data-streamdown="table-cell"
    />
  )
}

function MarkdownHorizontalRule({ node: _node, ...props }: ElementProps<'hr'>) {
  return (
    <hr
      {...props}
      className={['my-6 border-border', props.className].filter(Boolean).join(' ')}
      data-streamdown="horizontal-rule"
    />
  )
}

function MarkdownSection({ node: _node, ...props }: ElementProps<'section'>) {
  return <section {...props} />
}

const MarkdownH1 = memo((props: ElementProps<'h1'>) => <MarkdownHeading {...props} level={1} />)
const MarkdownH2 = memo((props: ElementProps<'h2'>) => <MarkdownHeading {...props} level={2} />)
const MarkdownH3 = memo((props: ElementProps<'h3'>) => <MarkdownHeading {...props} level={3} />)
const MarkdownH4 = memo((props: ElementProps<'h4'>) => <MarkdownHeading {...props} level={4} />)
const MarkdownH5 = memo((props: ElementProps<'h5'>) => <MarkdownHeading {...props} level={5} />)
const MarkdownH6 = memo((props: ElementProps<'h6'>) => <MarkdownHeading {...props} level={6} />)

export const defaultMarkdownComponents: Components = {
  a: MarkdownLink,
  blockquote: MarkdownBlockquote,
  code: MarkdownCode,
  h1: MarkdownH1,
  h2: MarkdownH2,
  h3: MarkdownH3,
  h4: MarkdownH4,
  h5: MarkdownH5,
  h6: MarkdownH6,
  hr: MarkdownHorizontalRule,
  img: MarkdownImage,
  li: MarkdownListItem,
  ol: (props) => <MarkdownList {...props} ordered />,
  p: MarkdownParagraph,
  pre: MarkdownPre,
  section: MarkdownSection,
  strong: MarkdownStrong,
  sub: MarkdownSub,
  sup: MarkdownSup,
  table: MarkdownTable,
  td: MarkdownTableCell,
  th: MarkdownTableHeaderCell,
  tr: MarkdownTableRow,
  ul: (props) => <MarkdownList {...props} ordered={false} />
}
