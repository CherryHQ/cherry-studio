import { createContext } from 'react'

import type { McpTaskDetail } from '@cherrystudio/protocol/domain/mcp'
import type { ComposerOverride } from '@renderer/components/composer/ComposerContext'

export const McpComposerContext = createContext<{
  forTopic: (topicId: string) => ComposerOverride | undefined
  requestTask: (task: McpTaskDetail) => void
} | null>(null)
