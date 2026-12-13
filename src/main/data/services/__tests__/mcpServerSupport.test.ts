import { describe, expect, it } from 'vitest'

import { BuiltinMcpServerNames } from '@shared/utils/mcp'

import { isMcpServerSupportedOn } from '../mcpServerSupport'

describe('isMcpServerSupportedOn', () => {
  const calendar = { installSource: 'builtin', name: BuiltinMcpServerNames.appleCalendar } as const

  it('runs the builtin Apple Calendar server only on macOS 14 and later', () => {
    expect(isMcpServerSupportedOn(calendar, { platform: 'darwin', macosMajorVersion: 14 })).toBe(true)
    expect(isMcpServerSupportedOn(calendar, { platform: 'darwin', macosMajorVersion: 26 })).toBe(true)
    expect(isMcpServerSupportedOn(calendar, { platform: 'darwin', macosMajorVersion: 13 })).toBe(false)
    expect(isMcpServerSupportedOn(calendar, { platform: 'darwin' })).toBe(false)
    expect(isMcpServerSupportedOn(calendar, { platform: 'win32' })).toBe(false)
    expect(isMcpServerSupportedOn(calendar, { platform: 'linux' })).toBe(false)
  })

  it('places no requirement on other servers, even one a user named like the builtin', () => {
    const fetch = { installSource: 'builtin', name: BuiltinMcpServerNames.fetch } as const
    expect(isMcpServerSupportedOn(fetch, { platform: 'win32' })).toBe(true)
    expect(isMcpServerSupportedOn({ ...calendar, installSource: 'manual' }, { platform: 'win32' })).toBe(true)
  })
})
