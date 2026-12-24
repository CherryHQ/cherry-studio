import { mockMainLoggerService } from '@test-mocks/MainLoggerService'
import { beforeEach, describe, expect, it } from 'vitest'

import { sanitizeProcessEnv } from '../sanitizeProcessEnv'

describe('sanitizeProcessEnv', () => {
  beforeEach(() => {
    mockMainLoggerService.warn.mockClear()
  })

  it('scrubs NUL bytes in place and logs only affected variable names', () => {
    const target: NodeJS.ProcessEnv = {
      Path: 'C:\\Users\\alice\\CherryStudio\\Toolchain\\mise\\shims;C:\\Windows\0',
      'CORRUPT\0VAR': 'secret-token',
      KEEP: 'clean'
    }

    const affected = sanitizeProcessEnv(target)

    expect(affected).toEqual(['Path', 'CORRUPTVAR'])
    expect(target).toEqual({
      Path: 'C:\\Users\\alice\\CherryStudio\\Toolchain\\mise\\shims;C:\\Windows',
      KEEP: 'clean'
    })
    expect(mockMainLoggerService.warn).toHaveBeenCalledWith(
      'Inherited process environment contained NUL bytes; stripped them at preboot',
      { affectedKeys: ['Path', 'CORRUPTVAR'] }
    )
    const serializedArgs = JSON.stringify(mockMainLoggerService.warn.mock.calls)
    expect(serializedArgs).not.toContain('secret-token')
    expect(serializedArgs).not.toContain('alice')
  })

  it('does nothing and stays silent when no NUL bytes are present', () => {
    const target: NodeJS.ProcessEnv = { PATH: '/usr/bin', HOME: '/Users/demo' }

    expect(sanitizeProcessEnv(target)).toEqual([])
    expect(target).toEqual({ PATH: '/usr/bin', HOME: '/Users/demo' })
    expect(mockMainLoggerService.warn).not.toHaveBeenCalled()
  })
})
