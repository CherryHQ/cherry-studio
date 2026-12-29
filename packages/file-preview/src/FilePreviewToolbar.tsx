import { createContext, type ReactNode, use, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'

import { cn } from '@cherrystudio/ui/lib/utils'

interface FilePreviewToolbarPortalContextValue {
  setTarget: (target: HTMLDivElement | null) => void
  target: HTMLDivElement | null
}

const FilePreviewToolbarPortalContext = createContext<FilePreviewToolbarPortalContextValue | undefined>(undefined)

export function FilePreviewToolbarPortalProvider({ children }: { children: ReactNode }) {
  const [target, setTarget] = useState<HTMLDivElement | null>(null)
  const value = useMemo(() => ({ setTarget, target }), [target])

  return <FilePreviewToolbarPortalContext value={value}>{children}</FilePreviewToolbarPortalContext>
}

export function FilePreviewToolbarPortalHost({ className }: { className?: string }) {
  const context = use(FilePreviewToolbarPortalContext)

  return (
    <div
      ref={context?.setTarget}
      data-testid="file-preview-toolbar-host"
      className={cn('ml-3 flex max-w-[70%] min-w-0 items-center justify-end-safe overflow-x-auto', className)}
    />
  )
}

interface FilePreviewToolbarProps {
  'aria-label': string
  children: ReactNode
}

export function FilePreviewToolbar({ 'aria-label': ariaLabel, children }: FilePreviewToolbarProps) {
  const context = use(FilePreviewToolbarPortalContext)

  if (context && !context.target) return null

  const toolbar = context ? (
    <div role="toolbar" aria-label={ariaLabel} className="flex min-w-max shrink-0 items-center justify-end gap-1">
      {children}
    </div>
  ) : (
    <div
      role="toolbar"
      aria-label={ariaLabel}
      className="relative flex h-11 min-h-11 shrink-0 items-center overflow-x-auto px-3 after:pointer-events-none after:absolute after:right-3 after:bottom-0 after:left-3 after:border-b-[0.5px] after:border-border after:content-['']">
      <div className="mx-auto flex min-w-max shrink-0 items-center justify-center gap-1">{children}</div>
    </div>
  )

  return context?.target ? createPortal(toolbar, context.target) : toolbar
}
