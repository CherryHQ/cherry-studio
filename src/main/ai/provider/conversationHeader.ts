import { randomUUID } from 'node:crypto'

import {
  buildConversationHeaders as buildPortableConversationHeaders,
  COMMAND_CODE_SESSION_HEADER
} from '@cherrystudio/model-runtime/wire'

export { COMMAND_CODE_SESSION_HEADER }

export function buildConversationHeaders(header: string, conversationId: string): Record<string, string> {
  return buildPortableConversationHeaders(header, conversationId, randomUUID)
}
