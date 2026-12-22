import { describe, expect, it } from 'vitest'

import { createMountedServerNameClaimer } from './mountedServerNames'

describe('createMountedServerNameClaimer', () => {
  it('keeps a unique readable name unsuffixed', () => {
    const claim = createMountedServerNameClaimer()
    expect(claim('codegraph', 'srv-1')).toBe('codegraph')
  })

  // Catches an external `web_search` normalizing onto the reserved built-in `web-search`,
  // which would hash-suffix the built-in tools approval policies match by exact name.
  it('reserves built-in names in normalized form', () => {
    const claim = createMountedServerNameClaimer()
    expect(claim('web_search', 'srv-1')).toMatch(/^web_search-[0-9a-f]{8}$/)
    expect(claim('cherry_tools', 'srv-1b')).toMatch(/^cherry_tools-[0-9a-f]{8}$/)
    expect(claim('cherry-tools', 'srv-2')).toMatch(/^cherry-tools-[0-9a-f]{8}$/)
    expect(claim('agent_memory', 'srv-3')).toMatch(/^agent_memory-[0-9a-f]{8}$/)
  })

  // The Claude Agent SDK rejects these as MCP server registration keys, so a server
  // carrying one as its display name must register under a suffixed name instead.
  it('reserves SDK-reserved server names', () => {
    const claim = createMountedServerNameClaimer()
    for (const [index, name] of [
      '__proto__',
      '__defineGetter__',
      '__defineSetter__',
      '__lookupGetter__',
      '__lookupSetter__'
    ].entries()) {
      expect(claim(name, `srv-${index}`)).toMatch(new RegExp(`^${name}-[0-9a-f]{8}$`))
    }
  })

  it('suffixes only the later of two same-name mounts and is stable per server id', () => {
    const claim = createMountedServerNameClaimer()
    expect(claim('crm', 'srv-1')).toBe('crm')
    const second = claim('crm', 'srv-2')
    expect(second).toMatch(/^crm-[0-9a-f]{8}$/)
    expect(claim('crm', 'srv-2')).toBe(second)
    expect(claim('crm', 'srv-1')).toBe('crm')
  })

  // Catches server `docs__report`/tool `list` collapsing onto server `docs`/tool
  // `report__list` in the `mcp__<server>__<tool>` runtime form.
  it('suffixes names containing a double underscore', () => {
    const claim = createMountedServerNameClaimer()
    expect(claim('docs', 'srv-1')).toBe('docs')
    expect(claim('docs__report', 'srv-2')).toMatch(/^docs__report-[0-9a-f]{8}$/)
  })

  // Catches server `docs_`/tool `list` collapsing onto server `docs`/tool `_list`, and the
  // sanitized form of `docs--report` collapsing onto `docs__report` in Pi names.
  it('suffixes names whose normalized form ends in or contains a double underscore', () => {
    const claim = createMountedServerNameClaimer()
    expect(claim('docs', 'srv-1')).toBe('docs')
    expect(claim('docs_', 'srv-2')).toMatch(/^docs_-[0-9a-f]{8}$/)
    expect(claim('docs--report', 'srv-3')).toMatch(/^docs--report-[0-9a-f]{8}$/)
  })

  it('treats names that sanitize to the same form as colliding', () => {
    const claim = createMountedServerNameClaimer()
    expect(claim('my server', 'srv-1')).toBe('my server')
    expect(claim('my-server', 'srv-2')).toMatch(/^my-server-[0-9a-f]{8}$/)
  })
})
