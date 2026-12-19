import { describe, expect, it } from 'vitest'

import { DEFAULT_AGENT_SESSION_SHOW_CONFIG } from '@shared/data/types/conversationList'

import {
  getSidebarBadgeSlotPreferenceKey,
  getSuppressedShowFieldForDisplayMode,
  isSessionShowSlotEnabled,
  normalizeAgentSessionShowConfig,
  resolveEffectiveSessionShow,
  resolveSessionDisplayModelLabel
} from '../sessionShowHelpers'

describe('sessionShowHelpers', () => {
  it('normalizes missing or partial show preferences with defaults', () => {
    expect(normalizeAgentSessionShowConfig(undefined)).toEqual(DEFAULT_AGENT_SESSION_SHOW_CONFIG)
    expect(normalizeAgentSessionShowConfig({ time: true })).toEqual({
      agentAvatar: true,
      time: true,
      project: false,
      model: false,
      slots: {}
    })
  })

  it('suppresses the dimension already represented by the active display mode', () => {
    const allEnabled = {
      agentAvatar: true,
      time: true,
      project: true,
      model: true,
      slots: {}
    }

    expect(getSuppressedShowFieldForDisplayMode('time')).toBe('time')
    expect(getSuppressedShowFieldForDisplayMode('workdir')).toBe('project')
    expect(getSuppressedShowFieldForDisplayMode('agent')).toBe('agentAvatar')

    expect(resolveEffectiveSessionShow(allEnabled, 'time')).toEqual({
      agentAvatar: true,
      time: false,
      project: true,
      model: true
    })
    expect(resolveEffectiveSessionShow(allEnabled, 'workdir')).toEqual({
      agentAvatar: true,
      time: true,
      project: false,
      model: true
    })
    expect(resolveEffectiveSessionShow(allEnabled, 'agent')).toEqual({
      agentAvatar: false,
      time: true,
      project: true,
      model: true
    })
    expect(resolveEffectiveSessionShow(allEnabled, 'time', { hasAgentFilter: true })).toEqual({
      agentAvatar: false,
      time: false,
      project: true,
      model: true
    })
  })

  it('resolves plugin slot visibility using explicit override over defaultVisible', () => {
    const key = getSidebarBadgeSlotPreferenceKey('builtin.vcs', 'worktree')
    expect(key).toBe('builtin.vcs:worktree')
    expect(isSessionShowSlotEnabled(DEFAULT_AGENT_SESSION_SHOW_CONFIG, key, false)).toBe(false)
    expect(isSessionShowSlotEnabled(DEFAULT_AGENT_SESSION_SHOW_CONFIG, key, true)).toBe(true)
    expect(isSessionShowSlotEnabled({ ...DEFAULT_AGENT_SESSION_SHOW_CONFIG, slots: { [key]: false } }, key, true)).toBe(
      false
    )
    expect(isSessionShowSlotEnabled({ ...DEFAULT_AGENT_SESSION_SHOW_CONFIG, slots: { [key]: true } }, key, false)).toBe(
      true
    )
  })

  it('resolves session display model labels from catalog, agent fallback, or model id', () => {
    const catalog = new Map([
      ['provider-a::claude-sonnet', 'Claude Sonnet 4'],
      ['provider-b::gpt-5', 'GPT-5']
    ])

    expect(resolveSessionDisplayModelLabel({ model: 'provider-a::claude-sonnet' }, undefined, catalog)).toBe(
      'Claude Sonnet 4'
    )
    expect(
      resolveSessionDisplayModelLabel({ model: null }, { model: 'provider-b::gpt-5', modelName: 'Fallback' }, catalog)
    ).toBe('GPT-5')
    expect(
      resolveSessionDisplayModelLabel(
        { model: null },
        { model: 'provider-x::custom', modelName: 'Custom Model' },
        undefined
      )
    ).toBe('Custom Model')
    expect(
      resolveSessionDisplayModelLabel(
        { model: 'provider-x::override' },
        { model: 'provider-x::base', modelName: 'Base' },
        undefined
      )
    ).toBe('override')
    expect(resolveSessionDisplayModelLabel({}, undefined, catalog, 'provider-b::gpt-5')).toBe('GPT-5')
    expect(resolveSessionDisplayModelLabel({}, undefined, catalog, null)).toBeNull()
  })

  it('never falls back to global chat default model for local agents', () => {
    const catalog = new Map([
      ['provider-a::claude-sonnet', 'Claude Sonnet 4'],
      ['provider-b::gpt-5', 'GPT-5']
    ])

    expect(
      resolveSessionDisplayModelLabel(
        { model: null },
        { type: 'local', model: null, modelName: null, localRuntime: {} },
        catalog,
        'provider-b::gpt-5'
      )
    ).toBeNull()

    expect(
      resolveSessionDisplayModelLabel(
        { model: null },
        { type: 'local', model: null, modelName: null, localRuntime: { nativeModel: 'claude-code-opus' } },
        catalog,
        'provider-b::gpt-5'
      )
    ).toBe('claude-code-opus')

    expect(
      resolveSessionDisplayModelLabel(
        { model: null },
        {
          type: 'local',
          model: null,
          modelName: null,
          localRuntime: {
            sourceModelViaGateway: true,
            sourceModelId: 'provider-a::claude-sonnet'
          }
        },
        catalog,
        'provider-b::gpt-5'
      )
    ).toBe('Claude Sonnet 4')

    expect(
      resolveSessionDisplayModelLabel(
        { model: null },
        {
          type: 'local',
          model: null,
          modelName: null,
          localRuntime: {
            sourceModelViaGateway: true,
            sourceModelId: 'provider-x::gateway-model'
          }
        },
        undefined,
        'provider-b::gpt-5'
      )
    ).toBe('gateway-model')
  })
})
