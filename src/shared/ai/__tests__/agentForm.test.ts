import { describe, expect, it } from 'vitest'

import type { AgentEntity } from '@shared/data/api/schemas/agents'

import {
  type AgentFormState,
  applyAgentFormPatch,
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
        env_vars: {
          DEBUG: '1',
          NODE_ENV: 'production'
        }
      }
    })
    const state = buildInitialAgentFormState(agent)
    expect(state.avatar).toBe('🚀')
    expect(state.permissionMode).toBe('bypassPermissions')
    expect(state.envVarsText).toBe('DEBUG=1\nNODE_ENV=production')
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

// Tier models are explicit pins: empty follows the primary, non-empty stays on
// primary changes so an explicit same-model pin survives autosave baselines.
describe('applyAgentFormPatch model change', () => {
  const agent = createAgent({ planModel: 'anthropic::claude-opus-4', smallModel: 'anthropic::claude-haiku-4' })

  it('preserves the plan and small models when the primary model changes', () => {
    const baseline = buildInitialAgentFormState(agent)
    const next = applyAgentFormPatch(baseline, { model: 'openai::gpt-5' })

    expect(diffAgentUpdate(baseline, next)?.dto).toEqual({
      model: 'openai::gpt-5'
    })
  })

  it('preserves tiers that equal the old primary so explicit same-model pins survive', () => {
    const copied = createAgent({
      model: 'anthropic::claude-sonnet-4-5',
      planModel: 'anthropic::claude-sonnet-4-5',
      smallModel: 'anthropic::claude-sonnet-4-5'
    })
    const baseline = buildInitialAgentFormState(copied)
    const next = applyAgentFormPatch(baseline, { model: 'openai::gpt-5' })

    expect(next).toMatchObject({
      planModel: 'anthropic::claude-sonnet-4-5',
      smallModel: 'anthropic::claude-sonnet-4-5'
    })
    expect(diffAgentUpdate(baseline, next)?.dto).toEqual({
      model: 'openai::gpt-5'
    })
  })

  it('preserves an explicit same-model pin across an autosave baseline advance', () => {
    // P with no override, explicitly pin Sonnet P, autosave persists it, then
    // P->Q must keep the explicit P instead of clearing it as an auto-copy.
    const baseline = buildInitialAgentFormState(createAgent({ model: 'provider::p' }))
    const pinned = applyAgentFormPatch(baseline, { planModel: 'provider::p' })
    const savedBaseline = { ...baseline, planModel: pinned.planModel }
    const next = applyAgentFormPatch(savedBaseline, { model: 'provider::q' })

    expect(next).toMatchObject({ model: 'provider::q', planModel: 'provider::p' })
    expect(diffAgentUpdate(savedBaseline, next)?.dto).toEqual({ model: 'provider::q' })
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

  it('preserves an explicit tier when the primary detours through it and back', () => {
    // A/B, switch A->B then B->A keeps B instead of clearing it.
    const explicit = createAgent({
      model: 'provider::a',
      planModel: 'provider::b',
      smallModel: 'provider::c'
    })
    const baseline = buildInitialAgentFormState(explicit)
    const afterFirst = applyAgentFormPatch(baseline, { model: 'provider::b' })

    expect(afterFirst).toMatchObject({ model: 'provider::b', planModel: 'provider::b' })

    const afterSecond = applyAgentFormPatch(afterFirst, { model: 'provider::a' })

    expect(afterSecond).toMatchObject({ model: 'provider::a', planModel: 'provider::b', smallModel: 'provider::c' })
    expect(diffAgentUpdate(baseline, afterSecond)).toBeNull()
  })

  it('preserves an explicit tier when the primary moves on to a third model', () => {
    const explicit = createAgent({ model: 'provider::a', planModel: 'provider::b' })
    const baseline = buildInitialAgentFormState(explicit)
    const afterFirst = applyAgentFormPatch(baseline, { model: 'provider::b' })
    const afterSecond = applyAgentFormPatch(afterFirst, { model: 'provider::c' })

    expect(afterSecond).toMatchObject({ model: 'provider::c', planModel: 'provider::b' })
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
  it('persists the bootstrap opt-out when toggled on', () => {
    const baseline = buildInitialAgentFormState(createAgent())
    const next = { ...baseline, bootstrapDisabled: true }
    expect(diffAgentUpdate(baseline, next)?.dto.configuration).toEqual({ bootstrap_disabled: true })
  })

  it('omits the bootstrap key when a toggle is reverted to baseline', () => {
    const baseline = buildInitialAgentFormState(createAgent())
    const toggled = { ...baseline, bootstrapDisabled: true }
    const reverted = { ...toggled, bootstrapDisabled: baseline.bootstrapDisabled, avatar: '🚀' }
    const configuration = diffAgentUpdate(baseline, reverted)?.dto.configuration
    expect(configuration).toEqual({ avatar: '🚀' })
    expect(configuration).not.toHaveProperty('bootstrap_disabled')
  })

  it('does not patch unchanged bootstrap opt-out', () => {
    const baseline = buildInitialAgentFormState(createAgent({ configuration: { bootstrap_disabled: true } }))
    expect(diffAgentUpdate(baseline, { ...baseline })).toBeNull()
    expect(diffAgentUpdate(baseline, { ...baseline, name: 'Renamed' })?.dto).toEqual({ name: 'Renamed' })
  })

  it('persists explicit false when turning off a saved bootstrap opt-out', () => {
    const baseline = buildInitialAgentFormState(createAgent({ configuration: { bootstrap_disabled: true } }))
    const next = { ...baseline, bootstrapDisabled: false }
    expect(diffAgentUpdate(baseline, next)?.dto.configuration).toEqual({ bootstrap_disabled: false })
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
