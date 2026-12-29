import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { AgentEntity } from '@shared/data/api/schemas/agents'
import type { InstalledSkill } from '@shared/data/api/schemas/skills'

const mocks = vi.hoisted(() => ({
  agent: null as AgentEntity | null,
  server: {
    id: 'mcp-probe',
    name: 'Stock',
    type: 'stdio',
    isActive: true,
    toolSettings: { read: { autoApprove: false } }
  },
  skills: [] as InstalledSkill[]
}))

vi.mock('@application', () => ({
  application: {
    get: vi.fn((key: string) => {
      throw new Error(`Unexpected application.get(${key})`)
    }),
    getExisting: vi.fn(() => undefined),
    getPath: vi.fn((key: string) => `/tmp/cherry-test/${key}`)
  }
}))

vi.mock('@data/services/AgentService', () => ({
  agentService: {
    getAgent: vi.fn((id: string) => (mocks.agent?.id === id ? mocks.agent : null))
  }
}))

vi.mock('@data/services/AgentGlobalSkillService', () => ({
  agentGlobalSkillService: {
    list: vi.fn(() => mocks.skills),
    onGlobalEnabledChanged: vi.fn(() => () => {})
  }
}))

vi.mock('@data/services/McpServerService', () => ({
  mcpServerService: {
    findByIdOrName: (id: string) => (id === mocks.server.id ? mocks.server : undefined)
  }
}))

import { resolveCustomLocalAgentSkills } from '@main/ai/runtime/localAgentSkillMount'

import { computeLocalAgentProfileSignature, computeLocalAgentProfileSignatureFromAgent } from '../localContext'

function makeSkill(id: string, folderName: string, isEnabled = true): InstalledSkill {
  return {
    id,
    name: folderName,
    description: `${folderName} description`,
    folderName,
    source: 'builtin',
    sourceUrl: null,
    namespace: null,
    author: null,
    version: '1.0.0',
    sourceTags: [],
    contentHash: `hash-${id}`,
    isGlobalEnabled: true,
    isEnabled,
    mirrorEnabled: false,
    createdAt: '2026-12-28T00:00:00.000Z',
    updatedAt: '2026-12-28T00:00:00.000Z'
  }
}

describe('local Agent profile changes', () => {
  beforeEach(() => {
    mocks.server.isActive = true
    mocks.server.toolSettings.read.autoApprove = false
    mocks.agent = {
      id: 'local-agent-1',
      name: 'Custom Claude Profile',
      type: 'local',
      model: null,
      modelName: null,
      instructions: 'Be concise.',
      mcps: ['mcp-probe'],
      knowledgeBaseIds: [],
      disabledTools: [],
      configuration: { local_profile: true },
      localRuntime: {
        providerId: 'prov-claude',
        presetId: 'claude',
        enabled: true,
        args: [],
        env: {},
        browserControl: 'disabled'
      },
      orderKey: 'a0',
      createdAt: '2026-12-28T00:00:00.000Z',
      updatedAt: '2026-12-28T00:00:00.000Z'
    }
    mocks.skills = [
      makeSkill('builtin-computer-id', 'cherry-computer', true),
      makeSkill('builtin-browser-id', 'cherry-browser', true),
      makeSkill('user-skill-id', 'cherry-probe-skill', true)
    ]
  })

  it('refreshes leases on MCP activation but keeps the connection for live approval changes', () => {
    mocks.server.isActive = false
    const inactive = computeLocalAgentProfileSignature('local-agent-1')
    mocks.server.isActive = true
    const active = computeLocalAgentProfileSignature('local-agent-1')
    expect(active).not.toBe(inactive)
    mocks.server.toolSettings.read.autoApprove = true
    expect(computeLocalAgentProfileSignature('local-agent-1')).toBe(active)
  })

  it('converges driver launch signature and connection reconcile signature when unavailable builtin skills are seeded', async () => {
    const attached = await resolveCustomLocalAgentSkills('local-agent-1')
    expect(attached.map((skill) => skill.id)).toEqual(['user-skill-id'])

    const launchSignature = computeLocalAgentProfileSignatureFromAgent(mocks.agent, {
      enabledSkillIds: attached.map((skill) => skill.id)
    })
    const reconcileSignature = computeLocalAgentProfileSignature('local-agent-1')

    expect(reconcileSignature).toBe(launchSignature)
  })
})
