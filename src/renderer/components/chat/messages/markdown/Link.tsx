import { omit } from 'es-toolkit/compat'
import type { Element } from 'hast'
import React, { useMemo } from 'react'

import { isKnownNavigationPath, NavigateToolInline } from '@renderer/components/chat/messages/tools/NavigateTool'
import { FilePath } from '@renderer/components/chat/messages/tools/shared/FilePathAction'
import { MarkdownLinkRenderer } from '@renderer/components/markdown'
import type { FileLocation } from '@renderer/types/fileLocation'
import type { Citation } from '@renderer/types/message'
import { type FileLinkTarget, parseFileLinkTarget } from '@renderer/utils/filePath'
import { findCitationInChildren } from '@renderer/utils/markdownLight'
import { getNodeText } from '@renderer/utils/reactNodeText'
import { cn } from '@renderer/utils/style'
import { isSafeExternalUrl } from '@shared/utils/externalUrlSafety'

import { useOptionalMarkdownActions } from '../MessageListProvider'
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

function hasImageChild(node: Element | undefined): boolean {
  if (!node?.children) return false
  return node.children.some((child) => {
    if (child.type !== 'element') return false
    return child.tagName === 'img' || hasImageChild(child)
  })
}

function extractInlineText(node: Element): string | null {
  let text = ''
  for (const child of node.children) {
    if (child.type === 'text') {
      text += child.value
    } else if (child.type === 'element' && child.tagName === 'span') {
      const nested = extractInlineText(child)
      if (nested === null) return null
      text += nested
    } else {
      return null
    }
  }
  return text
}

function resolveFileLinkLabel(
  node: Element | undefined,
  children: React.ReactNode,
  fallbackPath: string
): React.ReactNode {
  if (node?.children.length === 1) {
    const onlyChild = node.children[0]
    if (onlyChild.type === 'element' && onlyChild.tagName === 'code') {
      const codeText = extractInlineText(onlyChild)?.trim()
      if (codeText) return codeText
    }
  }
  return getNodeText(children).trim() ? children : fallbackPath
}

function MarkdownFileLink({
  target,
  node,
  openFilePath,
  className,
  id,
  children
}: {
  target: FileLinkTarget
  node?: Element
  openFilePath: (path: string, location?: FileLocation) => void | Promise<void>
  className?: string
  id?: string
  children: React.ReactNode
}) {
  const label = resolveFileLinkLabel(node, children, target.path)
  return (
    <FilePath.Root path={target.path} location={target.location} onOpen={openFilePath}>
      <FilePath.Trigger id={id} className={className}>
        <FilePath.Icon />
        {label}
      </FilePath.Trigger>
      <FilePath.ContextMenu />
    </FilePath.Root>
  )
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
  const openExternalUrl = useOptionalMarkdownActions()?.openExternalUrl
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

  const fileTarget = props.openFilePath ? parseFileLinkTarget(props.href) : null
  if (fileTarget && props.openFilePath && !hasImageChild(props.node)) {
    return (
      <MarkdownFileLink
        target={fileTarget}
        node={props.node}
        openFilePath={props.openFilePath}
        className={props.className}
        id={props.id}>
        {props.children}
      </MarkdownFileLink>
    )
  }

  return <MarkdownLinkRenderer {...omit(props, ['citationRegistry'])} openExternalUrl={openExternalUrl} />
}

export default Link
