import { beforeEach, describe, expect, it, vi } from 'vitest'

import { FileEntrySchema } from '@shared/data/types/file'

// Image generation goes through ipcApi.request('paintings.generate', { requestId, payload }).
const { ipcRequestMock } = vi.hoisted(() => ({ ipcRequestMock: vi.fn() }))
vi.mock('@renderer/ipc', () => ({ ipcApi: { request: ipcRequestMock } }))

import type { GeneratePaintingOptions } from '../generatePainting'
import { generatePainting } from '../generatePainting'

const output = FileEntrySchema.parse({
  id: crypto.randomUUID(),
  origin: 'internal',
  name: 'fox',
  ext: 'png',
  size: 3,
  contentHash: null,
  cleanupPolicy: 'delete_when_unreferenced',
  createdAt: 1,
  updatedAt: 1
})

function makeOptions(
  paramValues: Record<string, unknown> = {},
  signal: AbortSignal = new AbortController().signal
): GeneratePaintingOptions {
  return {
    paintingId: 'painting-receipt',
    provider: {
      id: 'aihubmix',
      name: 'AiHubMix',
      apiHost: 'https://aihubmix.com',
      isEnabled: true,
      getApiKey: async () => 'sk'
    },
    signal,
    modelId: 'gpt-image-1',
    operation: 'generate',
    prompt: 'a fox',
    paramValues
  }
}

describe('generatePainting', () => {
  beforeEach(() => {
    ipcRequestMock.mockReset()
    ipcRequestMock.mockImplementation(async (route: string) =>
      route === 'paintings.generate' ? { files: [output] } : undefined
    )
    window.api.file.getPhysicalPath = vi.fn().mockResolvedValue('/output/generated.png')
  })

  // The image payload now rides in the second arg as `{ requestId, payload }`.
  const imagePayload = (): Record<string, unknown> => {
    const call = ipcRequestMock.mock.calls.find(([route]) => route === 'paintings.generate')
    if (!call) throw new Error('paintings.generate was not requested')
    return (call[1] as { payload: Record<string, unknown> }).payload
  }

  it('sends the canonical paramValues bag in the IPC payload (main owns the wire mapping)', async () => {
    await generatePainting(makeOptions({ size: 'auto', numImages: 2 }))

    expect(imagePayload()).toMatchObject({
      uniqueModelId: 'aihubmix::gpt-image-1',
      prompt: 'a fox',
      paramValues: { size: 'auto', numImages: 2 }
    })
  })

  it('addresses the frozen receipt and leaves output ownership to Main', async () => {
    await generatePainting(makeOptions({ size: '1024x1024' }))
    expect(ipcRequestMock.mock.calls[0][1].paintingId).toBe('painting-receipt')
    expect(imagePayload()).not.toHaveProperty('cleanupPolicy')
  })

  it('preserves a committed result when cancellation arrives with the successful response', async () => {
    const controller = new AbortController()
    ipcRequestMock.mockImplementation(async (route: string) => {
      if (route !== 'paintings.generate') return undefined
      controller.abort()
      return { files: [output] }
    })
    const files = await generatePainting(makeOptions({}, controller.signal))
    expect(files).toMatchObject([{ id: output.id, path: '/output/generated.png' }])
  })

  // The pipeline awaits model-support prefetch, provider checks and input-image reads before
  // reaching generatePainting. An abort during those must not fire the billable request.
  it('never requests paintings.generate when the signal is already aborted', async () => {
    const controller = new AbortController()
    controller.abort()

    await expect(generatePainting(makeOptions({}, controller.signal))).rejects.toMatchObject({ name: 'AbortError' })
    expect(ipcRequestMock).not.toHaveBeenCalled()
  })

  // A provider failure now crosses IpcApi as an IpcError (name 'IpcError'), which no longer
  // satisfies runPainting's `name === 'AbortError'` silent-cancel check — generatePainting's
  // `.catch` re-derives a real AbortError only when the user aborted, else re-throws the original.
  it('re-throws a real AbortError when the request rejects after the user aborted', async () => {
    const controller = new AbortController()
    ipcRequestMock.mockImplementation(async (route: string) => {
      if (route === 'paintings.generate') {
        controller.abort()
        throw new Error('cancelled by main')
      }
      return undefined
    })

    await expect(generatePainting(makeOptions({}, controller.signal))).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('preserves provider failure details when the user did not abort', async () => {
    const failure = new Error('provider exploded')
    ipcRequestMock.mockImplementation(async (route: string) => {
      if (route === 'paintings.generate') throw failure
      return undefined
    })

    await expect(generatePainting(makeOptions({}))).rejects.toMatchObject({
      code: 'REMOTE_ERROR',
      message: failure.message
    })
  })
})
