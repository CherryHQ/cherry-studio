import type { ComponentPropsWithRef } from 'react'
import { useTranslation } from 'react-i18next'

import { cn } from '@cherrystudio/ui/lib/utils'

import { TERMINAL_LINK_CLASS, TERMINAL_SURFACE_CLASS } from '../shared/terminalOutputHelpers'

export function ShellCommand({ command }: { command: string }) {
  return (
    <code className="block whitespace-pre-wrap break-all font-mono text-xs text-foreground not-last:border-b not-last:border-border/50 not-last:pb-2">
      {command}
    </code>
  )
}

export const TerminalMetadataBadges = ({
  exitCode,
  signal,
  truncated
}: {
  exitCode?: number
  signal?: string
  truncated?: boolean
}) => {
  const { t } = useTranslation()
  if (exitCode === undefined && !signal && !truncated) return null
  return (
    <div className="flex flex-wrap gap-3 text-xs text-muted-foreground">
      {exitCode !== undefined && (
        <span>
          {t('message.tools.sections.exitCode')}: {exitCode}
        </span>
      )}
      {signal && (
        <span>
          {t('message.tools.sections.signal')}: {signal}
        </span>
      )}
      {truncated && <span>{t('error.truncatedBadge')}</span>}
    </div>
  )
}

export const TerminalContainer = ({ className, style, ...props }: ComponentPropsWithRef<'div'>) => (
  <div
    className={cn(
      "m-0 overflow-y-auto rounded-md px-2.5 py-2 font-['Menlo','Monaco','Courier_New',monospace] text-xs leading-normal break-all whitespace-pre-wrap [&_a]:underline [&_a]:decoration-dotted [&_a]:underline-offset-2 **:[[role=link]]:underline **:[[role=link]]:decoration-dotted **:[[role=link]]:underline-offset-2",
      TERMINAL_SURFACE_CLASS,
      TERMINAL_LINK_CLASS,
      className
    )}
    style={{ maxHeight: '15rem', ...style }}
    {...props}
  />
)
