import { renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { MessageListItem } from '../../types'

const mocks = vi.hoisted(() => ({
  classifyErrorByAI: vi.fn(),
  diagnosisModuleEvaluated: vi.fn(),
  errorDetailModuleEvaluated: vi.fn(),
  showErrorDetailPopup: vi.fn()
}))

vi.mock('@renderer/utils/errorDiagnosis', () => {
  mocks.diagnosisModuleEvaluated()
  return { classifyErrorByAI: mocks.classifyErrorByAI }
})

vi.mock('@renderer/components/ErrorDetailModal', () => {
  mocks.errorDetailModuleEvaluated()
  return { showErrorDetailPopup: mocks.showErrorDetailPopup }
})

const { useMessageErrorActions } = await import('../useMessageErrorActions')
const modulesEvaluatedDuringHookImport = {
  diagnosis: mocks.diagnosisModuleEvaluated.mock.calls.length,
  errorDetail: mocks.errorDetailModuleEvaluated.mock.calls.length
}

describe('useMessageErrorActions', () => {
  beforeEach(() => {
    mocks.classifyErrorByAI.mockReset()
    mocks.showErrorDetailPopup.mockReset()
    vi.clearAllMocks()
  })

  it('loads hook action implementations only when invoked', async () => {
    const message = {
      id: 'message-1',
      role: 'assistant',
      topicId: 'topic-1',
      createdAt: '2026-01-01T00:00:00.000Z',
      status: 'error'
    } satisfies MessageListItem
    const error = { message: 'provider unavailable', name: 'ProviderError', stack: '' }
    mocks.classifyErrorByAI.mockResolvedValueOnce('AI summary')

    const { result } = renderHook(() => useMessageErrorActions({ getDoctorSubject: () => undefined }))

    expect(modulesEvaluatedDuringHookImport).toEqual({ diagnosis: 0, errorDetail: 0 })

    await result.current.openErrorDetail?.({ message, partId: 'part-1', error })
    expect(mocks.errorDetailModuleEvaluated).toHaveBeenCalledOnce()

    await expect(
      result.current.diagnoseMessageError?.({ message, partId: 'part-1', error, language: 'en-US' })
    ).resolves.toBe('AI summary')
    expect(mocks.diagnosisModuleEvaluated).toHaveBeenCalledOnce()
    expect(mocks.errorDetailModuleEvaluated).toHaveBeenCalledOnce()
  })

  it('keeps the Agent identity when its runtime error has no model fields', async () => {
    const message = {
      id: 'message-1',
      role: 'assistant',
      topicId: 'agent-session:session-1',
      createdAt: '2026-01-01T00:00:00.000Z',
      status: 'error'
    } satisfies MessageListItem
    const traceAttemptId = '9bbafab1-06ad-488d-8538-4533e96fef35'
    const error = { message: 'runtime failed', name: 'AgentRuntimeError', stack: '', traceAttemptId }
    const diagnosticReport = { location: 'Agent conversation' }
    const getDoctorSubject = () => ({ kind: 'agent' as const, agentId: 'agent-1' })
    const { result } = renderHook(() => useMessageErrorActions({ diagnosticReport, getDoctorSubject }))

    await result.current.openErrorDetail?.({ message, partId: 'message-1-part-0', error })

    expect(mocks.showErrorDetailPopup).toHaveBeenCalledWith(
      expect.objectContaining({
        subject: { kind: 'agent', agentId: 'agent-1' },
        incident: { topicId: message.topicId, messageId: message.id, traceAttemptId },
        diagnosticReport,
        error
      })
    )
  })

  it('passes the final failure to the adapter and opens details for the same model', async () => {
    const message = {
      id: 'm',
      role: 'assistant',
      topicId: 't',
      createdAt: '',
      status: 'error',
      modelId: 'primary::original'
    } satisfies MessageListItem
    const error = {
      name: 'AI_APICallError',
      message: 'Tool rejected',
      stack: null,
      statusCode: 400,
      providerId: 'backup',
      modelId: 'last'
    }
    const subject = { kind: 'chat', providerId: 'backup', modelId: 'last' } as const
    const getDoctorSubject = vi.fn(() => subject)
    const { result } = renderHook(() => useMessageErrorActions({ getDoctorSubject }))
    await result.current.openErrorDetail?.({ message, partId: 'part', error })
    expect(getDoctorSubject).toHaveBeenCalledWith(message, error)
    expect(mocks.showErrorDetailPopup).toHaveBeenCalledWith(
      expect.objectContaining({ subject, diagnosisContext: { providerId: 'backup', modelId: 'last' } })
    )
  })
})
