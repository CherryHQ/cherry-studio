import { describe, expect, it } from 'vitest'

import { AgentConfigurationSchema, AgentEntitySchema, ListAgentsQuerySchema, UpdateAgentSchema } from '../agents'

describe('AgentEntitySchema', () => {
  const baseAgent = {
    id: '550e8400-e29b-41d4-a716-446655440000',
    type: 'claude-code',
    name: 'Agent',
    description: '',
    instructions: 'You are helpful.',
    model: 'openai::gpt-4',
    orderKey: 'a0',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    modelName: null
  }

  it('requires service-populated modelName instead of defaulting it in Zod', () => {
    const { modelName, ...missingModelName } = baseAgent

    expect(AgentEntitySchema.safeParse(missingModelName).success).toBe(false)
    expect(AgentEntitySchema.parse(baseAgent).modelName).toBe(modelName)
  })

  it('does not expose outer user tags on agents', () => {
    expect(AgentEntitySchema.safeParse({ ...baseAgent, tags: [] }).success).toBe(false)
    expect(UpdateAgentSchema.safeParse({ tagIds: [] }).success).toBe(false)
    expect(ListAgentsQuerySchema.safeParse({ tagIds: ['11111111-1111-4111-8111-111111111111'] }).success).toBe(false)
  })

  it('deduplicates disabledTools at the API parse boundary', () => {
    expect(UpdateAgentSchema.parse({ disabledTools: ['Read', 'Read'] }).disabledTools).toEqual(['Read'])
  })

  it('does not accept create-only skillIds on update', () => {
    expect(UpdateAgentSchema.safeParse({ skillIds: ['skill-b'] }).success).toBe(false)
  })

  it('accepts null model tiers on update: null clears the override, invalid ids stay rejected', () => {
    const parsed = UpdateAgentSchema.parse({ planModel: null, smallModel: null })
    expect(parsed.planModel).toBeNull()
    expect(parsed.smallModel).toBeNull()

    expect(UpdateAgentSchema.parse({ planModel: 'openai::gpt-4' }).planModel).toBe('openai::gpt-4')
    expect(UpdateAgentSchema.safeParse({ planModel: 'no-separator' }).success).toBe(false)
  })

  it('validates the persisted agent reasoning effort', () => {
    expect(AgentConfigurationSchema.parse({ reasoning_effort: 'high' }).reasoning_effort).toBe('high')
    expect(AgentConfigurationSchema.safeParse({ reasoning_effort: 'invalid' }).success).toBe(false)
  })

  it('validates the persisted agent service tier', () => {
    expect(AgentConfigurationSchema.parse({ service_tier: 'fast' }).service_tier).toBe('fast')
    expect(AgentConfigurationSchema.safeParse({ service_tier: 'invalid' }).success).toBe(false)
  })

  it('validates the persisted agent subagent context policy', () => {
    expect(AgentConfigurationSchema.parse({ subagent_context: 'clean' }).subagent_context).toBe('clean')
    expect(AgentConfigurationSchema.parse({ subagent_context: 'inherit' }).subagent_context).toBe('inherit')
    expect(AgentConfigurationSchema.safeParse({ subagent_context: 'full' }).success).toBe(false)
    expect(UpdateAgentSchema.parse({ configuration: { subagent_context: 'inherit' } }).configuration).toEqual({
      subagent_context: 'inherit'
    })
  })

  it('bounds the per-agent language label: trimmed, non-empty, nullable, length-capped', () => {
    expect(AgentConfigurationSchema.parse({ language: '  Thai  ' }).language).toBe('Thai')
    expect(AgentConfigurationSchema.parse({ language: null }).language).toBeNull()
    expect(AgentConfigurationSchema.parse({ language: undefined }).language).toBeUndefined()
    expect(AgentConfigurationSchema.parse({ language: 'x'.repeat(50) }).language).toHaveLength(50)
    expect(AgentConfigurationSchema.safeParse({ language: '   ' }).success).toBe(false)
    expect(AgentConfigurationSchema.safeParse({ language: 'x'.repeat(51) }).success).toBe(false)
  })

  it('accepts first-level configuration patches and preserves explicit removals', () => {
    expect(UpdateAgentSchema.parse({ configuration: { reasoning_effort: 'high' } }).configuration).toEqual({
      reasoning_effort: 'high'
    })

    const parsed = UpdateAgentSchema.parse({ configuration: { reasoning_effort: undefined } })
    expect(parsed.configuration).toHaveProperty('reasoning_effort', undefined)
  })

  it('rejects the inherited-profile source in an update patch (creation-only provenance)', () => {
    // The full configuration schema carries the key for read-back, but the
    // update DTO must never accept a (replacement) source agent id (#25615):
    // bootstrap write-back would otherwise target an unrelated Agent.
    expect(
      AgentConfigurationSchema.parse({ shared_user_profile_source_agent_id: 'source-agent' })
        .shared_user_profile_source_agent_id
    ).toBe('source-agent')
    expect(
      UpdateAgentSchema.safeParse({ configuration: { shared_user_profile_source_agent_id: 'unrelated-agent' } }).success
    ).toBe(false)
    expect(
      UpdateAgentSchema.safeParse({ configuration: { shared_user_profile_source_agent_id: undefined } }).success
    ).toBe(true)
  })

  it('rejects the ever-channel-linked marker in an update patch (activation-only provenance)', () => {
    // The full configuration schema carries the marker for read-back, but
    // the update DTO must never accept setting or clearing it (#25615):
    // a PATCH clearing it would launder a possibly externally-written
    // USER.md back into a trusted inheritance source.
    expect(AgentConfigurationSchema.parse({ ever_channel_linked: true }).ever_channel_linked).toBe(true)
    expect(UpdateAgentSchema.safeParse({ configuration: { ever_channel_linked: false } }).success).toBe(false)
    expect(UpdateAgentSchema.safeParse({ configuration: { ever_channel_linked: undefined } }).success).toBe(true)
  })

  it('preserves only supplied local runtime fields in a patch, including explicit removals', () => {
    const patch = UpdateAgentSchema.parse({
      localRuntime: { args: ['--acp'], executableOverride: undefined }
    })
    expect(patch.localRuntime).toEqual({ args: ['--acp'], executableOverride: undefined })
    expect(UpdateAgentSchema.safeParse({ localRuntime: { args: [1] } }).success).toBe(false)
  })

  it('rejects local execution through the generic Agent configuration', () => {
    const configuration = { localRuntime: { presetId: 'cursor' } }
    expect(AgentConfigurationSchema.safeParse(configuration).success).toBe(false)
    expect(UpdateAgentSchema.safeParse({ configuration }).success).toBe(false)
    expect(UpdateAgentSchema.safeParse({ localRuntime: { presetId: 'unknown' } }).success).toBe(false)
    expect(UpdateAgentSchema.safeParse({ localRuntime: { protocol: 'acp' } }).success).toBe(false)
  })

  it('requires protected settings to go through the local Agent command', () => {
    expect(UpdateAgentSchema.safeParse({ localRuntime: { env: { WORKSPACE: '/test' } } }).success).toBe(true)
    expect(UpdateAgentSchema.safeParse({ localRuntime: { env: { CURSOR_API_KEY: 'local-key' } } }).success).toBe(false)
    expect(UpdateAgentSchema.safeParse({ localRuntime: { clearEnvironment: ['CURSOR_API_KEY'] } }).success).toBe(false)
  })

  it('validates and deduplicates knowledgeBaseIds at the API parse boundary', () => {
    expect(UpdateAgentSchema.parse({ knowledgeBaseIds: ['kb-b', 'kb-b'] }).knowledgeBaseIds).toEqual(['kb-b'])
    expect(UpdateAgentSchema.parse({ knowledgeBaseIds: [] }).knowledgeBaseIds).toEqual([])
    expect(UpdateAgentSchema.safeParse({ knowledgeBaseIds: [''] }).success).toBe(false)
  })

  it('deduplicates update skillUpdates at the API parse boundary', () => {
    expect(
      UpdateAgentSchema.parse({
        skillUpdates: [
          { skillId: 'skill-a', isEnabled: true },
          { skillId: 'skill-b', isEnabled: true },
          { skillId: 'skill-a', isEnabled: false }
        ]
      }).skillUpdates
    ).toEqual([
      { skillId: 'skill-a', isEnabled: false },
      { skillId: 'skill-b', isEnabled: true }
    ])
  })
})
