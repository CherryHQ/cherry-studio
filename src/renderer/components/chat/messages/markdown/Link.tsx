import { omit } from 'es-toolkit/compat'
import type { Element } from 'hast'
import React, { useMemo } from 'react'

import { isKnownNavigationPath, NavigateToolInline } from '@renderer/components/chat/messages/tools/NavigateTool'
import { MarkdownLinkRenderer } from '@renderer/components/markdown'
import type { FileLocation } from '@renderer/types/fileLocation'
import type { Citation } from '@renderer/types/message'
import { findCitationInChildren } from '@renderer/utils/markdownLight'
import { cn } from '@renderer/utils/style'
import { isSafeExternalUrl } from '@shared/utils/externalUrlSafety'

import { useOptionalMessageListActions } from '../MessageListProvider'
import CitationTooltip from './CitationTooltip'

interface LinkProps extends React.AnchorHTMLAttributes<HTMLAnchorElement> {
  node?: Element
  citationRegistry?: ReadonlyMap<number, Citation>
  /** When set, schemeless hrefs that look like workspace files route here instead of navigating. */
  openFilePath?: (path: string, location?: FileLocation) => void | Promise<void>
}

function hasSameUrl(href: string | undefined, citationUrl: string): boolean {
  if (!href) return false
  try {
    const normalize = (value: string) => new URL(value).href.replace(/%7C/gi, '|')
    return normalize(href) === normalize(citationUrl)
  } catch {
    return false
  }
}

function parseNavigationHref(href: string): { path: string; query?: Record<string, string> } {
  const queryIndex = href.indexOf('?')
  if (queryIndex === -1) return { path: href }

  const path = href.slice(0, queryIndex)
  const rawSearch = href.slice(queryIndex + 1)
  const hashIndex = rawSearch.indexOf('#')
  const search = hashIndex === -1 ? rawSearch : rawSearch.slice(0, hashIndex)
  const params = search ? new URLSearchParams(search) : null
  const query = params && params.size > 0 ? Object.fromEntries(params) : undefined
  return { path, query }
}

const Link: React.FC<LinkProps> = (props) => {
  const openExternalUrl = useOptionalMessageListActions()?.openExternalUrl
  const citationData = useMemo(() => {
    const number = Number(findCitationInChildren(props.children))
    return Number.isSafeInteger(number) && number > 0 ? (props.citationRegistry?.get(number) ?? null) : null
  }, [props.children, props.citationRegistry])
  const handleWebsiteClick = (event: React.MouseEvent<HTMLAnchorElement>) => {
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
  }

  if (props.href && isKnownNavigationPath(props.href)) {
    return <NavigateToolInline input={parseNavigationHref(props.href)}>{props.children}</NavigateToolInline>
  }

  // 包含<sup>标签表示是一个引用链接。
  // Matched on the hast node, not the rendered children: `components.sup` maps the tag to
  // CitationSup, so the child's `type` is that component rather than the string 'sup', and an
  // element-type check would read every citation link as an ordinary link — favicon injected
  // next to the badge, and the hyperlink preview shown instead of the citation card.
  const isCitation = Boolean(
    (props.node as { children?: Array<{ tagName?: string }> } | undefined)?.children?.some(
      (child) => child.tagName === 'sup'
    )
  )
  const linkClassName = cn('text-link', !props.className && !isCitation && 'hover:underline', props.className)

  // 如果是引用链接并且有引用数据，则使用CitationTooltip
  if (isCitation && citationData && hasSameUrl(props.href, citationData.url)) {
    return (
      <CitationTooltip citation={citationData}>
        <a
          {...omit(props, ['node', 'citationRegistry', 'openFilePath'])}
          href={props.href || undefined}
          target="_blank"
          rel="noreferrer"
          className={linkClassName}
          onClick={handleWebsiteClick}
        />
      </CitationTooltip>
    )
  }

  return <MarkdownLinkRenderer {...omit(props, ['citationRegistry'])} openExternalUrl={openExternalUrl} />
}

export default Link
