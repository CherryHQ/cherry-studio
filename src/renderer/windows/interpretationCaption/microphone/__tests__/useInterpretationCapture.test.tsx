import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { captionIpc } from '@renderer/components/interpretation/__tests__/captionFixtures'
import type { InterpretationCaptureRequest } from '@shared/ai/interpretation'

/** Answers `start()`; a device that never opens leaves it pending. */
let opening: () => Promise<void> = async () => undefined
const started: Array<InterpretationCaptureRequest & { close: ReturnType<typeof vi.fn> }> = []
const microphone = (captureId: string, deviceId: string | null) =>
  [{ captureId, source: 'microphone', deviceId }] as const
const system = (captureId: string) => [{ captureId, source: 'system', deviceId: null }] as const

vi.mock(
  '@renderer/ipc',
  async () => (await import('@renderer/components/interpretation/__tests__/captionFixtures')).captionIpc.module
)
vi.mock('@renderer/services/interpretation', () => ({
  InterpretationCapture: class {
    close = vi.fn(async () => undefined)
    constructor({ captureId, source, deviceId }: InterpretationCaptureRequest) {
      started.push({ captureId, source, deviceId, close: this.close })
    }
    start = () => opening()
  }
}))

const { useInterpretationCapture } = await import('../useInterpretationCapture')

describe('useInterpretationCapture', () => {
  beforeEach(() => {
    captionIpc.reset()
    started.length = 0
    opening = async () => undefined
  })

  it('ignores a stale attach response when a live capture request arrives first', async () => {
    const attach = Promise.withResolvers<readonly InterpretationCaptureRequest[]>()
    captionIpc.answer('ai.interpretation.capture.attach', () => attach.promise)

    const { unmount } = renderHook(() => useInterpretationCapture())
    act(() => captionIpc.emit('ai.interpretation.capture.requested', microphone('live', 'mic-2')))
    await waitFor(() => expect(started.map((c) => c.captureId)).toEqual(['live']))

    await act(async () => attach.resolve(microphone('stale', 'mic-1')))
    expect(started.map((c) => c.captureId)).toEqual(['live'])

    act(() => captionIpc.emit('ai.interpretation.capture.requested', microphone('next', null)))
    await waitFor(() => expect(started.map((c) => c.captureId)).toEqual(['live', 'next']))
    expect(started[0].close).toHaveBeenCalledOnce()

    act(() => captionIpc.emit('ai.interpretation.capture.requested', []))
    await waitFor(() => expect(started[1].close).toHaveBeenCalledOnce())
    unmount()
  })

  it('closes active capture on unmount', async () => {
    captionIpc.answer('ai.interpretation.capture.attach', async () => microphone('cap-1', null))
    const { unmount } = renderHook(() => useInterpretationCapture())
    await waitFor(() => expect(started).toHaveLength(1))
    unmount()
    expect(started[0].close).toHaveBeenCalledOnce()
  })

  it('closes a capture that is still opening at once, and a device that never opens does not block the next', async () => {
    opening = () => new Promise<void>(() => {})
    captionIpc.answer('ai.interpretation.capture.attach', async () => microphone('hung', 'mic-1'))
    renderHook(() => useInterpretationCapture())
    await waitFor(() => expect(started.map((c) => c.captureId)).toEqual(['hung']))

    act(() => captionIpc.emit('ai.interpretation.capture.requested', []))
    expect(started[0].close).toHaveBeenCalledOnce()

    act(() => captionIpc.emit('ai.interpretation.capture.requested', microphone('next', 'mic-2')))
    await waitFor(() => expect(started.map((c) => c.captureId)).toEqual(['hung', 'next']))
  })

  it('opens one source again without touching the other', async () => {
    captionIpc.answer('ai.interpretation.capture.attach', async () => [...microphone('mic', null), ...system('call')])
    renderHook(() => useInterpretationCapture())
    await waitFor(() => expect(started.map((c) => c.captureId)).toEqual(['mic', 'call']))

    act(() => captionIpc.emit('ai.interpretation.capture.requested', system('call')))
    expect(started[0].close).toHaveBeenCalledOnce()
    act(() =>
      captionIpc.emit('ai.interpretation.capture.requested', [...microphone('mic-again', null), ...system('call')])
    )
    await waitFor(() => expect(started.map((c) => c.captureId)).toEqual(['mic', 'call', 'mic-again']))
    expect(started[1].close).not.toHaveBeenCalled()
  })
})
