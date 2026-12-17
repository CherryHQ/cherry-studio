import { type ComponentProps, type MouseEvent, useId, useMemo } from 'react'

import { Checkbox, Markdown } from '@cherrystudio/ui'

import type { PrRefTarget } from './GitHubPrStackBar'
import { findMarkdownTaskCheckboxOffset } from './prReviewLogic'
import { parseGitHubPrUrl } from './prStackLogic'

interface HastPositionPoint {
  readonly line?: number
  readonly column?: number
  readonly offset?: number
}

interface HastNode {
  readonly type: string
  readonly tagName?: string
  readonly value?: string
  readonly position?: { readonly start?: HastPositionPoint }
  properties?: Record<string, unknown>
  readonly children?: readonly HastNode[]
}

function isTaskListItem(node: HastNode): boolean {
  const cls = node.properties?.className
  if (Array.isArray(cls)) return cls.includes('task-list-item')
  if (typeof cls === 'string') return cls.split(/\s+/).includes('task-list-item')
  return false
}

function findDirectGfmTaskCheckbox(liNode: HastNode): HastNode | null {
  const firstSignificant = (children: readonly HastNode[] | undefined): HastNode | undefined =>
    children?.find((child) => !(child.type === 'text' && (!child.value || !child.value.trim())))

  const first = firstSignificant(liNode.children)
  if (!first) return null
  if (first.type === 'element' && first.tagName === 'input' && first.properties?.type === 'checkbox') {
    // GFM remark-rehype checkboxes are synthetic (no source position), unlike raw HTML inputs.
    return first.position ? null : first
  }
  if (first.type === 'element' && first.tagName === 'p') {
    const nested = firstSignificant(first.children)
    if (nested && nested.type === 'element' && nested.tagName === 'input' && nested.properties?.type === 'checkbox') {
      return nested.position ? null : nested
    }
  }
  return null
}

/** Attaches AST start positions from `<li class="task-list-item">` to GFM-generated checkboxes only. */
function rehypeTaskLocations() {
  return (tree: HastNode) => {
    const walk = (node: HastNode) => {
      if (node.type === 'element' && node.tagName === 'li' && isTaskListItem(node) && node.position?.start) {
        const checkbox = findDirectGfmTaskCheckbox(node)
        if (checkbox) {
          const { offset, line, column } = node.position.start
          checkbox.properties = {
            ...checkbox.properties,
            ...(typeof offset === 'number' ? { dataTaskOffset: offset } : {}),
            ...(typeof line === 'number' ? { dataTaskLine: line } : {}),
            ...(typeof column === 'number' ? { dataTaskColumn: column } : {})
          }
        }
      }
      node.children?.forEach(walk)
    }
    walk(tree)
  }
}

const REHYPE_PLUGINS = [rehypeTaskLocations]

function parseOptionalInt(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isInteger(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    if (Number.isInteger(parsed)) return parsed
  }
  return undefined
}

function omitHastNode<T extends { node?: unknown }>(props: T): Omit<T, 'node'> {
  const { node, ...rest } = props
  void node
  return rest
}

/**
 * GitHub issue / PR / comment body rendered with the shared Markdown pipeline.
 * Links open externally; with `onToggleTask`, GFM task checkboxes report their exact source offset.
 */
export function IssueMarkdownBody({
  content,
  currentHost,
  onOpenUrl,
  onOpenPr,
  onToggleTask
}: {
  readonly content: string
  /** Active GitHub host for in-app PR links; links targeting a different host open their original URL externally. */
  readonly currentHost?: string
  readonly onOpenPr?: (ref: PrRefTarget) => void
  readonly onOpenUrl: (url: string) => void
  readonly onToggleTask?: (checkboxOffset: number, checked: boolean) => void
}) {
  const id = useId()
  const normalizedCurrentHost = currentHost?.trim().toLowerCase() || null
  const components = useMemo(
    () => ({
      a: (props: ComponentProps<'a'> & { node?: unknown }) => {
        const { href, children, ...rest } = omitHastNode(props)
        return (
          <a
            {...rest}
            href={href}
            onClick={(event: MouseEvent<HTMLAnchorElement>) => {
              event.preventDefault()
              if (href) {
                const pr = onOpenPr && parseGitHubPrUrl(href)
                if (pr && (!normalizedCurrentHost || pr.host === normalizedCurrentHost)) {
                  onOpenPr?.(pr)
                } else {
                  onOpenUrl(href)
                }
              }
            }}>
            {children}
          </a>
        )
      },
      input: (props: ComponentProps<'input'> & { node?: unknown }) => {
        const rest = omitHastNode(props)
        if (rest.type !== 'checkbox') return <input {...rest} />
        const record = rest as Record<string, unknown>
        const offset = parseOptionalInt(record['data-task-offset'])
        const line = parseOptionalInt(record['data-task-line'])
        const column = parseOptionalInt(record['data-task-column'])
        const checked = Boolean(rest.checked)
        const checkboxOffset =
          onToggleTask && (offset !== undefined || line !== undefined)
            ? findMarkdownTaskCheckboxOffset(content, { offset, line, column }, checked)
            : null
        const interactive = Boolean(onToggleTask) && checkboxOffset !== null
        return (
          <Checkbox
            size="sm"
            checked={checked}
            disabled={!interactive}
            className="me-1.5 align-[-2px] disabled:cursor-default disabled:opacity-100"
            onCheckedChange={
              interactive && checkboxOffset !== null
                ? (nextChecked) => onToggleTask?.(checkboxOffset, nextChecked === true)
                : undefined
            }
          />
        )
      }
    }),
    [content, normalizedCurrentHost, onOpenPr, onOpenUrl, onToggleTask]
  )

  return (
    <Markdown
      id={id}
      rehypePlugins={REHYPE_PLUGINS}
      components={components}
      className="text-[13px] leading-relaxed [&_h1]:text-base [&_h2]:text-[15px] [&_h3]:text-sm [&_h4]:text-[13px]">
      {content}
    </Markdown>
  )
}
