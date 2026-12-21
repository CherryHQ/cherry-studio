import { use, type ReactNode } from 'react'

import { McpComposerContext } from '../mcp/McpComposerContext'
import { ComposerContextProvider, type ComposerContextValue } from './ComposerContext'
import ComposerCore from './ComposerCore'

export interface ConversationComposerSlotProps {
  topicId?: string
  composerContext?: ComposerContextValue
  dock?: ReactNode
  fallback?: ReactNode
}

const emptyComposerContext: ComposerContextValue = {}

export default function ConversationComposerSlot({
  topicId,
  composerContext = emptyComposerContext,
  dock,
  fallback
}: ConversationComposerSlotProps) {
  const mcp = use(McpComposerContext)
  const pending = topicId && mcp?.forTopic(topicId)
  if (!fallback) return null

  return (
    <ComposerContextProvider
      value={
        pending ? { ...composerContext, overrides: [...(composerContext.overrides ?? []), pending] } : composerContext
      }>
      <ComposerCore fallback={fallback} dock={dock} />
    </ComposerContextProvider>
  )
}
