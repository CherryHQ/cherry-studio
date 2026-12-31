import type { Editor } from '@tiptap/core'
import type { Node as ProseMirrorNode } from '@tiptap/pm/model'
import { MousePointerClick } from 'lucide-react'
import { useCallback, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { dataApiService } from '@data/DataApiService'
import { toast } from '@renderer/services/toast'

import { serializeComposerDocument } from '../../composerDraft'
import { COMPOSER_TOKEN_NODE_NAME } from '../../ComposerTokenNode'
import type { ComposerSuggestionItem } from '../../quickPanel'
import { fetchEntityReferencePromptText } from './entityReferenceContext'

const REFERENCE_RESULT_LIMIT = 50
// List endpoints page pinned-first in manual order, so recency sorting happens client-side
// over the first page; entities beyond it are reachable by typing a name query instead.
const REFERENCE_LIST_FETCH_LIMIT = 200
const referenceTokenId = (id: string) => `reference:session:${id}`

interface EntityReferenceHit {
  id: string
  title: string
  subtitle?: string
  agentId: string | null
}

async function fetchReferenceHits(q: string): Promise<EntityReferenceHit[]> {
  if (!q) {
    // Empty query lists every session (most recently active first); /search/entities
    // requires a non-empty q, so the plain list endpoint backs the initial panel.
    const page = await dataApiService.get('/agent-sessions', { query: { limit: REFERENCE_LIST_FETCH_LIMIT } })
    return page.items
      .toSorted((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt))
      .slice(0, REFERENCE_RESULT_LIMIT)
      .map((session) => ({ id: session.id, title: session.name, agentId: session.agentId }))
  }

  const response = await dataApiService.get('/search/entities', {
    query: { q, types: ['session'], limitPerType: REFERENCE_RESULT_LIMIT }
  })
  const hits: EntityReferenceHit[] = []
  for (const group of response.groups) {
    if (group.type === 'session') {
      for (const hit of group.items) {
        hits.push({ id: hit.id, title: hit.title, subtitle: hit.subtitle, agentId: hit.target.agentId })
      }
    }
  }
  return hits
}

/**
 * Fills the placeholder reference token with the loaded transcript (or removes it when
 * `promptText` is null). A no-op once the draft no longer holds the token — the message was
 * sent, the draft was cleared, or the user deleted the chip — so a late transcript can never
 * land in an unrelated draft.
 */
function settlePendingReferenceToken(editor: Editor, tokenId: string, promptText: string | null) {
  if (editor.isDestroyed) return

  const matches: Array<{ position: number; node: ProseMirrorNode }> = []
  editor.state.doc.descendants((node, position) => {
    if (node.type.name === COMPOSER_TOKEN_NODE_NAME && node.attrs.id === tokenId) {
      matches.push({ position, node })
    }
  })
  const match = matches[0]
  if (!match) return

  const transaction = editor.state.tr
  if (promptText === null) {
    transaction.delete(match.position, match.position + match.node.nodeSize)
  } else {
    transaction.setNodeMarkup(match.position, undefined, { ...match.node.attrs, promptText })
  }
  editor.view.dispatch(transaction)
}

export interface EntityReferenceMentionOptions {
  /** The current session's id, excluded from results to avoid self-reference. */
  excludeId?: string
}

export interface EntityReferenceMentionItems {
  getItems: (options: { query: string; editor: Editor }) => Promise<ComposerSuggestionItem[]>
  /** True while a picked reference is still loading; the host composer must block sending. */
  hasPendingReference: boolean
}

/**
 * Builds the `@`-mention items that reference past sessions: an empty query lists the
 * most recently active sessions (via `/agent-sessions`), a non-empty query searches by
 * name (via `/search/entities`). Picking an item inserts a `reference` composer token at once
 * and fills it in place with the session's transcript when it loads. Consumed by the agent
 * composer's `@` file panel via `getAdditionalItems`.
 */
export function useEntityReferenceMentionItems({
  excludeId
}: EntityReferenceMentionOptions): EntityReferenceMentionItems {
  const { t } = useTranslation()
  const stateRef = useRef({ excludeId, t })
  stateRef.current = { excludeId, t }
  const [pendingCount, setPendingCount] = useState(0)

  const getItems = useCallback(
    async ({ query, editor }: { query: string; editor: Editor }): Promise<ComposerSuggestionItem[]> => {
      const { excludeId, t } = stateRef.current
      const icon = <MousePointerClick size={16} />
      const untitledLabel = t('agent.session.new')

      const hits = await fetchReferenceHits(query.trim())
      const insertedTokenIds = new Set(serializeComposerDocument(editor).tokens.map((token) => token.id))

      const items = hits
        .filter((hit) => hit.id !== excludeId)
        .map((hit): ComposerSuggestionItem => {
          const tokenId = referenceTokenId(hit.id)
          const title = hit.title.trim() || untitledLabel
          return {
            id: tokenId,
            label: title,
            description: hit.subtitle,
            icon,
            filterText: `${title} ${hit.subtitle ?? ''}`,
            disabled: insertedTokenIds.has(tokenId),
            command: ({ editor }) => {
              const draft = serializeComposerDocument(editor)
              if (draft.tokens.some((token) => token.id === tokenId)) return

              // Insert synchronously so the chip is bound to this draft and position; the
              // transcript fills it in place later. Sending stays blocked until then, so a
              // message can never go out holding an empty reference.
              editor
                .chain()
                .focus()
                .insertComposerToken({
                  id: tokenId,
                  kind: 'reference',
                  label: title,
                  description: hit.subtitle ? `${title} · ${hit.subtitle}` : title,
                  promptText: '',
                  payload: { entityType: 'session', id: hit.id, name: title }
                })
                .insertContent(' ')
                .run()
              setPendingCount((count) => count + 1)

              void (async () => {
                try {
                  const promptText = await fetchEntityReferencePromptText({
                    entityType: 'session',
                    id: hit.id,
                    name: title,
                    agentId: hit.agentId
                  })
                  settlePendingReferenceToken(editor, tokenId, promptText)
                } catch {
                  settlePendingReferenceToken(editor, tokenId, null)
                  toast.error(t('chat.input.reference_panel.load_failed'))
                } finally {
                  setPendingCount((count) => count - 1)
                }
              })()
            }
          }
        })

      return items
    },
    []
  )

  return { getItems, hasPendingReference: pendingCount > 0 }
}
