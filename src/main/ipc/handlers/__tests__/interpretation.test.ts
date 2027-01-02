import { randomUUID } from 'node:crypto'

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { InterpretationRuntimeError } from '@main/ai/interpretation/InterpretationRuntimeError'
import { IpcRouter } from '@main/ipc/IpcRouter'
import { interpretationRequestSchemas } from '@shared/ipc/schemas/interpretation'

import { interpretationHandlers } from '../interpretation'

describe('interpretation routes', () => {
  const service = { start: vi.fn(), stop: vi.fn() }
  const router = new IpcRouter(interpretationRequestSchemas, interpretationHandlers)
  const input = { engineId: 'engine', directions: [{ source: 'en', target: 'zh' }] }

  beforeEach(() => {
    vi.mocked(application.get).mockReturnValue(service as never)
  })

  it('tells the caller why a session was not admitted', async () => {
    service.start.mockRejectedValue(new InterpretationRuntimeError('model_required'))
    await expect(
      router.dispatch('ai.interpretation.session.start', input, { senderId: 'window' })
    ).rejects.toMatchObject({ code: 'INTERPRETATION_MODEL_REQUIRED', data: { reason: 'model_required' } })
  })

  it('does not pass on the text of an unexpected error', async () => {
    service.stop.mockRejectedValue(new Error('private detail'))
    const failure = router.dispatch(
      'ai.interpretation.session.stop',
      { sessionId: randomUUID() },
      { senderId: 'window' }
    )
    await expect(failure).rejects.toMatchObject({ code: 'INTERPRETATION_ENGINE_FAILED', message: 'engine_failed' })
  })
})
