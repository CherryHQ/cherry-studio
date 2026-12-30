import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ImageGenerationSubmitInput } from '../imageGenerationModel'
import { createModelscopeTransport, ModelscopeApiError } from '../modelscope/modelscopeTransport'

const base = {
  n: 1,
  size: undefined,
  aspectRatio: undefined,
  seed: undefined,
  files: undefined,
  mask: undefined,
  providerParams: {}
} satisfies Partial<ImageGenerationSubmitInput>

const endsWithLoneHighSurrogate = (value: string) => {
  const last = value.charCodeAt(value.length - 1)
  return last >= 0xd800 && last <= 0xdbff
}

describe('ModelscopeTransport', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('keeps a surrogate pair intact when truncating a long non-JSON error body', async () => {
    const transport = createModelscopeTransport({ apiKey: 'ms-key' })
    const body = 'a'.repeat(499) + '😀' + 'tail'
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(body, { status: 503 }))

    const error = await transport
      .submit({ ...base, modelId: 'MusePublic/489_ckpt_FLUX_1', prompt: 'a fox' })
      .catch((cause) => cause)

    expect(error).toBeInstanceOf(ModelscopeApiError)
    expect((error as Error).message).toBe(`ModelScope API error: 503 - ${'a'.repeat(499)}`)
    expect(endsWithLoneHighSurrogate((error as Error).message)).toBe(false)
  })

  it('still truncates a non-JSON error body to 500 code units', async () => {
    const transport = createModelscopeTransport({ apiKey: 'ms-key' })
    const body = 'a'.repeat(499) + 'b' + 'tail'
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(body, { status: 503 }))

    const error = await transport
      .submit({ ...base, modelId: 'MusePublic/489_ckpt_FLUX_1', prompt: 'a fox' })
      .catch((cause) => cause)

    expect(error).toBeInstanceOf(ModelscopeApiError)
    expect((error as Error).message).toBe(`ModelScope API error: 503 - ${'a'.repeat(499)}b`)
  })
})
