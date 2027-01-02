import { describe, expect, it, vi } from 'vitest'

import { healthCheckErrorToDisplayString } from '../modelHealthCheck'

vi.mock('i18next', () => ({ t: (key: string) => key }))
vi.mock('@renderer/ipc', () => ({ ipcApi: { request: vi.fn() } }))

describe('healthCheckErrorToDisplayString', () => {
  it('tells opaque 400, 403 and 429 provider failures apart by their status', () => {
    const shown = [400, 403, 429].map((statusCode) =>
      healthCheckErrorToDisplayString({
        name: 'AI_APICallError',
        message: `${statusCode} null`,
        stack: null,
        statusCode,
        responseBody: 'null'
      })
    )
    expect(new Set(shown).size).toBe(3)
    expect(shown.every((text) => text !== 'AI_APICallError')).toBe(true)
  })

  it('falls back to the error name when there is neither detail nor status', () => {
    expect(healthCheckErrorToDisplayString({ name: 'AI_APICallError', message: null, stack: null })).toBe(
      'AI_APICallError'
    )
  })
})
