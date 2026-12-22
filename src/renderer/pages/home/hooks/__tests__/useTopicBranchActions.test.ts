import { MockCacheUtils } from '@test-mocks/renderer/CacheService'
import { MockUseDataApiUtils, mockUseMutation } from '@test-mocks/renderer/useDataApi'
import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { readChatMessageEditDraft, writeChatMessageEditDraft } from '@renderer/services/chatMessageEditCache'

vi.mock('@renderer/hooks/useTopicStreamStatus', () => ({
  useTopicStreamStatus: () => ({ isPending: false, status: 'idle' })
}))

import { useTopicBranchActions } from '../useTopicBranchActions'

describe('useTopicBranchActions', () => {
  beforeEach(() => {
    MockCacheUtils.resetMocks()
    MockUseDataApiUtils.resetMocks()
    vi.clearAllMocks()
  })

  it('clears a cached edit draft when branch deletion removes the message being edited', async () => {
    const deleteBranchTrigger = vi.fn().mockResolvedValue({ deletedIds: ['branch-root', 'branch-child'] })
    MockUseDataApiUtils.mockMutationWithTrigger('DELETE', '/messages/:id/branch', deleteBranchTrigger)

    writeChatMessageEditDraft('topic-1', {
      message: { id: 'branch-child', topicId: 'topic-1', role: 'user' },
      parts: [{ type: 'text', text: 'original' }],
      text: 'edited branch child',
      tokens: [],
      files: [],
      knowledgeBaseIds: []
    })

    const { result } = renderHook(() => useTopicBranchActions('topic-1'))
    await act(() => result.current.deleteBranch('branch-root', false))

    expect(deleteBranchTrigger).toHaveBeenCalledExactlyOnceWith({
      params: { id: 'branch-root' },
      query: { topicId: 'topic-1' }
    })
    expect(mockUseMutation).toHaveBeenCalled()
    expect(readChatMessageEditDraft('topic-1')).toBeNull()
  })

  it('keeps an unrelated edit draft intact when deleting another branch', async () => {
    const deleteBranchTrigger = vi.fn().mockResolvedValue({ deletedIds: ['other-branch'] })
    MockUseDataApiUtils.mockMutationWithTrigger('DELETE', '/messages/:id/branch', deleteBranchTrigger)

    writeChatMessageEditDraft('topic-1', {
      message: { id: 'keep-me', topicId: 'topic-1', role: 'user' },
      parts: [{ type: 'text', text: 'original' }],
      text: 'still editing',
      tokens: [],
      files: [],
      knowledgeBaseIds: []
    })

    const { result } = renderHook(() => useTopicBranchActions('topic-1'))
    await act(() => result.current.deleteBranch('other-branch', false))

    expect(readChatMessageEditDraft('topic-1')?.text).toBe('still editing')
  })
})
