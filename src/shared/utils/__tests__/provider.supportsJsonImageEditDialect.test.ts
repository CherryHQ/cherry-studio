import { describe, expect, it } from 'vitest'

import { ENDPOINT_TYPE } from '@shared/data/types/model'

import { supportsJsonImageEditDialect } from '../provider'

const edit = ENDPOINT_TYPE.OPENAI_IMAGE_EDIT

describe('supportsJsonImageEditDialect', () => {
  it('supports custom providers with no explicit image-edit adapter (openai-compatible fallback)', () => {
    expect(supportsJsonImageEditDialect({ endpointConfigs: undefined })).toBe(true)
    expect(supportsJsonImageEditDialect({ endpointConfigs: {} })).toBe(true)
    expect(
      supportsJsonImageEditDialect({ endpointConfigs: { [edit]: { baseUrl: 'https://relay.example.com/v1' } } })
    ).toBe(true)
  })

  it('supports the openai-compatible adapter', () => {
    expect(supportsJsonImageEditDialect({ endpointConfigs: { [edit]: { adapterFamily: 'openai-compatible' } } })).toBe(
      true
    )
  })

  it('does not support adapters AiService never routes to the JSON model', () => {
    expect(supportsJsonImageEditDialect({ endpointConfigs: { [edit]: { adapterFamily: 'openai' } } })).toBe(false)
    expect(supportsJsonImageEditDialect({ endpointConfigs: { [edit]: { adapterFamily: 'newapi' } } })).toBe(false)
  })
})
