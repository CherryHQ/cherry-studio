import { describe, expect, it } from 'vitest'

import { AgentSessionEntitySchema, CreateAgentSessionSchema } from '../agentSessions'
import {
  AgentSessionWorkspaceSourceSchema,
  AgentWorkspaceEntitySchema,
  parseWorkspaceIcon,
  RegisterAgentWorkspaceSchema,
  UpdateAgentWorkspaceSchema
} from '../agentWorkspaces'

describe('AgentWorkspaceEntitySchema', () => {
  const workspace = {
    id: '550e8400-e29b-41d4-a716-446655440000',
    name: 'workspace',
    path: '/tmp/workspace',
    type: 'user',
    orderKey: 'a0',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z'
  }

  it('describes normalized workspace rows', () => {
    expect(AgentWorkspaceEntitySchema.parse(workspace)).toEqual(workspace)
  })

  it('accepts workspace display-name and icon updates', () => {
    expect(UpdateAgentWorkspaceSchema.parse({ name: 'Renamed workspace' })).toEqual({ name: 'Renamed workspace' })
    expect(UpdateAgentWorkspaceSchema.parse({ icon: 'lucide:rocket' })).toEqual({ icon: 'lucide:rocket' })
    expect(UpdateAgentWorkspaceSchema.parse({ icon: null })).toEqual({ icon: null })
    expect(UpdateAgentWorkspaceSchema.parse({ name: 'Renamed', icon: 'emoji:🚀' })).toEqual({
      name: 'Renamed',
      icon: 'emoji:🚀'
    })
    expect(UpdateAgentWorkspaceSchema.safeParse({}).success).toBe(false)
    expect(UpdateAgentWorkspaceSchema.safeParse({ name: '   ' }).success).toBe(false)
    expect(UpdateAgentWorkspaceSchema.safeParse({ icon: 'lucide:nonexistent' }).success).toBe(false)
    expect(UpdateAgentWorkspaceSchema.safeParse({ icon: 'emoji:' }).success).toBe(false)
    expect(UpdateAgentWorkspaceSchema.safeParse({ path: '/tmp/renamed' }).success).toBe(false)
  })

  it('parses curated lucide, emoji, and https url workspace icons and rejects invalid values', () => {
    expect(parseWorkspaceIcon(null)).toBeNull()
    expect(parseWorkspaceIcon(undefined)).toBeNull()
    expect(parseWorkspaceIcon('lucide:folder')).toEqual({ kind: 'lucide', id: 'folder' })
    expect(parseWorkspaceIcon('emoji:📦')).toEqual({ kind: 'emoji', value: '📦' })
    expect(parseWorkspaceIcon('url:https://github.com/lobehub.png?size=64')).toEqual({
      kind: 'url',
      url: 'https://github.com/lobehub.png?size=64'
    })
    expect(parseWorkspaceIcon('lucide:missing-icon')).toBeNull()
    expect(parseWorkspaceIcon('emoji:   ')).toBeNull()
    expect(parseWorkspaceIcon('unknown:foo')).toBeNull()
    expect(parseWorkspaceIcon('url:')).toBeNull()
    expect(parseWorkspaceIcon('url:http://github.com/lobehub.png')).toBeNull()
    expect(parseWorkspaceIcon('url:javascript:alert(1)')).toBeNull()
    expect(parseWorkspaceIcon('url:file:///etc/passwd')).toBeNull()
    expect(parseWorkspaceIcon('url:https://user:pass@github.com/lobehub.png')).toBeNull()
    expect(parseWorkspaceIcon('url:https://github.com/with space.png')).toBeNull()
    expect(parseWorkspaceIcon(`url:https://github.com/${'a'.repeat(500)}.png`)).toBeNull()

    expect(
      RegisterAgentWorkspaceSchema.parse({
        path: '/tmp/project',
        name: 'Project',
        icon: 'lucide:terminal'
      })
    ).toEqual({
      path: '/tmp/project',
      name: 'Project',
      icon: 'lucide:terminal'
    })
    expect(
      RegisterAgentWorkspaceSchema.parse({
        path: '/tmp/project',
        name: 'LobeHub',
        icon: 'url:https://github.com/lobehub.png?size=64'
      })
    ).toEqual({
      path: '/tmp/project',
      name: 'LobeHub',
      icon: 'url:https://github.com/lobehub.png?size=64'
    })
    expect(
      UpdateAgentWorkspaceSchema.parse({
        icon: 'url:https://avatars.githubusercontent.com/u/131470832?s=64'
      })
    ).toEqual({
      icon: 'url:https://avatars.githubusercontent.com/u/131470832?s=64'
    })
    expect(
      RegisterAgentWorkspaceSchema.parse({
        path: '/tmp/project',
        icon: null
      })
    ).toEqual({
      path: '/tmp/project',
      icon: null
    })
    expect(
      RegisterAgentWorkspaceSchema.safeParse({
        path: '/tmp/project',
        icon: 'lucide:not-in-allowlist'
      }).success
    ).toBe(false)
    expect(
      RegisterAgentWorkspaceSchema.safeParse({
        path: '/tmp/project',
        icon: 'url:http://insecure.example.com/icon.png'
      }).success
    ).toBe(false)
  })

  it('exposes workspace on sessions instead of accessiblePaths', () => {
    const session = {
      id: 'session-1',
      agentId: 'agent-1',
      name: 'Session',
      isNameManuallyEdited: false,
      description: '',
      workspaceId: workspace.id,
      workspace,
      orderKey: 'a0',
      lastActivityAt: '2026-01-01T00:00:00.000Z',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z'
    }

    expect(AgentSessionEntitySchema.parse(session).workspace?.path).toBe('/tmp/workspace')
    expect(AgentSessionEntitySchema.safeParse({ ...session, accessiblePaths: ['/tmp/workspace'] }).success).toBe(false)
  })

  it('rejects sessions without a workspace binding', () => {
    expect(
      AgentSessionEntitySchema.safeParse({
        id: 'session-1',
        agentId: 'agent-1',
        name: 'Session',
        isNameManuallyEdited: false,
        description: '',
        workspaceId: null,
        workspace: null,
        orderKey: 'a0',
        lastActivityAt: '2026-01-01T00:00:00.000Z',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z'
      }).success
    ).toBe(false)
  })

  it('requires workspace selection on session create', () => {
    expect(
      CreateAgentSessionSchema.parse({
        agentId: 'agent-1',
        name: 'Session',
        workspace: { type: 'user', workspaceId: workspace.id }
      }).workspace
    ).toEqual({ type: 'user', workspaceId: workspace.id })
    expect(
      CreateAgentSessionSchema.parse({
        agentId: 'agent-1',
        name: 'Session',
        workspace: { type: 'system' }
      }).workspace
    ).toEqual({ type: 'system' })
    expect(CreateAgentSessionSchema.safeParse({ agentId: 'agent-1', name: 'Session' }).success).toBe(false)
  })

  it('rejects malformed workspace source shapes', () => {
    expect(AgentSessionWorkspaceSourceSchema.safeParse({ type: 'user' }).success).toBe(false)
    expect(AgentSessionWorkspaceSourceSchema.safeParse({ type: 'user', workspaceId: '' }).success).toBe(false)
    expect(AgentSessionWorkspaceSourceSchema.safeParse({ type: 'external', workspaceId: workspace.id }).success).toBe(
      false
    )
    expect(AgentSessionWorkspaceSourceSchema.safeParse({ type: 'system', workspaceId: workspace.id }).success).toBe(
      false
    )
  })
})
