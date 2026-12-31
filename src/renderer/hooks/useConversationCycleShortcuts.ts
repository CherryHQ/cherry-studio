import { useCommandHandler } from '@renderer/hooks/command'
import { useIsActiveTab } from '@renderer/hooks/tab'
import { type CycleableConversation, getAdjacentConversation } from '@renderer/utils/conversationCycle'

interface Options<T extends CycleableConversation> {
  conversations: readonly T[]
  activeId: string | null | undefined
  /**
   * False while the source is still cold-loading. The list is then a progressive snapshot, and
   * cycling it lands on the wrong neighbour or stops early, so the shortcuts stay inert until a
   * complete snapshot exists.
   */
  isComplete?: boolean
  onSelect: (conversation: T) => void
}

/** Binds the next/previous conversation shortcuts for the active tab's conversation list. */
export function useConversationCycleShortcuts<T extends CycleableConversation>({
  conversations,
  activeId,
  isComplete = true,
  onSelect
}: Options<T>): void {
  const isActiveTab = useIsActiveTab()

  const cycle = (direction: 'next' | 'prev') => {
    if (!isComplete) return
    const target = getAdjacentConversation(conversations, activeId, direction)
    if (target) onSelect(target)
  }

  useCommandHandler('chat.conversation.next', () => cycle('next'), { enabled: isActiveTab })
  useCommandHandler('chat.conversation.prev', () => cycle('prev'), { enabled: isActiveTab })
}
