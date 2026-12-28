import { describe, expect, it, vi } from 'vitest'

import {
  containsSupportedVariables,
  type PromptVariableSources,
  replacePromptVariables
} from '@shared/ai/promptVariables'

const sources = (overrides: Partial<PromptVariableSources> = {}): PromptVariableSources => ({
  username: () => 'Ada',
  system: () => 'mac',
  language: () => 'en-US',
  arch: () => 'arm64',
  ...overrides
})

describe('replacePromptVariables', () => {
  it('writes the local datetime in year-month-day order with an explicit offset', async () => {
    const localTime = new Date(2026, 11, 8, 5, 6, 7)
    vi.useFakeTimers()
    try {
      vi.setSystemTime(localTime)
      const timestamp = await replacePromptVariables('{{datetime}}', undefined, sources())

      expect(timestamp).toMatch(/^2026-12-08T05:06:07[+-][0-9]{2}:[0-9]{2}$/)
      expect(Date.parse(timestamp)).toBe(localTime.getTime())
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([
    [new Date(1960, 0, 15, 12, 20), -740, '1960-01-15T12:20:00+12:20', Date.UTC(1960, 0, 15)],
    [new Date(1985, 0, 15, 5, 30), -330, '1985-01-15T05:30:00+05:30', Date.UTC(1985, 0, 15)]
  ])('preserves the system offset of %s (%i minutes)', async (wallTime, offset, expected, instant) => {
    vi.useFakeTimers()
    vi.setSystemTime(wallTime)
    const systemOffset = vi.spyOn(Date.prototype, 'getTimezoneOffset').mockReturnValue(offset)
    try {
      const timestamp = await replacePromptVariables('{{datetime}}', undefined, sources())

      expect(timestamp).toBe(expected)
      expect(Date.parse(timestamp)).toBe(instant)
    } finally {
      systemOffset.mockRestore()
      vi.useRealTimers()
    }
  })

  it.each([44.5, 44])('preserves the Monrovia instant when the runtime reports %s minutes', async (offset) => {
    const instant = Date.UTC(1970, 0, 3, 20)
    vi.useFakeTimers()
    vi.setSystemTime(instant)
    const systemOffset = vi.spyOn(Date.prototype, 'getTimezoneOffset').mockReturnValue(offset)
    const localHours = vi.spyOn(Date.prototype, 'getHours').mockReturnValue(19)
    const localMinutes = vi.spyOn(Date.prototype, 'getMinutes').mockReturnValue(15)
    const localSeconds = vi.spyOn(Date.prototype, 'getSeconds').mockReturnValue(30)
    try {
      const timestamp = await replacePromptVariables('{{datetime}}', undefined, sources())

      expect(Date.parse(timestamp)).toBe(instant)
    } finally {
      localHours.mockRestore()
      localMinutes.mockRestore()
      localSeconds.mockRestore()
      systemOffset.mockRestore()
      vi.useRealTimers()
    }
  })

  it('fills every sourced variable and the model name', async () => {
    const result = await replacePromptVariables(
      '{{username}} on {{system}}/{{arch}} speaks {{language}} to {{model_name}}',
      'Model-X',
      sources()
    )
    expect(result).toBe('Ada on mac/arm64 speaks en-US to Model-X')
  })

  it('uses the fallback and reports the error when a source fails', async () => {
    const onError = vi.fn()
    const result = await replacePromptVariables(
      'System: {{system}}, Arch: {{arch}}',
      undefined,
      sources({
        system: () => Promise.reject(new Error('ipc down')),
        arch: () => {
          throw new Error('no arch')
        },
        onError
      })
    )
    expect(result).toBe('System: Unknown System, Arch: Unknown Architecture')
    expect(onError.mock.calls.map(([variable]) => variable)).toEqual(['{{system}}', '{{arch}}'])
  })

  it('uses the fallback when a source has no value', async () => {
    const result = await replacePromptVariables(
      '{{username}} {{language}} {{model_name}}',
      undefined,
      sources({ username: () => '', language: () => null })
    )
    expect(result).toBe('Unknown Username Unknown System Language Unknown Model')
  })

  it('does not read sources for variables the prompt does not use', async () => {
    const system = vi.fn(() => 'mac')
    await replacePromptVariables('Hello {{username}}', undefined, sources({ system }))
    expect(system).not.toHaveBeenCalled()
  })

  it('inserts literal names at every occurrence without interpreting replacement-string syntax', async () => {
    const username = "Ada $$ $& $` $'"
    const model = 'Model $&'
    const result = await replacePromptVariables(
      '{{username}} / {{model_name}} / {{username}}',
      model,
      sources({ username: () => username })
    )
    expect(result).toBe(`${username} / ${model} / ${username}`)
  })

  it('only resolves placeholders present in the original template', async () => {
    const system = vi.fn(() => 'mac')
    const result = await replacePromptVariables(
      '{{username}} / {{model_name}} / {{unknown}}',
      '{{username}}',
      sources({ username: () => '{{system}} {{model_name}}', system })
    )
    expect(result).toBe('{{system}} {{model_name}} / {{username}} / {{unknown}}')
    expect(system).not.toHaveBeenCalled()
  })
})

describe('containsSupportedVariables', () => {
  it('detects a supported variable and ignores unknown ones', () => {
    expect(containsSupportedVariables('Today is {{date}}')).toBe(true)
    expect(containsSupportedVariables('Hello {{nickname}}')).toBe(false)
  })
})
