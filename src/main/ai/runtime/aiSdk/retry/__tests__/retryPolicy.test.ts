import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory()
})

const { readAgentObjectMaxRetries, readImageMaxRetries, readRetryPolicy } = await import('../retryPolicy')

describe('readRetryPolicy', () => {
  beforeEach(() => {
    MockMainPreferenceServiceUtils.resetMocks()
  })

  it.each([
    [0, 1],
    [3.8, 3],
    [99, 10]
  ])('normalizes max attempts %s to %s once at the request boundary', (configured, expected) => {
    MockMainPreferenceServiceUtils.setPreferenceValue('chat.retry.enabled', true)
    MockMainPreferenceServiceUtils.setPreferenceValue('chat.retry.max_attempts', configured)
    MockMainPreferenceServiceUtils.setPreferenceValue('chat.retry.backoff_enabled', true)
    MockMainPreferenceServiceUtils.setPreferenceValue('chat.retry.fallback_model_ids', ['anthropic::claude'])

    expect(readRetryPolicy()).toEqual({
      enabled: true,
      maxAttempts: expected,
      backoffEnabled: true,
      fallbackModelIds: ['anthropic::claude']
    })
  })
})

describe('readAgentObjectMaxRetries', () => {
  beforeEach(() => MockMainPreferenceServiceUtils.resetMocks())

  it('uses the default retry count when enabled without a custom limit', () => {
    MockMainPreferenceServiceUtils.setPreferenceValue('chat.retry.enabled', true)
    expect(readAgentObjectMaxRetries()).toBe(3)
  })

  it.each([
    [10, 10],
    [0, 1],
    [99, 10],
    [3.8, 3]
  ])('uses the normalized retry limit %s when enabled', (configured, expected) => {
    MockMainPreferenceServiceUtils.setPreferenceValue('chat.retry.enabled', true)
    MockMainPreferenceServiceUtils.setPreferenceValue('chat.retry.max_attempts', configured)
    expect(readAgentObjectMaxRetries()).toBe(expected)
  })

  it('keeps three agent retries when chat retries are disabled', () => {
    MockMainPreferenceServiceUtils.setPreferenceValue('chat.retry.max_attempts', 10)
    expect(readAgentObjectMaxRetries()).toBe(3)
  })
})

describe('readImageMaxRetries', () => {
  beforeEach(() => {
    MockMainPreferenceServiceUtils.resetMocks()
  })

  it('defaults to 2 retries', () => {
    expect(readImageMaxRetries()).toBe(2)
  })

  it.each([
    [0, 0],
    [3.8, 3],
    [-3, 0],
    [99, 10]
  ])('normalizes configured attempts %s to %s (0 disables retries)', (configured, expected) => {
    MockMainPreferenceServiceUtils.setPreferenceValue('image.retry.max_attempts', configured)

    expect(readImageMaxRetries()).toBe(expected)
  })
})
