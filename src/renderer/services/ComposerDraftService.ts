import { cacheService } from '@data/CacheService'
import { composerFileTokenIdFromSourceId } from '@renderer/utils/message/composerFileTokenSource'
import type { InferUseCacheValue } from '@shared/data/cache/cacheSchemas'
import type { CacheChatComposerDraft } from '@shared/data/cache/cacheValueTypes'

type ChatDraftKey = `chat.composer_draft.${string}`

interface ChatSubmission {
  key: ChatDraftKey
  revision: CacheChatComposerDraft | undefined
  images: Set<string>
}

export type ComposerDraftKey = ChatDraftKey | `agent.composer_draft.session_${string}`

const IDLE_TTL = 24 * 60 * 60 * 1000

class ComposerDraftService {
  private readonly compositions = new Map<ComposerDraftKey, { count: number; deferred: (() => void)[] }>()
  private readonly pending = new Set<ChatSubmission>()
  private readonly temporaryEdits = new Map<ComposerDraftKey, Set<symbol>>()
  private readonly editors = new Map<ComposerDraftKey, number>()
  private readonly cachePins = new Map<ComposerDraftKey, () => void>()

  read<K extends ComposerDraftKey>(key: K) {
    return cacheService.get(key)
  }

  subscribe(key: ComposerDraftKey, notify: () => void) {
    return cacheService.subscribe(key, notify)
  }

  write<K extends ComposerDraftKey>(key: K, draft: InferUseCacheValue<K>) {
    cacheService.set(key, draft, this.editors.has(key) ? undefined : IDLE_TTL)
    // CacheService keeps the previous object for an equal write.
    return this.read(key)
  }

  beginComposition(key: ComposerDraftKey) {
    const composition = this.compositions.get(key) ?? { count: 0, deferred: [] }
    composition.count++
    this.compositions.set(key, composition)
    return () => {
      if (--composition.count) return
      this.compositions.delete(key)
      for (const apply of composition.deferred) apply()
    }
  }

  afterComposition(key: ComposerDraftKey, apply: () => void) {
    const composition = this.compositions.get(key)
    if (composition) composition.deferred.push(apply)
    else apply()
  }

  beginChatSubmission(key: ChatDraftKey) {
    const pending: ChatSubmission = { key, revision: this.read(key), images: new Set() }
    this.pending.add(pending)

    return (accepted: boolean) => {
      if (!accepted) {
        this.pending.delete(pending)
        return
      }
      this.afterComposition(key, () => {
        this.pending.delete(pending)
        const current = this.read(key)
        if (!current || current !== pending.revision) return
        const files = current.files.filter((file) => pending.images.has(file.fileTokenSourceId))
        const keep = new Set(files.map((file) => composerFileTokenIdFromSourceId(file.fileTokenSourceId)))
        const tokens = current.tokens
          .filter((token) => token.kind === 'file' && keep.has(token.id))
          .map((token, index) => ({ ...token, index, textOffset: 0 }))
        const clearSingleModelDraft = !current.modelMultiSelectMode && tokens.length === 0 && files.length === 0
        this.write(key, {
          ...current,
          text: '',
          tokens,
          files,
          mentionedModelIds: clearSingleModelDraft ? [] : current.mentionedModelIds
        })
      })
    }
  }

  // A generated image is the only edit that can advance a pending submission's revision.
  appendChatImage(key: ChatDraftKey, next: CacheChatComposerDraft, fileId: string) {
    const previous = this.read(key)
    const revision = this.write(key, next)
    for (const pending of this.pending) {
      if (pending.key !== key || pending.revision !== previous) continue
      pending.revision = revision
      pending.images.add(fileId)
    }
    return revision
  }

  protectEdit(key: ComposerDraftKey) {
    const edit = Symbol()
    const edits = this.temporaryEdits.get(key) ?? new Set()
    this.temporaryEdits.set(key, edits)
    edits.add(edit)
    return () => {
      if (edits.delete(edit) && !edits.size) this.temporaryEdits.delete(key)
    }
  }

  hasEdit(key: ComposerDraftKey) {
    return this.temporaryEdits.has(key)
  }

  retain(key: ComposerDraftKey) {
    const count = this.editors.get(key) ?? 0
    this.editors.set(key, count + 1)
    if (count === 0) {
      this.cachePins.set(key, cacheService.retain(key))
      if (cacheService.hasTTL(key)) this.refreshExpiry(key)
    }
    let released = false
    return () => {
      if (released) return
      released = true
      const current = this.editors.get(key)
      if (!current) return
      const remaining = current - 1
      if (remaining > 0) {
        this.editors.set(key, remaining)
      } else {
        this.editors.delete(key)
        // Re-arm the 24h idle expiry before releasing the pin so the draft stays protected.
        this.refreshExpiry(key)
        this.cachePins.get(key)?.()
        this.cachePins.delete(key)
      }
    }
  }

  private refreshExpiry(key: ComposerDraftKey) {
    const current = this.read(key)
    if (current) this.write(key, current)
  }
}

export const composerDraftService = new ComposerDraftService()
