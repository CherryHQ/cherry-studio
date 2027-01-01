import { isEqual } from 'es-toolkit'

import { cacheService } from '@data/CacheService'
import type { CacheComposerAttachment, CachePaintingDraft, Tab } from '@shared/data/cache/cacheValueTypes'
import type { ConversationDraftAttachment } from '@shared/types/navigation'
import type { PaintingDraftTransfer, TabTransfer } from '@shared/types/tabTransfer'

const IDLE_TTL = 24 * 60 * 60 * 1000
const FNV64_MASK = 0xffffffffffffffffn
const FNV64_PRIME = 0x100000001b3n
const FNV64_OFFSET_1 = 0xcbf29ce484222325n
const FNV64_OFFSET_2 = 0xaf63dc4c8601ec8cn

type PaintingDraftLike = CachePaintingDraft | PaintingDraftTransfer
type PaintingDraftAttachmentLike = CacheComposerAttachment | ConversationDraftAttachment

export const getPaintingDraftCacheKey = (tabId: string) => `painting.draft.${tabId}` as const
export const getPaintingDraftSentKey = (draftId: string) => `painting.draft_sent.${draftId}` as const

function canonicalizeValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(canonicalizeValue)
  const sorted: Record<string, unknown> = {}
  for (const key of Object.keys(value).sort()) {
    const entry = (value as Record<string, unknown>)[key]
    if (entry !== undefined) sorted[key] = canonicalizeValue(entry)
  }
  return sorted
}

function normalizeAttachment(attachment: PaintingDraftAttachmentLike) {
  const mimeType =
    'blob' in attachment && attachment.blob
      ? attachment.blob.type
      : 'mimeType' in attachment
        ? attachment.mimeType
        : undefined
  return {
    fileTokenSourceId: attachment.fileTokenSourceId,
    path: attachment.path,
    name: attachment.name,
    origin_name: attachment.origin_name,
    ext: attachment.ext,
    size: attachment.size,
    type: attachment.type,
    composerFileKind: attachment.composerFileKind,
    mimeType
  }
}

function hash128Hex(input: string): string {
  let h1 = FNV64_OFFSET_1
  let h2 = FNV64_OFFSET_2
  for (let i = 0; i < input.length; i += 1) {
    const code = BigInt(input.charCodeAt(i))
    h1 = ((h1 ^ code) * FNV64_PRIME) & FNV64_MASK
    h2 = ((h2 ^ (code + BigInt(i + 1))) * FNV64_PRIME) & FNV64_MASK
  }
  return `${h1.toString(16).padStart(16, '0')}${h2.toString(16).padStart(16, '0')}`
}

function getPaintingDraftFingerprint(draft: PaintingDraftLike): string {
  return hash128Hex(
    JSON.stringify({
      id: draft.id,
      mode: draft.mode,
      prompt: draft.prompt,
      params: canonicalizeValue(draft.params ?? {}),
      requestTimeoutMs: draft.requestTimeoutMs,
      maskDataUrl: draft.maskDataUrl,
      providerId: draft.providerId,
      model: draft.model,
      attachments: draft.attachments.map(normalizeAttachment)
    })
  )
}

class PaintingDraftTransferService {
  private readonly draftSnapshots = new Map<string, () => CachePaintingDraft | undefined>()

  register(tabId: string, snapshot: () => CachePaintingDraft | undefined) {
    this.draftSnapshots.set(tabId, snapshot)
    return () => {
      if (this.draftSnapshots.get(tabId) === snapshot) this.draftSnapshots.delete(tabId)
    }
  }

  markSent(draft: CachePaintingDraft): void {
    cacheService.setShared(getPaintingDraftSentKey(draft.id), getPaintingDraftFingerprint(draft), IDLE_TTL)
  }

  isSent(draft: PaintingDraftLike, cached?: CachePaintingDraft | null): boolean {
    if (draft.sent) return true
    if (cached && isEqual(cached, { ...draft, sent: true })) return true
    return cacheService.getShared(getPaintingDraftSentKey(draft.id)) === getPaintingDraftFingerprint(draft)
  }

  async snapshot(tab: Tab): Promise<TabTransfer> {
    const snapshot = this.draftSnapshots.get(tab.id)
    const cached = cacheService.get(getPaintingDraftCacheKey(tab.id))
    const draft = snapshot ? snapshot() : cached
    if (!draft || this.isSent(draft, cached)) return { ...tab, paintingDraft: null }
    const attachments = await Promise.all(
      draft.attachments.map(async ({ blob, ...file }) =>
        blob ? { ...file, bytes: new Uint8Array(await blob.arrayBuffer()), mimeType: blob.type } : file
      )
    )
    if (this.isSent(draft, cacheService.get(getPaintingDraftCacheKey(tab.id)))) return { ...tab, paintingDraft: null }
    return { ...tab, paintingDraft: { ...draft, attachments } }
  }

  restore({ paintingDraft, ...tab }: TabTransfer): Tab {
    if (paintingDraft !== undefined) {
      const key = getPaintingDraftCacheKey(tab.id)
      if (paintingDraft && !this.isSent(paintingDraft))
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
