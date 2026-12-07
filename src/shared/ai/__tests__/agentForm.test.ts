import { describe, expect, it } from 'vitest'

import {
  AgentConfigurationSchema,
  type AgentEntity,
  normalizeAgentWelcomeMessage
} from '@shared/data/api/schemas/agents'

import {
  type AgentFormState,
  applyAgentFormPatch,
  buildAgentSettingsConfiguration,
  buildInitialAgentFormState,
  diffAgentSaveIntent,
  diffAgentUpdate
} from '../agentForm'

function createAgent(overrides: Partial<AgentEntity> = {}): AgentEntity {
  return {
    id: 'a-1',
    type: 'claude-code',
    name: 'Agent',
    description: '',
    model: 'anthropic::claude-sonnet-4-5',
    modelName: null,
    instructions: '',
    mcps: [],
    configuration: {},
    orderKey: 'k',
    createdAt: '2026-04-20T00:00:00.000Z',
    updatedAt: '2026-04-20T00:00:00.000Z',
    ...overrides
  }
}

describe('buildInitialAgentFormState', () => {
  it('copies AgentBase fields to form state', () => {
    const agent = createAgent({
      name: 'Demo',
      description: 'd',
      model: 'p-1::m-1',
      planModel: 'p-1::p-1',
      smallModel: 'p-1::s-1',
      instructions: 'hi',
      mcps: ['mcp-1']
    })
    const state = buildInitialAgentFormState(agent)
    expect(state).toMatchObject({
      name: 'Demo',
      description: 'd',
      model: 'p-1::m-1',
      planModel: 'p-1::p-1',
      smallModel: 'p-1::s-1',
      instructions: 'hi',
      mcps: ['mcp-1']
    })
  })

  it('uses the provided enabled skill ids as form state', () => {
    const state = buildInitialAgentFormState(createAgent(), ['skill-1', 'skill-2'])

    expect(state.skillIds).toEqual(['skill-1', 'skill-2'])
  })

  it('lifts configuration sub-keys onto the flat form object', () => {
    const agent = createAgent({
      configuration: {
        avatar: '🚀',
        permission_mode: 'bypassPermissions',
        heartbeat_enabled: true,
        heartbeat_interval: 15,
        env_vars: {
          DEBUG: '1',
          NODE_ENV: 'production'
        }
      }
    })
    const state = buildInitialAgentFormState(agent)
    expect(state.avatar).toBe('🚀')
    expect(state.permissionMode).toBe('bypassPermissions')
    expect(state.heartbeatEnabled).toBe(true)
    expect(state.heartbeatInterval).toBe(15)
    expect(state.envVarsText).toBe('DEBUG=1\nNODE_ENV=production')
  })

  it('clamps an out-of-range stored heartbeat interval the same way the main process does', () => {
    // A stored 5000 would otherwise render in the form while the main-side
    // sync schedules 1440 — form and schedule must agree.
    expect(
      buildInitialAgentFormState(createAgent({ configuration: { heartbeat_interval: 5000 } })).heartbeatInterval
    ).toBe(1440)
    expect(
      buildInitialAgentFormState(createAgent({ configuration: { heartbeat_interval: 0.4 } })).heartbeatInterval
    ).toBe(1)
    expect(
      buildInitialAgentFormState(createAgent({ configuration: { heartbeat_interval: -3 } })).heartbeatInterval
    ).toBe(30)
  })
})

describe('applyAgentFormPatch', () => {
  it('normalizes the patched permission mode', () => {
    const draft = buildInitialAgentFormState()
    const next = applyAgentFormPatch(draft, { permissionMode: 'acceptEdits' })

    expect(next.permissionMode).toBe('acceptEdits')
  })

  it('keeps other fields untouched when patching permission mode', () => {
    const draft = buildInitialAgentFormState(
      createAgent({ configuration: { permission_mode: 'bypassPermissions', avatar: '🚀' } })
    )
    const next = applyAgentFormPatch(draft, { permissionMode: 'default' })

    expect(next.permissionMode).toBe('default')
    expect(next.avatar).toBe('🚀')
  })
})

// AC5: an Agent whose model changes must not keep a plan or small model chosen for the old one.
describe('applyAgentFormPatch model change', () => {
  const agent = createAgent({ planModel: 'anthropic::claude-opus-4', smallModel: 'anthropic::claude-haiku-4' })

  it('clears the plan and small models and saves them as cleared', () => {
    const baseline = buildInitialAgentFormState(agent)
    const next = applyAgentFormPatch(baseline, { model: 'openai::gpt-5' })

    expect(diffAgentUpdate(baseline, next)?.dto).toEqual({
      model: 'openai::gpt-5',
      planModel: null,
      smallModel: null
    })
  })

  it('keeps them when the model is unchanged or another field is patched', () => {
    const baseline = buildInitialAgentFormState(agent)

    expect(applyAgentFormPatch(baseline, { model: baseline.model })).toMatchObject({
      planModel: 'anthropic::claude-opus-4',
      smallModel: 'anthropic::claude-haiku-4'
    })
    expect(applyAgentFormPatch(baseline, { name: 'Renamed' })).toMatchObject({
      planModel: 'anthropic::claude-opus-4',
      smallModel: 'anthropic::claude-haiku-4'
    })
  })
})

describe('diffAgentSaveIntent', () => {
  it('wraps update diffs for the edit dialog save handler', () => {
    const agent = createAgent()
    const baseline = buildInitialAgentFormState(agent)
    const next = { ...baseline, name: 'Renamed' }

    expect(diffAgentSaveIntent(next, baseline)).toEqual({
      kind: 'update',
      payload: { name: 'Renamed' }
    })
  })
})

describe('diffAgentUpdate', () => {
  it('round-trips an edited heartbeat timeout without changing the interval or toggle', () => {
    const baseline = buildInitialAgentFormState(createAgent({ configuration: { heartbeat_enabled: true } }))
    expect(baseline.heartbeatTimeoutMinutes).toBe(2)
    const next = applyAgentFormPatch(baseline, { heartbeatTimeoutMinutes: 10 })
    const update = diffAgentUpdate(baseline, next)
    expect(update?.dto).toEqual({ configuration: { heartbeat_timeout_minutes: 10 } })
    const saved = buildInitialAgentFormState(
      createAgent({ configuration: AgentConfigurationSchema.parse(update?.dto.configuration) })
    )
    expect(saved.heartbeatTimeoutMinutes).toBe(10)
  })

  it('returns null when nothing changed', () => {
    const agent = createAgent()
    const baseline = buildInitialAgentFormState(agent)
    expect(diffAgentUpdate(baseline, baseline)).toBeNull()
  })

  // Catches a save that sends the whole map, which would drop a block another window saved meanwhile.
  it('saves only the prompt override blocks that were edited or restored', () => {
    const baseline = buildInitialAgentFormState(
      createAgent({
        type: 'pi-durable',
        configuration: { prompt_overrides: { citations: 'Cite briefly.', skills: 'Mine.' } }
      })
    )

    const edited = applyAgentFormPatch(baseline, {
      promptOverrides: { citations: 'Cite briefly.', skills: 'Mine.', memories: 'Remember.' }
    })
    const restored = applyAgentFormPatch(baseline, { promptOverrides: { skills: 'Mine.' } })

    expect(diffAgentUpdate(baseline, edited)?.dto).toEqual({
      configuration: { prompt_overrides: { memories: 'Remember.' } }
    })
    expect(diffAgentUpdate(baseline, restored)?.dto).toEqual({
      configuration: { prompt_overrides: { citations: null } }
    })
  })

  it('includes only changed top-level keys in the PATCH payload', () => {
    const agent = createAgent()
    const baseline = buildInitialAgentFormState(agent)
    const next = { ...baseline, name: 'Renamed', instructions: 'new prompt' }

    const result = diffAgentUpdate(baseline, next)
    expect(result?.dto).toEqual({
      name: 'Renamed',
      instructions: 'new prompt'
    })
  })

  it('emits knowledgeBaseIds when the bound knowledge bases change', () => {
    const agent = createAgent({ knowledgeBaseIds: ['kb-1'] })
    const baseline = buildInitialAgentFormState(agent)
    const next = { ...baseline, knowledgeBaseIds: ['kb-2'] }

    const result = diffAgentUpdate(baseline, next)

    expect(result?.dto).toEqual({ knowledgeBaseIds: ['kb-2'] })
  })

  it('does not emit knowledgeBaseIds when the bound knowledge base set is only reordered', () => {
    const agent = createAgent({ knowledgeBaseIds: ['kb-1', 'kb-2'] })
    const baseline = buildInitialAgentFormState(agent)
    const next = { ...baseline, knowledgeBaseIds: ['kb-2', 'kb-1'] }

    expect(diffAgentUpdate(baseline, next)).toBeNull()
  })

  it('includes skillUpdates when the enabled skill set changes', () => {
    const agent = createAgent()
    const baseline = buildInitialAgentFormState(agent, ['skill-1'])
    const next = { ...baseline, skillIds: ['skill-2'] }

    const result = diffAgentUpdate(baseline, next)

    expect(result?.dto).toEqual({
      skillUpdates: [
        { skillId: 'skill-1', isEnabled: false },
        { skillId: 'skill-2', isEnabled: true }
      ]
    })
  })

  it('does not emit skillUpdates when the enabled skill set is only reordered', () => {
    const agent = createAgent()
    const baseline = buildInitialAgentFormState(agent, ['skill-1', 'skill-2'])
    const next = { ...baseline, skillIds: ['skill-2', 'skill-1'] }

    expect(diffAgentUpdate(baseline, next)).toBeNull()
  })

  it('preserves UniqueModelIds in the PATCH payload without legacy conversion', () => {
    const agent = createAgent({
      model: 'anthropic::claude-sonnet-4-5',
      planModel: 'anthropic::claude-haiku-4-5',
      smallModel: 'anthropic::claude-opus-4-5'
    })
    const baseline = buildInitialAgentFormState(agent)
    const next: AgentFormState = {
      ...baseline,
      model: 'anthropic::claude-sonnet-4-6',
      planModel: 'anthropic::claude-haiku-4-6',
      smallModel: ''
    }

    const result = diffAgentUpdate(baseline, next)

    expect(result?.dto).toMatchObject({
      model: 'anthropic::claude-sonnet-4-6',
      planModel: 'anthropic::claude-haiku-4-6',
      // Clearing a tier emits null: the PATCH must reach the column as SQL
      // NULL, not be dropped as an omitted field.
      smallModel: null
    })
  })

  it('emits only edited configuration keys', () => {
    const agent = createAgent({
      configuration: { avatar: '🤖', plugin_state: 'keep-me' }
    })
    const baseline = buildInitialAgentFormState(agent)
    const next = { ...baseline, avatar: '🚀' }

    const result = diffAgentUpdate(baseline, next)
    // Main preserves plugin_state by merging this intent into the latest row.
    expect(result?.dto.configuration).toEqual({ avatar: '🚀' })
  })

  it('round-trips env_vars through the textarea format', () => {
    const agent = createAgent({ configuration: { env_vars: { A: '1' } } })
    const baseline = buildInitialAgentFormState(agent)
    // User appends a line via the textarea control.
    const next = { ...baseline, envVarsText: 'A=1\nB=2' }

    const result = diffAgentUpdate(baseline, next)
    expect(result?.dto.configuration).toMatchObject({
      env_vars: {
        A: '1',
        B: '2'
      }
    })
  })

  it('preserves env var value whitespace after the first equals sign', () => {
    const agent = createAgent({ configuration: { env_vars: {} } })
    const baseline = buildInitialAgentFormState(agent)
    const next = { ...baseline, envVarsText: 'TOKEN= abc \nEMPTY=  \nSPACED_KEY =value=with=equals' }

    const result = diffAgentUpdate(baseline, next)
    expect(result?.dto.configuration).toMatchObject({
      env_vars: {
        TOKEN: ' abc ',
        EMPTY: '  ',
        SPACED_KEY: 'value=with=equals'
      }
    })
  })

  it('persists the explicit default permission mode when switching back from another mode', () => {
    const agent = createAgent({ configuration: { permission_mode: 'plan' } })
    const baseline = buildInitialAgentFormState(agent)
    const next = { ...baseline, permissionMode: 'default' }

    const result = diffAgentUpdate(baseline, next)
    expect(result?.dto.configuration).toMatchObject({
      permission_mode: 'default'
    })
  })
})

describe('agent reply language tri-state', () => {
  it('maps persisted language values onto mode + draft', () => {
    expect(buildInitialAgentFormState(createAgent())).toMatchObject({ languageMode: 'inherit', languageCustom: '' })
    expect(buildInitialAgentFormState(createAgent({ configuration: { language: null } }))).toMatchObject({
      languageMode: 'off',
      languageCustom: ''
    })
    expect(buildInitialAgentFormState(createAgent({ configuration: { language: '  Thai ' } }))).toMatchObject({
      languageMode: 'custom',
      languageCustom: 'Thai'
    })
  })

  it('keeps an invalid persisted label as a raw draft instead of silently dropping it', () => {
    const state = buildInitialAgentFormState(createAgent({ configuration: { language: 'a\nb' } }))

    expect(state).toMatchObject({ languageMode: 'custom', languageCustom: 'a\nb' })
  })

  it('emits the override string when switching inherit to custom', () => {
    const baseline = buildInitialAgentFormState(createAgent())
    const next = { ...baseline, languageMode: 'custom' as const, languageCustom: '日本語' }

    expect(diffAgentUpdate(baseline, next)?.dto.configuration).toMatchObject({ language: '日本語' })
  })

  it('emits null when switching to no constraint so the opt-out persists', () => {
    const baseline = buildInitialAgentFormState(createAgent({ configuration: { language: 'English' } }))
    const next = { ...baseline, languageMode: 'off' as const }

    expect(diffAgentUpdate(baseline, next)?.dto.configuration).toMatchObject({ language: null })
  })

  it('emits an explicit undefined key removal when switching back to inherit', () => {
    const baseline = buildInitialAgentFormState(createAgent({ configuration: { language: null } }))
    const next = { ...baseline, languageMode: 'inherit' as const }

    const configuration = diffAgentUpdate(baseline, next)?.dto.configuration
    expect(configuration && 'language' in configuration).toBe(true)
    expect(configuration?.language).toBeUndefined()
  })

  it('emits nothing for an empty custom draft so invalid input never persists', () => {
    const baseline = buildInitialAgentFormState(createAgent())
    const next = { ...baseline, languageMode: 'custom' as const, languageCustom: '   ' }

    expect(diffAgentUpdate(baseline, next)).toBeNull()
  })

  it('treats whitespace-equivalent custom drafts as unchanged', () => {
    const baseline = buildInitialAgentFormState(createAgent({ configuration: { language: 'English' } }))
    const next = { ...baseline, languageCustom: '  English  ' }

    expect(diffAgentUpdate(baseline, next)).toBeNull()
  })
})

describe('agent welcome message', () => {
  it('defaults to an empty string and hydrates persisted markdown content', () => {
    expect(buildInitialAgentFormState(createAgent()).welcomeMessage).toBe('')
    expect(
      buildInitialAgentFormState(
        createAgent({ configuration: { welcome_message: '## Welcome\n\n1. Ask a question\n2. Run a task' } })
      ).welcomeMessage
    ).toBe('## Welcome\n\n1. Ask a question\n2. Run a task')
  })

  it('emits welcome_message patches when edited and cleared', () => {
    const baseline = buildInitialAgentFormState(createAgent())
    const edited = { ...baseline, welcomeMessage: 'Hi!\n- Option 1\n- Option 2' }
    expect(diffAgentUpdate(baseline, edited)?.dto.configuration).toEqual({
      welcome_message: 'Hi!\n- Option 1\n- Option 2'
    })

    const cleared = { ...edited, welcomeMessage: '' }
    expect(diffAgentUpdate(edited, cleared)?.dto.configuration).toEqual({
      welcome_message: ''
    })
  })

  it('includes welcome_message in create configuration when non-empty', () => {
    const configuration = buildAgentSettingsConfiguration({
      languageMode: 'inherit',
      languageCustom: '',
      heartbeatEnabled: false,
      heartbeatInterval: 30,
      heartbeatTimeoutMinutes: 10,
      envVarsText: '',
      welcomeMessage: '**Hello!** Pick an option.'
    })

    expect(configuration.welcome_message).toBe('**Hello!** Pick an option.')
  })

  it('normalizes empty and whitespace-only welcome messages to null', () => {
    expect(normalizeAgentWelcomeMessage(undefined)).toBeNull()
    expect(normalizeAgentWelcomeMessage(null)).toBeNull()
    expect(normalizeAgentWelcomeMessage('')).toBeNull()
    expect(normalizeAgentWelcomeMessage('   \n\t  ')).toBeNull()
    expect(normalizeAgentWelcomeMessage('  # Hello  ')).toBe('  # Hello  ')
  })
})
