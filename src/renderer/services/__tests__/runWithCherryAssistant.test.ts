import { beforeEach, describe, expect, it, vi } from 'vitest'

import { popup } from '@renderer/services/popup'
import { aiErrorCodes } from '@shared/ipc/errors/ai'
import { IpcError } from '@shared/ipc/errors/IpcError'

const mocks = vi.hoisted(() => ({ ipcRequest: vi.fn() }))
vi.mock('@renderer/ipc', () => ({ ipcApi: { request: mocks.ipcRequest } }))

import { runWithCherryAssistant } from '../runWithCherryAssistant'

const assistantMissing = () => new IpcError(aiErrorCodes.AI_AGENT_ASSISTANT_MISSING, 'Cherry Assistant is not active')

describe('runWithCherryAssistant', () => {
  beforeEach(() => {
    mocks.ipcRequest.mockReset().mockResolvedValue({ agentId: 'assistant', outcome: 'created' })
  })

  it('runs the action without asking while the Assistant is there', async () => {
    const action = vi.fn().mockResolvedValue(undefined)

    await runWithCherryAssistant(action)

    expect(action).toHaveBeenCalledOnce()
    expect(popup.confirm).not.toHaveBeenCalled()
    expect(mocks.ipcRequest).not.toHaveBeenCalled()
  })

  it('adds the Assistant back once confirmed, then completes the same action', async () => {
    const action = vi.fn().mockRejectedValueOnce(assistantMissing()).mockResolvedValue(undefined)

    await runWithCherryAssistant(action)

    expect(mocks.ipcRequest.mock.calls).toEqual([['ai.agent.assistant.add_back', { createSession: false }]])
    expect(action).toHaveBeenCalledTimes(2)
    expect(mocks.ipcRequest.mock.invocationCallOrder[0]).toBeLessThan(action.mock.invocationCallOrder[1])
  })

  it('changes nothing when the user declines', async () => {
    vi.mocked(popup.confirm).mockResolvedValueOnce(false)
    const action = vi.fn().mockRejectedValue(assistantMissing())

    await expect(runWithCherryAssistant(action)).resolves.toBeUndefined()

    // Someone who removed the Assistant on purpose sees a question, not a warning.
    expect(popup.confirm).toHaveBeenCalledWith(expect.objectContaining({ icon: null }))
    expect(action).toHaveBeenCalledOnce()
    expect(mocks.ipcRequest).not.toHaveBeenCalled()
  })

  it('leaves other failures, including a failed add back, to the caller', async () => {
    const other = new Error('database is locked')
    await expect(runWithCherryAssistant(vi.fn().mockRejectedValue(other))).rejects.toBe(other)
    expect(popup.confirm).not.toHaveBeenCalled()

    const restoreFailed = new Error('restore failed')
    mocks.ipcRequest.mockRejectedValueOnce(restoreFailed)
    const action = vi.fn().mockRejectedValue(assistantMissing())
    await expect(runWithCherryAssistant(action)).rejects.toBe(restoreFailed)
    expect(action).toHaveBeenCalledOnce()
  })
})
