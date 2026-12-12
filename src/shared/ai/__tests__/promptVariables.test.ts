import { afterEach, describe, expect, it, vi } from 'vitest'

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
  afterEach(() => {
    vi.useRealTimers()
  })

  it('writes {{datetime}} year-first with a numeric offset so day and month cannot be swapped', async () => {
    vi.useFakeTimers()
    // 8 December: day 08 is below 13, the case a model misreads as August 12th in MM/DD order.
    vi.setSystemTime(new Date(2026, 11, 8, 14, 5, 9))
    const offsetMinutes = -new Date(2026, 11, 8, 14, 5, 9).getTimezoneOffset()
    const offset = `${offsetMinutes < 0 ? '-' : '+'}${String(Math.floor(Math.abs(offsetMinutes) / 60)).padStart(2, '0')}:${String(Math.abs(offsetMinutes) % 60).padStart(2, '0')}`

    const result = await replacePromptVariables('It is currently {{datetime}}.', undefined, sources())

    expect(result).toBe(`It is currently Tue 2026-12-08 14:05:09 ${offset}.`)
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
