import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { captionIpc } from '@renderer/components/interpretation/__tests__/captionFixtures'
import type { InterpretationCaptureRequest } from '@shared/ai/interpretation'

/** Answers `start()`; a device that never opens leaves it pending. */
let opening: () => Promise<void> = async () => undefined
const started: Array<{ captureId: string; deviceId: string | null; close: ReturnType<typeof vi.fn> }> = []

vi.mock(
  '@renderer/ipc',
  async () => (await import('@renderer/components/interpretation/__tests__/captionFixtures')).captionIpc.module
)
vi.mock('../InterpretationCapture', () => ({
  InterpretationCapture: class {
    close = vi.fn(async () => undefined)
    constructor(
      readonly captureId: string,
      readonly deviceId: string | null
    ) {
      started.push({ captureId, deviceId, close: this.close })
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
    const attach = Promise.withResolvers<InterpretationCaptureRequest | null>()
    captionIpc.answer('ai.interpretation.capture.attach', () => attach.promise)

    const { unmount } = renderHook(() => useInterpretationCapture())
    act(() => captionIpc.emit('ai.interpretation.capture.requested', { captureId: 'live', deviceId: 'mic-2' }))
    await waitFor(() => expect(started.map((c) => c.captureId)).toEqual(['live']))

    await act(async () => attach.resolve({ captureId: 'stale', deviceId: 'mic-1' }))
    expect(started.map((c) => c.captureId)).toEqual(['live'])

    act(() => captionIpc.emit('ai.interpretation.capture.requested', { captureId: 'next', deviceId: null }))
    await waitFor(() => expect(started.map((c) => c.captureId)).toEqual(['live', 'next']))
    expect(started[0].close).toHaveBeenCalledOnce()

    act(() => captionIpc.emit('ai.interpretation.capture.requested', null))
    await waitFor(() => expect(started[1].close).toHaveBeenCalledOnce())
    unmount()
  })

  it('closes active capture on unmount', async () => {
    captionIpc.answer('ai.interpretation.capture.attach', async () => ({ captureId: 'cap-1', deviceId: null }))
    const { unmount } = renderHook(() => useInterpretationCapture())
    await waitFor(() => expect(started).toHaveLength(1))
    unmount()
    expect(started[0].close).toHaveBeenCalledOnce()
  })

  it('closes a capture that is still opening at once, and a device that never opens does not block the next', async () => {
    opening = () => new Promise<void>(() => {})
    captionIpc.answer('ai.interpretation.capture.attach', async () => ({ captureId: 'hung', deviceId: 'mic-1' }))
    renderHook(() => useInterpretationCapture())
    await waitFor(() => expect(started.map((c) => c.captureId)).toEqual(['hung']))

    act(() => captionIpc.emit('ai.interpretation.capture.requested', null))
    expect(started[0].close).toHaveBeenCalledOnce()

    act(() => captionIpc.emit('ai.interpretation.capture.requested', { captureId: 'next', deviceId: 'mic-2' }))
    await waitFor(() => expect(started.map((c) => c.captureId)).toEqual(['hung', 'next']))
  })
})
