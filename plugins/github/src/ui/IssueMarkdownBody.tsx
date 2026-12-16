import { type ComponentProps, type MouseEvent, useId, useMemo } from 'react'

import { Checkbox, Markdown } from '@cherrystudio/ui'

interface HastNode {
  readonly type: string
  readonly tagName?: string
  properties?: Record<string, unknown>
  readonly children?: readonly HastNode[]
}

/** Numbers task-list checkboxes in document order so a click can report which task it was. */
function rehypeTaskIndex() {
  return (tree: HastNode) => {
    let index = 0
    const walk = (node: HastNode) => {
      if (node.type === 'element' && node.tagName === 'input' && node.properties?.type === 'checkbox') {
        node.properties = { ...node.properties, dataTaskIndex: index }
        index += 1
      }
      node.children?.forEach(walk)
    }
    walk(tree)
  }
}

const REHYPE_PLUGINS = [rehypeTaskIndex]

function omitHastNode<T extends { node?: unknown }>(props: T): Omit<T, 'node'> {
  const { node, ...rest } = props
  void node
  return rest
}

/**
 * GitHub issue / PR / comment body rendered with the shared Markdown pipeline.
 * Links open externally; with `onToggleTask`, task checkboxes report their ordinal in the body.
 */
export function IssueMarkdownBody({
  content,
  onOpenUrl,
  onToggleTask
}: {
  readonly content: string
  readonly onOpenUrl: (url: string) => void
  readonly onToggleTask?: (taskIndex: number, checked: boolean) => void
}) {
  const id = useId()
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
              if (href) onOpenUrl(href)
            }}>
            {children}
          </a>
        )
      },
      input: (props: ComponentProps<'input'> & { node?: unknown }) => {
        const rest = omitHastNode(props)
        if (rest.type !== 'checkbox') return <input {...rest} />
        const taskIndex = Number((rest as Record<string, unknown>)['data-task-index'])
        const interactive = Boolean(onToggleTask) && Number.isInteger(taskIndex)
        return (
          <Checkbox
            size="sm"
            checked={Boolean(rest.checked)}
            disabled={!interactive}
            className="me-1.5 align-[-2px] disabled:cursor-default disabled:opacity-100"
            onCheckedChange={interactive ? (checked) => onToggleTask?.(taskIndex, checked === true) : undefined}
          />
        )
      }
    }),
    [onOpenUrl, onToggleTask]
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
