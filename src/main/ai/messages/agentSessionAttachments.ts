import { fileURLToPath } from 'node:url'

import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import {
  AGENT_SESSION_MESSAGES_MAX_LIMIT,
  type AgentSessionMessageEntity
} from '@shared/data/api/schemas/agentSessionMessages'
import type { CherryUIMessage } from '@shared/data/types/message'

import { collectAssistantFileAttachments } from './assistantFileAttachments'
import type { FileAttachmentRef } from './attachmentTypes'
import { collectComposerFileTokenIds, isActiveManagedFilePart } from './composerFileParts'
import { isWrittenByUser } from './shownFileTasksPlan'

/** Build the current attachment allow-list from persisted user messages in one Agent session. */
export function listAgentSessionAttachments(
  sessionId: string,
  { onlyWrittenByUser = false } = {}
): FileAttachmentRef[] {
  const messages = listUserMessages(sessionId)
  return collectAssistantFileAttachments(
    (onlyWrittenByUser ? messages.filter(isWrittenByUser) : messages).map(toUIMessage)
  )
}

/** Paths of the files that the user attached to their own messages in one Agent session. */
export function listAttachedFilePaths(sessionId: string): string[] {
  return listUserMessages(sessionId)
    .filter(isWrittenByUser)
    .map(toUIMessage)
    .flatMap((message) => {
      const tokenIds = collectComposerFileTokenIds(message)
      return message.parts.flatMap((part) =>
        part.type === 'file' && part.url.startsWith('file://') && isActiveManagedFilePart(part, tokenIds)
          ? [fileURLToPath(part.url)]
          : []
      )
    })
}

const toUIMessage = (message: AgentSessionMessageEntity) =>
  ({ id: message.id, role: 'user', parts: message.data.parts ?? [] }) as CherryUIMessage

/** Oldest first. */
function listUserMessages(sessionId: string): AgentSessionMessageEntity[] {
  const messages: AgentSessionMessageEntity[] = []
  let cursor: string | undefined

  do {
    const page = agentSessionMessageService.listSessionMessages(sessionId, {
      cursor,
      limit: AGENT_SESSION_MESSAGES_MAX_LIMIT
    })
    messages.push(...page.items.filter(({ role }) => role === 'user'))
    cursor = page.nextCursor
  } while (cursor)

  return messages.reverse()
}
