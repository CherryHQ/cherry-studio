import type { ReactNode } from 'react'

import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@cherrystudio/ui'
import { McpLogo } from '@renderer/components/icons/SvgIcon'

interface Props {
  inline?: boolean
  serverName: string
  toolName?: string
  title: string
  description?: string
  children: ReactNode
  actions: ReactNode
  onClose: () => void
}

export function McpRequestSurface({
  inline,
  serverName,
  toolName,
  title,
  description,
  children,
  actions,
  onClose
}: Props) {
  const source = (
    <div className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
      <McpLogo width={14} height={14} aria-hidden />
      <span className="truncate">{serverName}</span>
      {toolName && (
        <>
          <span aria-hidden>·</span>
          <span className="truncate">{toolName}</span>
        </>
      )}
    </div>
  )
  if (inline)
    return (
      <section
        className="pointer-events-auto relative mx-4.5 mb-4.5 flex max-h-[55dvh] min-w-0 flex-col gap-2 overflow-auto rounded-2xl border border-border bg-composer-surface p-3 focus-within:border-foreground/30"
        aria-label={title}
        data-composer-viewport-inset-target="">
        {source}
        <h2 className="break-words text-sm font-medium">{title}</h2>
        {description && <p className="text-xs text-muted-foreground">{description}</p>}
        {children}
        <div className="flex flex-wrap justify-end gap-2 border-t border-border-subtle pt-2">{actions}</div>
      </section>
    )
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-md">
        <DialogHeader className="gap-2">
          {source}
          <DialogTitle className="text-base leading-snug">{title}</DialogTitle>
          {description && <DialogDescription>{description}</DialogDescription>}
        </DialogHeader>
        {children}
        <DialogFooter>{actions}</DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
