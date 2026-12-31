import { projectMessagePartsForRenderer } from '@main/utils/messageOutputProjection'
import type { CherryUIMessage } from '@shared/data/types/message'

export function projectStreamMessageForRenderer(topicId: string, message: CherryUIMessage): CherryUIMessage {
  const parts = projectMessagePartsForRenderer(message.parts, topicId, message.id, message.partIds)
  return parts === message.parts ? message : { ...message, parts }
}
