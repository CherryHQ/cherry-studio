import { beforeEach, describe, expect, it, vi } from 'vitest'

const { windowManagerMock, validateSenderMock } = vi.hoisted(() => ({
  windowManagerMock: {
    getWindowsByType: vi.fn((): unknown[] => [{}]),
    broadcastToType: vi.fn()
  },
  validateSenderMock: vi.fn()
}))

vi.mock('@application', () => ({
  application: { get: (name: string) => (name === 'WindowManager' ? windowManagerMock : undefined) }
}))

vi.mock('electron', () => ({ ipcMain: { on: vi.fn(), removeListener: vi.fn() } }))

vi.mock('@main/core/security/validateSender', () => ({ validateSender: validateSenderMock }))

vi.mock('@main/core/lifecycle', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@main/core/lifecycle')
  class StubBase {
    registerDisposable = <T>(disposable: T) => disposable
  }
  return { ...actual, BaseService: StubBase }
})

import { ipcMain } from 'electron'

import { IpcChannel } from '@shared/IpcChannel'

import { PythonService } from '../PythonService'

type ResponseListener = (event: unknown, response: { id: string; result?: string; error?: string }) => void

async function startExecution() {
  const service = new PythonService()
  await (service as unknown as { onInit(): Promise<void> }).onInit()
  const call = vi.mocked(ipcMain.on).mock.calls.find(([channel]) => channel === IpcChannel.Python_ExecutionResponse)
  if (!call) throw new Error('Python_ExecutionResponse listener was not registered')
  const respond = call[1] as unknown as ResponseListener

  const execution = service.executeScript('print(1)')
  const request = windowManagerMock.broadcastToType.mock.calls[0][2] as { id: string }
  return { execution, respond, requestId: request.id }
}

describe('PythonService execution responses', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('resolves the pending execution from a trusted sender', async () => {
    validateSenderMock.mockReturnValue(true)
    const { execution, respond, requestId } = await startExecution()

    respond({}, { id: requestId, result: '42' })

    await expect(execution).resolves.toBe('42')
  })

  it('ignores a response from an untrusted sender and keeps waiting for the real one', async () => {
    const { execution, respond, requestId } = await startExecution()

    validateSenderMock.mockReturnValue(false)
    respond({}, { id: requestId, result: 'forged' })
    validateSenderMock.mockReturnValue(true)
    respond({}, { id: requestId, result: 'real' })

    await expect(execution).resolves.toBe('real')
  })
})
