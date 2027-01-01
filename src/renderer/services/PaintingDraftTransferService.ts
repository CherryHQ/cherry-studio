import { isEqual } from 'es-toolkit'

import { cacheService } from '@data/CacheService'
import type { CachePaintingDraft, Tab } from '@shared/data/cache/cacheValueTypes'
import type { TabTransfer } from '@shared/types/tabTransfer'

const IDLE_TTL = 24 * 60 * 60 * 1000

export const getPaintingDraftCacheKey = (tabId: string) => `painting.draft.${tabId}` as const

class PaintingDraftTransferService {
  private readonly draftSnapshots = new Map<string, () => CachePaintingDraft | undefined>()

  register(tabId: string, snapshot: () => CachePaintingDraft | undefined) {
    this.draftSnapshots.set(tabId, snapshot)
    return () => {
      if (this.draftSnapshots.get(tabId) === snapshot) this.draftSnapshots.delete(tabId)
    }
  }

  async snapshot(tab: Tab): Promise<TabTransfer> {
    const snapshot = this.draftSnapshots.get(tab.id)
    const cached = cacheService.get(getPaintingDraftCacheKey(tab.id))
    const draft = snapshot ? snapshot() : cached
    const sent = draft?.sent || (draft && isEqual(cached, { ...draft, sent: true }))
    if (!draft || sent) return { ...tab, paintingDraft: null }
    const attachments = await Promise.all(
      draft.attachments.map(async ({ blob, ...file }) =>
        blob ? { ...file, bytes: new Uint8Array(await blob.arrayBuffer()), mimeType: blob.type } : file
      )
    )
    return { ...tab, paintingDraft: { ...draft, attachments } }
  }

  restore({ paintingDraft, ...tab }: TabTransfer): Tab {
    if (paintingDraft !== undefined) {
      const key = getPaintingDraftCacheKey(tab.id)
      if (paintingDraft && !paintingDraft.sent)
        cacheService.set(
          key,
          {
            ...paintingDraft,
            attachments: paintingDraft.attachments.map(({ bytes, mimeType, ...file }) =>
              bytes ? { ...file, blob: new Blob([new Uint8Array(bytes)], { type: mimeType }) } : file
            )
          },
          IDLE_TTL
        )
      else cacheService.delete(key)
    }
    return tab
  }
}

export const paintingDraftTransferService = new PaintingDraftTransferService()
