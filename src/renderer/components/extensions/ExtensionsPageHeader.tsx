import type { ReactNode } from 'react'

export function ExtensionsPageHeader({
  title,
  description,
  children
}: {
  title: string
  description: string
  /** Search and add controls. */
  children?: ReactNode
}) {
  return (
    <header className="flex shrink-0 flex-wrap items-center justify-between gap-x-6 gap-y-3">
      <div className="min-w-0">
        <h1 className="text-2xl leading-8 font-medium">{title}</h1>
        <p className="mt-0.5 text-sm text-muted-foreground">{description}</p>
      </div>
      <div className="flex min-w-0 items-center gap-2.5">{children}</div>
    </header>
  )
}
