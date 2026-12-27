import { use, type ReactNode } from 'react'

import { McpComposerContext } from '../mcp/McpComposerContext'
import { ComposerContextProvider, type ComposerContextValue } from './ComposerContext'
import ComposerCore from './ComposerCore'

export interface ConversationComposerSlotProps {
  topicId?: string
  composerContext?: ComposerContextValue
  fallback?: ReactNode
  narrowMode?: boolean
}

const emptyComposerContext: ComposerContextValue = {}

export default function ConversationComposerSlot({
  topicId,
  composerContext = emptyComposerContext,
  fallback,
  narrowMode
}: ConversationComposerSlotProps) {
  const mcp = use(McpComposerContext)
  const pending = topicId && mcp?.forTopic(topicId)
  if (!fallback) return null

  return (
    <ComposerContextProvider
      value={
        pending ? { ...composerContext, overrides: [...(composerContext.overrides ?? []), pending] } : composerContext
      }>
      <ComposerCore fallback={fallback} narrowMode={narrowMode} />
    </ComposerContextProvider>
  )
}
