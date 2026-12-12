import type { ReactNode } from 'react'

import { ComposerContextProvider, type ComposerContextValue } from './ComposerContext'
import ComposerCore from './ComposerCore'

export interface ConversationComposerSlotProps {
  composerContext?: ComposerContextValue
  dock?: ReactNode
  fallback?: ReactNode
}

const emptyComposerContext: ComposerContextValue = {}

export default function ConversationComposerSlot({
  composerContext = emptyComposerContext,
  dock,
  fallback
}: ConversationComposerSlotProps) {
  if (!fallback) return null

  return (
    <ComposerContextProvider value={composerContext}>
      <ComposerCore fallback={fallback} dock={dock} />
    </ComposerContextProvider>
  )
}
