import { expect, it } from 'vitest'

import {
  isPendingAssistantMessage,
  isReferenceHistoryRow,
  isSettledAssistantReply,
  isTaskRunForkReply,
  isWithdrawnUserInput
} from '../agentSessionRunHistory'

it('classifies history rows once for reference history and operation boundaries', () => {
  expect(isWithdrawnUserInput({ role: 'user', status: 'paused' })).toBe(true)
  expect(isWithdrawnUserInput({ role: 'assistant', status: 'paused' })).toBe(false)
  expect(isPendingAssistantMessage({ role: 'assistant', status: 'pending' })).toBe(true)
  expect(isPendingAssistantMessage({ role: 'assistant', status: 'streaming' })).toBe(true)
  expect(isSettledAssistantReply({ role: 'assistant', status: 'error' })).toBe(true)
  expect(isSettledAssistantReply({ role: 'assistant', status: 'pending' })).toBe(false)
  expect(isSettledAssistantReply({ role: 'assistant', status: 'streaming' })).toBe(false)
  expect(isTaskRunForkReply({ role: 'assistant', status: 'success' })).toBe(true)
  expect(isTaskRunForkReply({ role: 'assistant', status: 'error' })).toBe(false)

  expect(isReferenceHistoryRow({ role: 'user', status: 'success' })).toBe(true)
  expect(isReferenceHistoryRow({ role: 'user', status: 'paused' })).toBe(false)
  expect(isReferenceHistoryRow({ role: 'assistant', status: 'pending' })).toBe(false)
  expect(isReferenceHistoryRow({ role: 'assistant', status: 'success', deliveryStatus: 'accepted' })).toBe(false)
  expect(isReferenceHistoryRow({ role: 'assistant', status: 'success', deliveryStatus: 'consumed' })).toBe(true)
  expect(isReferenceHistoryRow({ role: 'system', status: 'success' })).toBe(false)
})
