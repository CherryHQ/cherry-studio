import { describe, expect, it } from 'vitest'

import { makeModel, makeProvider } from '../../__tests__/fixtures'
import { addAnthropicHeaders } from '../anthropicHeaders'

const claudeModel = () =>
  makeModel({ id: 'anthropic::claude-sonnet-4-5-20250101', providerId: 'anthropic', name: 'Claude 4.5 Sonnet' })

describe('addAnthropicHeaders', () => {
  it('adds interleaved-thinking beta for Claude 4.5 reasoning on direct Anthropic', () => {
    const headers = addAnthropicHeaders(claudeModel(), makeProvider({ id: 'anthropic', name: 'Anthropic' }))
    expect(headers).toContain('interleaved-thinking-2025-05-14')
  })

  it('adds interleaved-thinking beta when Claude 4.5 carries the [1m] context marker', () => {
    const headers = addAnthropicHeaders(
      makeModel({ id: 'anthropic::claude-sonnet-4-5-20250101[1m]', providerId: 'anthropic' }),
      makeProvider({ id: 'anthropic', name: 'Anthropic' })
    )
    expect(headers).toContain('interleaved-thinking-2025-05-14')
  })

  it('skips interleaved-thinking on Bedrock', () => {
    const headers = addAnthropicHeaders(
      claudeModel(),
      makeProvider({ id: 'aws-bedrock', presetProviderId: 'aws-bedrock', authType: 'iam-aws' })
    )
    expect(headers).not.toContain('interleaved-thinking-2025-05-14')
  })

  it('adds web-search beta for Claude 4 series on Vertex when search routed to the server side', () => {
    const headers = addAnthropicHeaders(
      makeModel({ id: 'anthropic::claude-sonnet-4-20250101', providerId: 'anthropic' }),
      makeProvider({ id: 'google-vertex', presetProviderId: 'google-vertex', authType: 'iam-gcp' }),
      true
    )
    expect(headers).toContain('web-search-2025-03-05')
  })

  it.each(['claude-opus-5', 'claude-sonnet-5-5', 'claude-fable-5-2', 'claude-mythos-5'])(
    'adds web-search beta for Claude 5 series %s on Vertex when search routed to the server side',
    (id) => {
      const headers = addAnthropicHeaders(
        makeModel({ id: `anthropic::${id}`, providerId: 'anthropic' }),
        makeProvider({ id: 'google-vertex', presetProviderId: 'google-vertex', authType: 'iam-gcp' }),
        true
      )
      expect(headers).toContain('web-search-2025-03-05')
    }
  )

  it('does NOT add web-search on Vertex when search is off or routed to the client tools', () => {
    const headers = addAnthropicHeaders(
      makeModel({ id: 'anthropic::claude-sonnet-4-20250101', providerId: 'anthropic' }),
      makeProvider({ id: 'google-vertex', presetProviderId: 'google-vertex', authType: 'iam-gcp' }),
      false
    )
    expect(headers).not.toContain('web-search-2025-03-05')
  })

  it('returns an empty list for non-qualifying model/provider combos', () => {
    const headers = addAnthropicHeaders(makeModel(), makeProvider({ id: 'openai' }))
    expect(headers).toEqual([])
  })
})
