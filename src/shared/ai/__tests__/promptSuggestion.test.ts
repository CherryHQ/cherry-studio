import { describe, expect, it } from 'vitest'

import { LOCAL_AGENT_PRESETS } from '@shared/data/presets/localAgents'

import { resolveAgentPromptSuggestionCapability } from '../agentSessionRuntimeControls'
import { promptSuggestionForDisplay, supportsPromptSuggestion } from '../promptSuggestion'

it.each([
  '/run tests',
  '@send this',
  'run\u200b tests',
  'run\n tests',
  '-----BEGIN PRIVATE KEY-----',
  'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.signature',
  'x'.repeat(262145)
])('rejects unsafe display text', (text) => {
  expect(promptSuggestionForDisplay(text)).toBe('')
})
it('checks a normalized copy but preserves the original display text', () => {
  expect(promptSuggestionForDisplay('  cafe\u0301 tests  ')).toBe('  cafe\u0301 tests  ')
})

describe('promptSuggestion capability declarations', () => {
  it('resolves built-in, supported local, unavailable local, custom ACP, and retired runtimes', () => {
    expect(resolveAgentPromptSuggestionCapability('claude-code')).toEqual({ source: 'sdk' })
    expect(resolveAgentPromptSuggestionCapability('pi-durable')).toEqual({ source: 'sdk' })
    expect(resolveAgentPromptSuggestionCapability('local', 'claude')).toEqual({ source: 'sdk' })
    expect(resolveAgentPromptSuggestionCapability('local', 'grok-build')).toEqual({ source: 'acp' })
    expect(resolveAgentPromptSuggestionCapability('local', 'qwen')).toEqual({ source: 'acp' })

    expect(supportsPromptSuggestion(resolveAgentPromptSuggestionCapability('claude-code'))).toBe(true)
    expect(supportsPromptSuggestion(resolveAgentPromptSuggestionCapability('pi-durable'))).toBe(true)
    expect(supportsPromptSuggestion(resolveAgentPromptSuggestionCapability('local', 'claude'))).toBe(true)
    expect(supportsPromptSuggestion(resolveAgentPromptSuggestionCapability('local', 'grok-build'))).toBe(true)
    expect(supportsPromptSuggestion(resolveAgentPromptSuggestionCapability('local', 'qwen'))).toBe(true)

    for (const presetId of ['codex', 'cursor', 'opencode', 'pi-acp', 'codebuddy-code', undefined]) {
      const cap = resolveAgentPromptSuggestionCapability('local', presetId)
      expect(cap.source).toBe('unavailable')
      expect(supportsPromptSuggestion(cap)).toBe(false)
    }

    for (const retiredId of ['glm-acp-agent', 'poolside']) {
      const cap = resolveAgentPromptSuggestionCapability('local', retiredId)
      expect(cap.source).toBe('retired')
      expect(supportsPromptSuggestion(cap)).toBe(false)
    }
  })

  it('declares promptSuggestion on every local agent preset with valid reasons', () => {
    for (const preset of LOCAL_AGENT_PRESETS) {
      expect(preset.promptSuggestion).toBeDefined()
      if (preset.retired) {
        expect(preset.promptSuggestion.source).toBe('retired')
      }
      if (preset.promptSuggestion.source === 'unavailable' || preset.promptSuggestion.source === 'retired') {
        expect(preset.promptSuggestion.reason.trim().length).toBeGreaterThan(0)
      }
    }
  })
})
