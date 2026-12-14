import { useDeferredValue, useMemo } from 'react'

import { CodeBlockView } from '@renderer/components/CodeBlockView/CodeBlockView'

import { GenUiInMessage } from './GenUiInMessage'

interface Props {
  text: string
  language: string
  /** Whether the fence is still being written. */
  open: boolean
  /** The fence's place in its message, stable while it streams. */
  fenceId: string
}

/** A `gen-ui` fence drawn at its place in the reply; it shows as code when it does not read as a UI. */
export function MessageGenUiFence({ text, language, open, fenceId }: Props) {
  // Defer text and state together: a closed fence must never be read with text from while it was open.
  const fence = useDeferredValue(useMemo(() => ({ text, open }), [text, open]))
  return (
    <GenUiInMessage
      source={fence.text}
      streaming={fence.open}
      settled={!fence.open}
      draftId={fenceId}
      fallback={<CodeBlockView language={language}>{text}</CodeBlockView>}
    />
  )
}
