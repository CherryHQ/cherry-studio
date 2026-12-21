import { describe, expect, it } from 'vitest'

import { createMountedServerNameClaimer } from './mountedServerNames'

describe('createMountedServerNameClaimer', () => {
  it('keeps a unique readable name unsuffixed', () => {
    const claim = createMountedServerNameClaimer()
    expect(claim('codegraph', 'srv-1')).toBe('codegraph')
  })

  // Catches an external `cherry_tools` normalizing onto the reserved built-in `cherry-tools`,
  // which would hash-suffix the built-in tools approval policies match by exact name.
  it('reserves built-in names in normalized form', () => {
    const claim = createMountedServerNameClaimer()
    expect(claim('cherry_tools', 'srv-1')).toMatch(/^cherry_tools-[0-9a-f]{8}$/)
    expect(claim('cherry-tools', 'srv-2')).toMatch(/^cherry-tools-[0-9a-f]{8}$/)
    expect(claim('agent_memory', 'srv-3')).toMatch(/^agent_memory-[0-9a-f]{8}$/)
  })

  it('suffixes only the later of two same-name mounts and is stable per server id', () => {
    const claim = createMountedServerNameClaimer()
    expect(claim('crm', 'srv-1')).toBe('crm')
    const second = claim('crm', 'srv-2')
    expect(second).toMatch(/^crm-[0-9a-f]{8}$/)
    expect(claim('crm', 'srv-2')).toBe(second)
    expect(claim('crm', 'srv-1')).toBe('crm')
  })

  it('treats names that sanitize to the same form as colliding', () => {
    const claim = createMountedServerNameClaimer()
    expect(claim('my server', 'srv-1')).toBe('my server')
    expect(claim('my-server', 'srv-2')).toMatch(/^my-server-[0-9a-f]{8}$/)
  })
})
