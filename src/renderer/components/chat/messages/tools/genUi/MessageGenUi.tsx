import { useDeferredValue } from 'react'

import type { ToolCallView } from '../model/toolCallView'
import { GenUiInMessage } from './GenUiInMessage'
import { genUiSource } from './genUiToolParts'

interface Props {
  view: ToolCallView
}

function isStreaming({ execution }: ToolCallView): boolean {
  return execution.phase === 'streaming-input' || execution.phase === 'running'
}

/** A `render_ui` call drawn as part of the reply. */
export function MessageGenUi({ view }: Props) {
  const deferredView = useDeferredValue(view)
  return (
    <GenUiInMessage
      source={genUiSource(deferredView)}
      // The deferred response can still be a partial input after the call has finished.
      streaming={isStreaming(deferredView)}
      settled={view.execution.phase === 'done'}
      // Some providers number tool calls per reply (call_0), so the draft is also keyed by message.
      draftId={view.id}
    />
  )
}
