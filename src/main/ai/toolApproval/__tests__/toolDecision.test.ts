import { mcpApprovalCases } from '@test-helpers/mcpApprovalCases'
import { describe, expect, it } from 'vitest'

import { authorizeTool, PLAN_BLOCK, MCP_MANUAL_APPROVAL_UNATTENDED_DENIAL } from '../toolDecision'

const interactive = { currentTurn: 'interactive', userResponse: 'stream' } as const
const unattended = { currentTurn: 'headless', userResponse: 'unavailable' } as const
const tool = { enabled: true, approval: 'auto' } as const

describe('MCP decisions', () => {
  it.each(mcpApprovalCases)('applies %s, enabled=%s, %s', (mode, enabled, approval, expected) => {
    expect(authorizeTool({ enabled, approval }, mode, interactive).kind).toBe(expected === 'deny' ? 'block' : expected)
  })
  it.each(['default', 'auto', 'bypassPermissions'] as const)('retains stricter boundaries in %s', (mode) => {
    expect(authorizeTool(tool, mode, interactive, { explicitAsk: true }).kind).toBe('ask')
    expect(authorizeTool(tool, mode, unattended, { explicitAsk: true }).kind).toBe('block')
    expect(authorizeTool({ ...tool, interactiveOnly: true }, mode, unattended).kind).toBe('block')
    expect(authorizeTool(tool, mode, interactive, { planning: true })).toEqual({
      kind: 'block',
      reason: PLAN_BLOCK
    })
    expect(authorizeTool({ ...tool, readOnly: true }, mode, interactive, { planning: true }).kind).toBe('allow')
    expect(authorizeTool(tool, mode, { currentTurn: 'none', userResponse: 'unavailable' }).kind).toBe('block')
  })
  it('explains how to enable manual tools for unattended turns', () => {
    expect(authorizeTool({ ...tool, approval: 'prompt' }, 'auto', unattended)).toEqual({
      kind: 'block',
      reason: MCP_MANUAL_APPROVAL_UNATTENDED_DENIAL
    })
  })
})
