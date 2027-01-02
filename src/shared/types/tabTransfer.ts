import type { CachePaintingDraft, Tab } from '@shared/data/cache/cacheValueTypes'
import type { ConversationDraftAttachment } from '@shared/types/navigation'

export type PaintingDraftTransfer = Omit<CachePaintingDraft, 'attachments'> & {
  attachments: ConversationDraftAttachment[]
}

/** Transient window handoff data; consumed before the tab enters persisted tab state. */
export type TabTransfer = Tab & { paintingDraft?: PaintingDraftTransfer | null }
