import { ChevronDown } from 'lucide-react'
import { type ComponentPropsWithRef, useId, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { ScrollArea } from '@cherrystudio/ui'
import { cn } from '@cherrystudio/ui/lib/utils'

import { useScrollAnchor } from '../../blocks/useScrollAnchor'
import { TERMINAL_LINK_CLASS, TERMINAL_SURFACE_CLASS } from '../shared/terminalOutputHelpers'

export const SHELL_COMMAND_COLLAPSED_LINES = 6

const SHELL_COMMAND_CODE_CLASS = 'block whitespace-pre-wrap break-all font-mono text-xs text-foreground'
const SHELL_COMMAND_DIVIDER_CLASS = 'not-last:border-b not-last:border-border/50 not-last:pb-2'

function foldShellCommand(command: string, maxLines: number): { preview: string; hiddenLineCount: number } | null {
  if (!Number.isFinite(maxLines) || maxLines <= 0) return null
  const lines = command.replace(/(?:\r?\n)+$/, '').split(/\r?\n/)
  if (lines.length <= maxLines) return null
  return {
    preview: lines.slice(0, maxLines).join('\n'),
    hiddenLineCount: lines.length - maxLines
  }
}

export function ShellCommand({
  command,
  maxLines = SHELL_COMMAND_COLLAPSED_LINES
}: {
  command: string
  maxLines?: number
}) {
  const { t } = useTranslation()
  const codeId = useId()
  const [expanded, setExpanded] = useState(false)
  const { anchorRef, withScrollAnchor } = useScrollAnchor<HTMLDivElement>()
  const folded = useMemo(() => foldShellCommand(command, maxLines), [command, maxLines])

  if (!folded) {
    return <code className={cn(SHELL_COMMAND_CODE_CLASS, SHELL_COMMAND_DIVIDER_CLASS)}>{command}</code>
  }

  return (
    <div ref={anchorRef} className={SHELL_COMMAND_DIVIDER_CLASS}>
      <code id={codeId} className={SHELL_COMMAND_CODE_CLASS}>
        {expanded ? command : folded.preview}
      </code>
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={codeId}
        onClick={() => withScrollAnchor(() => setExpanded((prev) => !prev))}
        className="mt-1 inline-flex cursor-pointer items-center gap-1 rounded py-0.5 text-xs text-muted-foreground transition-colors hover:text-foreground focus-visible:bg-accent/50">
        <span>{t(expanded ? 'code_block.collapse' : 'code_block.expand')}</span>
        {!expanded && (
          <span className="text-foreground-tertiary tabular-nums">
            ({t('message.tools.units.line', { count: folded.hiddenLineCount })})
          </span>
        )}
        <ChevronDown
          aria-hidden="true"
          className={cn(
            'size-3.5 shrink-0 opacity-60 transition-transform motion-reduce:transition-none',
            expanded && 'rotate-180'
          )}
        />
      </button>
    </div>
  )
}

export const TerminalMetadataBadges = ({ signal, truncated }: { signal?: string; truncated?: boolean }) => {
  const { t } = useTranslation()
  if (!signal && !truncated) return null
  return (
    <div className="flex flex-wrap gap-3 text-xs text-muted-foreground">
      {signal && (
        <span>
          {t('message.tools.sections.signal')}: {signal}
        </span>
      )}
      {truncated && <span>{t('error.truncatedBadge')}</span>}
    </div>
  )
}

export const TerminalContainer = ({ className, style, ref, children, ...props }: ComponentPropsWithRef<'div'>) => (
  <ScrollArea
    viewportProps={{ ref, ...props }}
    contentProps={{
      className: cn(
        "m-0 rounded-md px-2.5 py-2 font-['Menlo','Monaco','Courier_New',monospace] text-xs leading-normal break-all whitespace-pre-wrap [&_a]:underline [&_a]:decoration-dotted [&_a]:underline-offset-2 **:[[role=link]]:underline **:[[role=link]]:decoration-dotted **:[[role=link]]:underline-offset-2",
        TERMINAL_SURFACE_CLASS,
        TERMINAL_LINK_CLASS,
        className
      )
    }}
    style={{ maxHeight: '15rem', ...style }}>
    {children}
  </ScrollArea>
)
