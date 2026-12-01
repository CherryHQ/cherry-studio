import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { FileMetadata } from '@renderer/types/file'

const runPaintingMock = vi.fn(async (generate: () => Promise<unknown>) => {
  await generate()
  return [] as FileMetadata[]
})

vi.mock('../runPainting', () => ({
  runPainting: (generate: () => Promise<unknown>) => runPaintingMock(generate)
}))

// Image generation goes through ipcApi.request('paintings.generate', { paintingId, requestId, payload }).
const { ipcRequestMock } = vi.hoisted(() => ({ ipcRequestMock: vi.fn() }))
vi.mock('@renderer/ipc', () => ({ ipcApi: { request: ipcRequestMock } }))

import type { GeneratePaintingOptions } from '../generatePainting'
import { generatePainting } from '../generatePainting'

function makeOptions(
  paramValues: Record<string, unknown> = {},
  signal: AbortSignal = new AbortController().signal
): GeneratePaintingOptions {
  return {
    paintingId: 'p1',
    provider: {
      id: 'aihubmix',
      name: 'AiHubMix',
      apiHost: 'https://aihubmix.com',
      isEnabled: true,
      getApiKey: async () => 'sk'
    },
    signal,
    modelId: 'gpt-image-1',
    prompt: 'a fox',
    paramValues
  }
}

describe('generatePainting', () => {
  beforeEach(() => {
    runPaintingMock.mockClear()
    ipcRequestMock.mockReset()
    ipcRequestMock.mockImplementation(async (route: string) =>
      route === 'paintings.generate'
        ? {
            files: [
              {
                id: '00000000-0000-4000-8000-000000000001',
                origin: 'internal',
                name: 'fox',
                ext: 'png',
                size: 3,
                contentHash: null,
                cleanupPolicy: 'delete_when_unreferenced',
                createdAt: 0,
                updatedAt: 0
              }
            ]
          }
        : undefined
    )
    Object.assign(window, {
      api: {
        file: {
          getPhysicalPath: vi.fn().mockResolvedValue('/output/fox.png')
        }
      }
    })
  })

  // The image payload now rides in the second arg as `{ paintingId, requestId, payload }`.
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

  it('never accepts a caller cleanupPolicy on paintings.generate', async () => {
    await generatePainting(makeOptions({ size: '1024x1024' }))
    expect(imagePayload()).not.toHaveProperty('cleanupPolicy')
  })

  it('passes paramValues verbatim — no top-level wire fields', async () => {
    await generatePainting(makeOptions({ size: '1024x1024' }))

    const payload = imagePayload()
    expect((payload as { paramValues: Record<string, unknown> }).paramValues).toEqual({ size: '1024x1024' })
    expect(payload).not.toHaveProperty('size')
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

  it('re-throws the original error when the request rejects without a user abort', async () => {
    const failure = new Error('provider exploded')
    ipcRequestMock.mockImplementation(async (route: string) => {
      if (route === 'paintings.generate') throw failure
      return undefined
    })

    await expect(generatePainting(makeOptions({}))).rejects.toBe(failure)
  })
})
