import { type RefObject, useMemo, useRef, useState } from 'react'
import type { SWRInfiniteKeyedMutator } from 'swr/infinite'

import { useInvalidateCache, useMutation, type useWriteInfiniteCache } from '@data/hooks/useDataApi'
import type {
  BranchMessage,
  BranchMessagesResponse,
  CherryUIMessage,
  Message as SharedMessage
} from '@shared/data/types/message'

/** Drop messages matching `removedIds` from items and sibling groups. */
function branchWithoutIds(items: BranchMessage[], removedIds: Set<string>): BranchMessage[] {
  return items
    .filter((item) => !removedIds.has(item.message.id))
    .map((item) =>
      item.siblingsGroup ? { ...item, siblingsGroup: item.siblingsGroup.filter((s) => !removedIds.has(s.id)) } : item
    )
}

function reservedUIMessageToBranchMessage(topicId: string, message: CherryUIMessage): BranchMessage {
  const metadata = message.metadata ?? {}
  const createdAt = metadata.createdAt ?? new Date().toISOString()
  return {
    message: {
      id: message.id,
      topicId,
      parentId: metadata.parentId ?? null,
      role: message.role,
      data: {
        parts: message.parts ?? [],
        modelSelection: metadata.modelSelection
      },
      searchableText: '',
      status:
        metadata.status ?? (message.role === 'assistant' && (message.parts?.length ?? 0) === 0 ? 'pending' : 'success'),
      siblingsGroupId: metadata.siblingsGroupId ?? 0,
      modelId: metadata.modelId ?? null,
      messageSnapshot: metadata.messageSnapshot ?? null,
      stats: metadata.stats ?? null,
      createdAt,
      updatedAt: createdAt
    }
  }
}

export interface UseTopicMessagesCacheParams {
  topicId: string
  mutate: SWRInfiniteKeyedMutator<BranchMessagesResponse[]>
  writeCache?: ReturnType<typeof useWriteInfiniteCache<'/topics/:topicId/messages'>>
}

export function getTopicBranchCachePaths(topicId: string) {
  const messagesCachePath = `/topics/${topicId}/messages` as const
  const treeCachePath = `/topics/${topicId}/tree` as const
  return [messagesCachePath, treeCachePath]
}

interface TopicMessagesCacheDeps {
  topicId: string
  mutate: SWRInfiniteKeyedMutator<BranchMessagesResponse[]>
  writeCache?: ReturnType<typeof useWriteInfiniteCache<'/topics/:topicId/messages'>>
  invalidateCache: ReturnType<typeof useInvalidateCache>
  branchCachePaths: ReturnType<typeof getTopicBranchCachePaths>
  rawDeleteMessageTrigger: ReturnType<typeof useMutation<'/messages/:id', 'DELETE'>>['trigger']
  rawDeleteMessageGroupTrigger: ReturnType<typeof useMutation<'/messages/:id/reply-group', 'DELETE'>>['trigger']
  rawPatchMessageTrigger: ReturnType<typeof useMutation<'/messages/:id', 'PATCH'>>['trigger']
  rawCreateSiblingTrigger: ReturnType<typeof useMutation<'/messages/:id/siblings', 'POST'>>['trigger']
  rawCreateMessageTrigger: ReturnType<typeof useMutation<'/topics/:topicId/messages', 'POST'>>['trigger']
  rawSetActiveNodeTrigger: ReturnType<typeof useMutation<'/topics/:id/active-node', 'PUT'>>['trigger']
}

function createTopicMessagesCacheActions(depsRef: RefObject<TopicMessagesCacheDeps>) {
  const updateTopicPages = async (
    updater: (pages: BranchMessagesResponse[] | undefined) => BranchMessagesResponse[] | undefined
  ) => {
    const { writeCache, mutate } = depsRef.current
    if (writeCache) {
      await writeCache(updater)
      return
    }
    await mutate(updater, { revalidate: false })
  }

  const refreshOriginatingTopicCache = async () => {
    const { invalidateCache, branchCachePaths } = depsRef.current
    await invalidateCache(branchCachePaths).catch(() => undefined)
  }

  return {
    branchWithoutIds,
    seedOptimisticBranch: async (transform: (items: BranchMessage[]) => BranchMessage[]) => {
      await updateTopicPages((pages) => {
        if (!pages) return pages
        return pages.map((page) => ({ ...page, items: transform(page.items) }))
      })
    },
    seedReservedMessages: async (messages: CherryUIMessage[], options: { preserveActiveNode?: boolean } = {}) => {
      const reservedItems = messages.map((message) =>
        reservedUIMessageToBranchMessage(depsRef.current.topicId, message)
      )
      if (reservedItems.length === 0) return

      await updateTopicPages((pages) => {
        const currentPages = pages?.length
          ? pages
          : [{ items: [], nextCursor: undefined, activeNodeId: null, assistantId: null, rootId: null }]
        const reservedById = new Map(reservedItems.map((item) => [item.message.id, item.message]))
        const consumedIds = new Set<string>()
        let replaced = false
        const nextPages = currentPages.map((page) => ({
          ...page,
          items: page.items.map((item) => {
            const replacement = reservedById.get(item.message.id)
            let siblingsChanged = false
            const siblingsGroup = item.siblingsGroup?.map((sibling) => {
              const siblingReplacement = reservedById.get(sibling.id)
              if (!siblingReplacement) return sibling
              consumedIds.add(sibling.id)
              replaced = true
              siblingsChanged = true
              return siblingReplacement
            })
            if (replacement) {
              consumedIds.add(item.message.id)
              replaced = true
            }
            if (!replacement && !siblingsChanged) return item
            return {
              ...item,
              message: replacement ?? item.message,
              ...(siblingsGroup ? { siblingsGroup } : {})
            }
          })
        }))
        const newItems = reservedItems.filter((item) => !consumedIds.has(item.message.id))
        if (!replaced && newItems.length === 0) return pages

        const firstPage = nextPages[0]
        nextPages[0] = {
          ...firstPage,
          items: [...firstPage.items, ...newItems],
          // In-place retry and live-group append reservations must never move the active branch.
          activeNodeId:
            newItems.length > 0 && !options.preserveActiveNode
              ? (newItems.at(-1)?.message.id ?? firstPage.activeNodeId)
              : firstPage.activeNodeId
        }
        return nextPages
      })
    },
    patchMessageInBranch: async (messageId: string, patch: Partial<SharedMessage>) => {
      await updateTopicPages((pages) => {
        if (!pages) return pages
        let mutated = false
        const next = pages.map((page) => {
          const idx = page.items.findIndex((item) => item.message.id === messageId)
          if (idx === -1) return page
          mutated = true
          const items = page.items.slice()
          items[idx] = { ...items[idx], message: { ...items[idx].message, ...patch } }
          return { ...page, items }
        })
        return mutated ? next : pages
      })
    },
    rollbackBranch: async () => {
      const { writeCache, invalidateCache, branchCachePaths, mutate } = depsRef.current
      if (writeCache) {
        await invalidateCache(branchCachePaths)
        return
      }
      await mutate()
    },
    deleteMessageTrigger: (async (args) => {
      const result = await depsRef.current.rawDeleteMessageTrigger(args)
      await refreshOriginatingTopicCache()
      return result
    }) as TopicMessagesCacheDeps['rawDeleteMessageTrigger'],
    deleteMessageGroupTrigger: (async (args) => {
      const result = await depsRef.current.rawDeleteMessageGroupTrigger(args)
      await refreshOriginatingTopicCache()
      return result
    }) as TopicMessagesCacheDeps['rawDeleteMessageGroupTrigger'],
    patchMessageTrigger: (async (args) => {
      const result = await depsRef.current.rawPatchMessageTrigger(args)
      await refreshOriginatingTopicCache()
      return result
    }) as TopicMessagesCacheDeps['rawPatchMessageTrigger'],
    createSiblingTrigger: (async (args) => {
      const result = await depsRef.current.rawCreateSiblingTrigger(args)
      await refreshOriginatingTopicCache()
      return result
    }) as TopicMessagesCacheDeps['rawCreateSiblingTrigger'],
    createMessageTrigger: (async (args) => {
      const result = await depsRef.current.rawCreateMessageTrigger(args)
      await refreshOriginatingTopicCache()
      return result
    }) as TopicMessagesCacheDeps['rawCreateMessageTrigger'],
    setActiveNodeTrigger: (async (args) => {
      const result = await depsRef.current.rawSetActiveNodeTrigger(args)
      await refreshOriginatingTopicCache()
      return result
    }) as TopicMessagesCacheDeps['rawSetActiveNodeTrigger']
  }
}

export function useTopicMessagesCache({ topicId, mutate, writeCache }: UseTopicMessagesCacheParams) {
  const invalidateCache = useInvalidateCache()
  const branchCachePaths = useMemo(() => getTopicBranchCachePaths(topicId), [topicId])
  const { trigger: rawDeleteMessageTrigger } = useMutation('DELETE', '/messages/:id')
  const { trigger: rawDeleteMessageGroupTrigger } = useMutation('DELETE', '/messages/:id/reply-group')
  const { trigger: rawPatchMessageTrigger } = useMutation('PATCH', '/messages/:id')
  const { trigger: rawCreateSiblingTrigger } = useMutation('POST', '/messages/:id/siblings')
  const { trigger: rawCreateMessageTrigger } = useMutation('POST', '/topics/:topicId/messages')
  const { trigger: rawSetActiveNodeTrigger } = useMutation('PUT', '/topics/:id/active-node')

  const depsRef = useRef<TopicMessagesCacheDeps>({
    topicId,
    mutate,
    writeCache,
    invalidateCache,
    branchCachePaths,
    rawDeleteMessageTrigger,
    rawDeleteMessageGroupTrigger,
    rawPatchMessageTrigger,
    rawCreateSiblingTrigger,
    rawCreateMessageTrigger,
    rawSetActiveNodeTrigger
  })
  depsRef.current = {
    topicId,
    mutate,
    writeCache,
    invalidateCache,
    branchCachePaths,
    rawDeleteMessageTrigger,
    rawDeleteMessageGroupTrigger,
    rawPatchMessageTrigger,
    rawCreateSiblingTrigger,
    rawCreateMessageTrigger,
    rawSetActiveNodeTrigger
  }

  const [actions] = useState(() => createTopicMessagesCacheActions(depsRef))
  return actions
}
