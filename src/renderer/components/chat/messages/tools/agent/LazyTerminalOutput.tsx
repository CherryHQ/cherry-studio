import { lazy, Suspense } from 'react'

const LazyTerminalOutputView = lazy(async () => {
  const module = await import('./TerminalOutput')
  return { default: module.TerminalOutput }
})

export interface LazyTerminalOutputProps {
  content: string
  commandMode?: boolean
  maxHeight?: string
  className?: string
}

/** Lazy-loaded wrapper keeping `ansi-to-react` outside the synchronous tool presenter chunk. */
export function LazyTerminalOutput(props: LazyTerminalOutputProps) {
  return (
    <Suspense fallback={null}>
      <LazyTerminalOutputView {...props} />
    </Suspense>
  )
}
