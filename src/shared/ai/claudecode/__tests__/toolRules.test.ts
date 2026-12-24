import { describe, expect, it } from 'vitest'

import { type ClaudeToolDescriptor, resolveClaudeToolAccess } from '../toolRules'

describe('Claude Code tool rules', () => {
  const read: ClaudeToolDescriptor = {
    id: 'Read',
    name: 'Read',
    origin: 'builtin'
  }

  const edit: ClaudeToolDescriptor = {
    id: 'Edit',
    name: 'Edit',
    origin: 'builtin'
  }

  const webSearch: ClaudeToolDescriptor = {
    id: 'WebSearch',
    name: 'WebSearch',
    origin: 'builtin'
  }

  it('applies mode, safe, and manual defaults in order', () => {
    expect(resolveClaudeToolAccess(webSearch, { permissionMode: 'bypassPermissions' }).approval).toBe('auto')
    expect(resolveClaudeToolAccess(edit, { permissionMode: 'acceptEdits' }).approval).toBe('auto')
    expect(resolveClaudeToolAccess(read, {}).approval).toBe('auto')
    expect(resolveClaudeToolAccess(webSearch, {}).approval).toBe('prompt')
  })

  it('treats auto mode as default — the SDK classifier decides, so nothing is pre-approved', () => {
    expect(resolveClaudeToolAccess(read, { permissionMode: 'auto' }).approval).toBe('auto')
    expect(resolveClaudeToolAccess(edit, { permissionMode: 'auto' }).approval).toBe('prompt')
    expect(resolveClaudeToolAccess(webSearch, { permissionMode: 'auto' }).approval).toBe('prompt')
  })
})
