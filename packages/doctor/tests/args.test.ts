import { describe, expect, it } from 'vitest'

import { parseArgs, UsageError } from '../src/args'

describe('parseArgs', () => {
  it('defaults to automatic selection and a full backup', () => {
    const args = parseArgs([], { LANG: 'zh_CN.UTF-8' })
    expect(args.model).toBe('auto')
    expect(args.backupMode).toBe('full')
    expect(args.locale).toBe('zh')
  })

  it('accepts an explicit provider::model pair', () => {
    const args = parseArgs(['--model', 'openai::gpt-5', '--backup', 'db'], {})
    expect(args.model).toBe('manual')
    expect(args.modelId).toBe('openai::gpt-5')
    expect(args.backupMode).toBe('db')
  })

  it('rejects unknown backup modes and options', () => {
    expect(() => parseArgs(['--backup', 'everything'], {})).toThrow(UsageError)
    expect(() => parseArgs(['--nope'], {})).toThrow(UsageError)
  })
})
