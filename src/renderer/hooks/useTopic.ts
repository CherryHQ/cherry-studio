/**
 * Topic helpers and queries:
 *
 *  1. Pure / non-React helpers — `mapApiTopicToRendererTopic` and topic-rename
 *     cache helpers (`startTopicRenaming` / `cancelTopicRenaming` / `finishTopicRenaming`).
 *  2. DataApi / IPC queries — `useTopicById` and `useTopicAutoRenameSync`.
 */

import { cacheService } from '@data/CacheService'
import { useDataChange, useInvalidateCache, useQuery } from '@data/hooks/useDataApi'
import { useIpcOn } from '@renderer/ipc'
import type { Topic as RendererTopic } from '@renderer/types/topic'
import type { Topic } from '@shared/data/types/topic'

export { getTopicMessages } from '@renderer/utils/message/getTopicMessages'

// ─── Tier 1: pure / non-React helpers ─────────────────────────────────────

/**
 * Map a DataApi topic entity into the renderer {@link RendererTopic} shape.
 * Message history is not loaded here — use `getTopicMessages`.
 *
 * Pin state is no longer a topic column; consumers that need "is this pinned?"
 * read the `pin` collection (`useQuery('/pins', { query: { entityType: 'topic' } })`)
 * and check membership. The legacy `pinned` flag on the renderer Topic is
 * always `false` here — consumers reading it directly need to migrate.
 *
 * @deprecated Transitional adapter — call sites should migrate to the DataApi
 * `Topic` shape directly (no `messages[]`, no `pinned` flag — use `/pins`).
 */
export function mapApiTopicToRendererTopic(t: Topic): RendererTopic {
  return {
    id: t.id,
    assistantId: t.assistantId,
    groupId: t.groupId,
    name: t.name ?? '',
    lastActivityAt: t.lastActivityAt,
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
    activeNodeId: t.activeNodeId,
    orderKey: t.orderKey,
    traceId: t.traceId,
    messages: [],
    pinned: false,
    isNameManuallyEdited: t.isNameManuallyEdited
  }
}

/**
 * 开始重命名指定话题
 */
export const startTopicRenaming = (topicId: string) => {
  const currentIds = cacheService.get('topic.renaming') ?? []
  if (!currentIds.includes(topicId)) {
    cacheService.set('topic.renaming', [...currentIds, topicId])
  }
}

/**
 * 取消指定话题的重命名状态
 */
export const cancelTopicRenaming = (topicId: string) => {
  const renamingTopics = cacheService.get('topic.renaming')
  if (renamingTopics && renamingTopics.includes(topicId)) {
    cacheService.set(
      'topic.renaming',
      renamingTopics.filter((id) => id !== topicId)
    )
  }
}

/**
 * 完成重命名指定话题
 */
export const finishTopicRenaming = (topicId: string) => {
  // 1. 立即从 renamingTopics 移除
  cancelTopicRenaming(topicId)

  // 2. 立即添加到 newlyRenamedTopics
  const currentNewlyRenamed = cacheService.get('topic.newly_renamed') ?? []
  cacheService.set('topic.newly_renamed', [...currentNewlyRenamed, topicId])

  // 3. 延迟从 newlyRenamedTopics 移除
  setTimeout(() => {
    const current = cacheService.get('topic.newly_renamed') ?? []
    cacheService.set(
      'topic.newly_renamed',
      current.filter((id) => id !== topicId)
    )
  }, 700)
}

// ─── Tier 2: raw DataApi queries/sync ─────────────────────────────────────

/**
 * Fetch a single topic by id from SQLite via DataApi.
 */
export function useTopicById(topicId: string | undefined) {
  const { data, isLoading, error, refetch, mutate } = useQuery(`/topics/${topicId}`, {
    enabled: !!topicId
  })
  useDataChange(
    '/topics/:id',
    (effects) => {
      if (topicId && effects.some((effect) => !effect.entityIds || effect.entityIds.includes(topicId))) {
        void mutate()
      }
    },
    { routeParams: topicId ? { id: topicId } : undefined }
  )

  return {
    topic: data,
    isLoading,
    error,
    refetch,
    mutate
  }
}

/**
 * Listens for `ai.topic.auto_renamed` and invalidates the renamed
 * topic's SWR cache so the new name shows up without manual refetch.
 */
export function useTopicAutoRenameSync() {
  const invalidate = useInvalidateCache()

  useIpcOn('ai.topic.auto_renamed', ({ topicId }) => void invalidate(['/topics', `/topics/${topicId}`]))
}
