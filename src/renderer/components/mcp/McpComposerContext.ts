import { createContext } from 'react'

import type { ComposerOverride } from '@renderer/components/composer/ComposerContext'
import type { McpTaskDetail } from '@shared/types/mcpTasks'

export type PromptCancelHandler = (response: Promise<boolean>) => void

export const McpComposerContext = createContext<{
  registerPrompt: (id: string, onCancel: PromptCancelHandler) => { discard: () => void; dispose: () => void }
  cancelPrompt: (id: string, response: Promise<boolean>) => void
  forTopic: (topicId: string) => ComposerOverride | undefined
  requestTask: (task: McpTaskDetail) => void
} | null>(null)
