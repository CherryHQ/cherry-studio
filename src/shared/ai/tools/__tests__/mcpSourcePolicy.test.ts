import { describe, expect, it } from 'vitest'

import type { McpServer } from '../../../data/types/mcpServer'
import {
  isMcpToolDisabledBySource,
  isMcpToolForcePromptBySource,
  resolveMcpSourceSkillAccess,
  resolveMcpSourceToolAccess
} from '../mcpSourcePolicy'

const server = {
  id: 'docs-id',
  name: 'docs',
  isActive: true,
  toolSettings: {}
} as McpServer

const tool = {
  id: 'mcp__docs__searchDocs_0123456789abcdefabcd',
  name: 'search_docs'
}

describe('mcpSourcePolicy', () => {
  it('defaults Skill reads to prompting and keeps each exact URI independent', () => {
    const uri = 'skill://reports/SKILL.md'
    const configured = {
      ...server,
      skillPermissions: { [uri]: 'auto' as const, 'skill://other/SKILL.md': 'disabled' as const }
    }
    expect(resolveMcpSourceSkillAccess(server, uri)).toEqual({ enabled: true, approval: 'prompt' })
    expect(resolveMcpSourceSkillAccess(configured, uri)).toEqual({ enabled: true, approval: 'auto' })
    expect(resolveMcpSourceSkillAccess(configured, 'skill://other/SKILL.md')).toEqual({
      enabled: false,
      approval: 'prompt'
    })
    expect(resolveMcpSourceSkillAccess(configured, 'skill://new/SKILL.md')).toEqual({
      enabled: true,
      approval: 'prompt'
    })
  })

  it('matches raw name, current id, legacy id, and server wildcard', () => {
    expect(isMcpToolDisabledBySource({ ...server, toolSettings: { search_docs: { enabled: false } } }, tool)).toBe(true)
    expect(isMcpToolDisabledBySource({ ...server, toolSettings: { [tool.id]: { enabled: false } } }, tool)).toBe(true)
    expect(
      isMcpToolDisabledBySource({ ...server, toolSettings: { mcp__docs__searchDocs: { enabled: false } } }, tool)
    ).toBe(true)
    expect(isMcpToolDisabledBySource({ ...server, toolSettings: { 'mcp__docs__*': { enabled: false } } }, tool)).toBe(
      true
    )
    expect(
      isMcpToolDisabledBySource({ ...server, toolSettings: { mcp__other__searchDocs: { enabled: false } } }, tool)
    ).toBe(false)
  })

  it('prompts for tools the plugin market wants confirmed until the exact tool is released', () => {
    const { toolSettings: _, ...bare } = server
    const listed = { ...bare, confirmTools: ['search_docs'] } as McpServer
    expect(isMcpToolForcePromptBySource(listed, tool)).toBe(true)
    expect(isMcpToolForcePromptBySource(listed, { name: 'read_docs' })).toBe(false)
    expect(isMcpToolForcePromptBySource({ ...listed, confirmTools: ['*'] }, { name: 'read_docs' })).toBe(true)
    expect(isMcpToolDisabledBySource(listed, tool)).toBe(false)

    const released = { ...listed, toolSettings: { search_docs: { autoApprove: true } } }
    expect(isMcpToolForcePromptBySource(released, tool)).toBe(false)
    // The legacy spelling can belong to another tool, so it must not release this one.
    const legacy = { ...listed, toolSettings: { mcp__docs__searchDocs: { autoApprove: true } } }
    expect(isMcpToolForcePromptBySource(legacy, tool)).toBe(true)
  })

  it('resolves disabled before force prompt', () => {
    const configured = {
      ...server,
      toolSettings: { search_docs: { enabled: false }, mcp__docs__searchDocs: { autoApprove: false } }
    } as McpServer

    expect(isMcpToolDisabledBySource(configured, tool)).toBe(true)
    expect(isMcpToolForcePromptBySource(configured, tool)).toBe(true)
    expect(resolveMcpSourceToolAccess(configured, tool)).toEqual({ enabled: false, approval: 'prompt' })
  })

  it('resolves source force-prompt for auto-approval opt-out', () => {
    expect(
      resolveMcpSourceToolAccess({ ...server, toolSettings: { search_docs: { autoApprove: false } } }, tool)
    ).toEqual({
      enabled: true,
      approval: 'prompt'
    })
  })
})
