import { lazy, Suspense } from 'react'

import { technical } from '@renderer/components/StreamText/settings'
import { StreamText } from '@renderer/components/StreamText/StreamText'

import { useIsStreaming } from '../shared/GenericTools'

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
  const live = useIsStreaming()
  return (
    <Suspense fallback={null}>
      <StreamText live={live} source={props.content} settings={technical}>
        {(shown) => <LazyTerminalOutputView {...props} content={shown} />}
      </StreamText>
    </Suspense>
  )
}
