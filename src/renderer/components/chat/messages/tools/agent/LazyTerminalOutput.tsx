import { lazy, Suspense } from 'react'

import { sourceCode, StreamText } from '@renderer/components/StreamText'

import { useTerminalReading } from '../../blocks/MessagePartsContext'
import { useIsStreaming } from '../shared/GenericTools'

const LazyTerminalOutputView = lazy(async () => {
  const module = await import('./TerminalOutput')
  return { default: module.TerminalOutput }
})

export interface LazyTerminalOutputProps {
  content: string
  commandMode?: boolean
  preserveReading?: boolean
  readingSlot?: string
  maxHeight?: string
  className?: string
}

/** Lazy-loaded wrapper keeping `ansi-to-react` outside the synchronous tool presenter chunk. */
export function LazyTerminalOutput({ preserveReading, readingSlot, ...props }: LazyTerminalOutputProps) {
  const live = useIsStreaming()
  const reading = useTerminalReading(preserveReading, readingSlot)
  return (
    <Suspense fallback={null}>
      <StreamText initialLength={reading?.shown} live={live} source={props.content} settings={sourceCode}>
        {(shown, busy) => (
          <LazyTerminalOutputView {...props} reading={reading} content={shown} streaming={busy && !props.commandMode} />
        )}
      </StreamText>
    </Suspense>
  )
}
