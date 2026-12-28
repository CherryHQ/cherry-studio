import { createContext } from 'react'

import type { ComposerOverride } from '@renderer/components/composer/ComposerContext'
import type { McpTaskDetail } from '@shared/types/mcpTasks'

export const McpComposerContext = createContext<{
  forTopic: (topicId: string) => ComposerOverride | undefined
  requestTask: (task: McpTaskDetail) => void
} | null>(null)
