import { Check } from 'lucide-react'
import type { ReactNode } from 'react'

function renderInline(text: string, onOpenUrl: (url: string) => void): ReactNode[] {
  const parts: ReactNode[] = []
  const tokenRe = /(`[^`]+`|\*\*[^*]+\*\*|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\))/g
  let lastIndex = 0
  let match: RegExpExecArray | null
  let key = 0

  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parts.push(text.slice(lastIndex, match.index))
    }
    const token = match[0]
    if (token.startsWith('`') && token.endsWith('`')) {
      parts.push(
        <code
          key={key++}
          className="rounded-sm border border-border/70 bg-muted/75 px-1.5 py-0.5 font-mono text-[11.5px] text-foreground">
          {token.slice(1, -1)}
        </code>
      )
    } else if (token.startsWith('**') && token.endsWith('**')) {
      parts.push(
        <strong key={key++} className="font-semibold text-foreground">
          {token.slice(2, -2)}
        </strong>
      )
    } else if (match[2] && match[3]) {
      const href = match[3]
      parts.push(
        <button
          key={key++}
          type="button"
          onClick={() => onOpenUrl(href)}
          className="text-link underline decoration-link/40 underline-offset-2 hover:decoration-link">
          {match[2]}
        </button>
      )
    }
    lastIndex = match.index + token.length
  }

  if (lastIndex < text.length) {
    parts.push(text.slice(lastIndex))
  }
  return parts
}

/**
 * Lightweight, HTML-free Markdown body renderer for GitHub issue descriptions and comments.
 * With `onToggleTask`, task checkboxes become buttons reporting their ordinal in the body.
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
  const blocks: ReactNode[] = []
  const lines = content.replace(/\r\n/g, '\n').split('\n')
  let idx = 0
  let key = 0
  let taskIndex = 0

  while (idx < lines.length) {
    const line = lines[idx]

    if (line.trimStart().startsWith('```')) {
      const codeLines: string[] = []
      idx += 1
      while (idx < lines.length && !lines[idx].trimStart().startsWith('```')) {
        codeLines.push(lines[idx])
        idx += 1
      }
      idx += 1
      blocks.push(
        <pre
          key={key++}
          className="overflow-x-auto rounded-lg border border-border-subtle bg-muted/50 p-3 font-mono text-xs leading-relaxed text-foreground">
          {codeLines.join('\n')}
        </pre>
      )
      continue
    }

    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(line)
    if (headingMatch) {
      const level = headingMatch[1].length
      const cls =
        level === 1
          ? 'pt-2 text-base font-semibold text-foreground'
          : level === 2
            ? 'pt-1.5 text-sm font-semibold text-foreground'
            : 'pt-1 text-xs font-semibold text-foreground'
      blocks.push(
        <h3 key={key++} className={cls}>
          {renderInline(headingMatch[2], onOpenUrl)}
        </h3>
      )
      idx += 1
      continue
    }

    if (/^\s*[-*]\s+\[[ xX]\]\s+/.test(line) || /^\s*(?:[-*]|\d+\.)\s+/.test(line)) {
      const listItems: ReactNode[] = []
      while (
        idx < lines.length &&
        (/^\s*[-*]\s+\[[ xX]\]\s+/.test(lines[idx]) || /^\s*(?:[-*]|\d+\.)\s+/.test(lines[idx]))
      ) {
        const cur = lines[idx]
        const taskMatch = /^\s*[-*]\s+\[([ xX])\]\s+(.*)$/.exec(cur)
        if (taskMatch) {
          const checked = taskMatch[1].toLowerCase() === 'x'
          const thisTask = taskIndex
          taskIndex += 1
          const boxCls = `mt-0.5 inline-flex size-3.5 shrink-0 items-center justify-center rounded-[3px] border ${
            checked
              ? 'border-success-border bg-success-subtle text-success-subtle-foreground'
              : 'border-border-strong bg-background text-transparent'
          }`
          listItems.push(
            <li key={idx} className="flex items-start gap-2">
              {onToggleTask ? (
                <button
                  type="button"
                  role="checkbox"
                  aria-checked={checked}
                  onClick={() => onToggleTask(thisTask, !checked)}
                  className={`${boxCls} cursor-pointer hover:border-foreground/50`}>
                  <Check className="size-2.5" strokeWidth={2.5} />
                </button>
              ) : (
                <span aria-hidden="true" className={boxCls}>
                  <Check className="size-2.5" strokeWidth={2.5} />
                </span>
              )}
              <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{renderInline(taskMatch[2], onOpenUrl)}</span>
            </li>
          )
        } else {
          const itemText = cur.replace(/^\s*(?:[-*]|\d+\.)\s+/, '')
          listItems.push(
            <li key={idx} className="ml-4 list-disc [overflow-wrap:anywhere]">
              {renderInline(itemText, onOpenUrl)}
            </li>
          )
        }
        idx += 1
      }
      blocks.push(
        <ul key={key++} className="space-y-1.5 text-[13px] leading-relaxed text-foreground">
          {listItems}
        </ul>
      )
      continue
    }

    if (!line.trim()) {
      idx += 1
      continue
    }

    const paraLines: string[] = []
    while (
      idx < lines.length &&
      lines[idx].trim() &&
      !lines[idx].trimStart().startsWith('```') &&
      !/^(#{1,4})\s+/.test(lines[idx]) &&
      !/^\s*(?:[-*]|\d+\.)\s+/.test(lines[idx])
    ) {
      paraLines.push(lines[idx])
      idx += 1
    }
    blocks.push(
      <p
        key={key++}
        className="whitespace-pre-wrap [overflow-wrap:anywhere] text-[13px] leading-relaxed text-foreground">
        {renderInline(paraLines.join('\n'), onOpenUrl)}
      </p>
    )
  }

  return <div className="space-y-2.5">{blocks}</div>
}
