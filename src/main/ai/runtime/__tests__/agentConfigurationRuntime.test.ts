import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { beforeEach, describe, expect, it } from 'vitest'

import { resolveGlobalContextSettings } from '@main/ai/contextBuild/resolveRequestContextSettings'
import {
  resolveAgentCompactionPolicy,
  resolveAgentInferenceOverrides,
  resolveAgentMaxTurns
} from '@main/ai/runtime/agentConfigurationRuntime'
import { taskCompactionPercent } from '@main/ai/runtime/taskCompaction'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import { DEFAULT_CONTEXT_SETTINGS } from '@shared/data/types/contextSettings'

describe('agentConfigurationRuntime', () => {
  beforeEach(() => {
    MockMainPreferenceServiceUtils.resetMocks()
  })

  describe('resolveAgentInferenceOverrides', () => {
    it('gates temperature, top_p, and max_tokens on their enable flags while keeping reasoning_summary', () => {
      expect(
        resolveAgentInferenceOverrides({
          temperature: 0.7,
          enable_temperature: false,
          top_p: 0.9,
          enable_top_p: false,
          max_tokens: 4096,
          enable_max_tokens: false,
          reasoning_summary: 'concise'
        })
      ).toEqual({
        reasoningSummary: 'concise'
      })

      expect(
        resolveAgentInferenceOverrides({
          temperature: 0.35,
          enable_temperature: true,
          top_p: 0.85,
          enable_top_p: true,
          max_tokens: 2048,
          enable_max_tokens: true,
          reasoning_summary: 'detailed'
        })
      ).toEqual({
        temperature: 0.35,
        topP: 0.85,
        maxOutputTokens: 2048,
        reasoningSummary: 'detailed'
      })
    })

    it('rejects non-finite or invalid numbers even when enable flags are true', () => {
      expect(
        resolveAgentInferenceOverrides({
          temperature: Number.NaN,
          enable_temperature: true,
          top_p: Number.POSITIVE_INFINITY,
          enable_top_p: true,
          max_tokens: 0,
          enable_max_tokens: true
        })
      ).toEqual({})
    })
  })

  describe('resolveAgentMaxTurns', () => {
    it('returns null when disabled or unset so Pi-Durable clears prior limits', () => {
      expect(resolveAgentMaxTurns(undefined)).toBeNull()
      expect(resolveAgentMaxTurns({ max_tool_calls: 12 })).toBeNull()
      expect(resolveAgentMaxTurns({ enable_max_tool_calls: false, max_tool_calls: 12 })).toBeNull()
      expect(resolveAgentMaxTurns({ enable_max_tool_calls: true, max_tool_calls: 0 })).toBeNull()
    })

    it('returns integer maxTurns when enable_max_tool_calls is true', () => {
      expect(resolveAgentMaxTurns({ enable_max_tool_calls: true, max_tool_calls: 15 })).toBe(15)
    })
  })

  describe('resolveAgentCompactionPolicy', () => {
    it('returns null when agent has no context_settings override', () => {
      expect(resolveAgentCompactionPolicy(undefined, DEFAULT_CONTEXT_SETTINGS, 200_000)).toBeNull()
      expect(resolveAgentCompactionPolicy({ context_settings: null }, DEFAULT_CONTEXT_SETTINGS, 200_000)).toBeNull()
    })

    it('returns { enabled: false } when context settings or compression is disabled', () => {
      expect(
        resolveAgentCompactionPolicy({ context_settings: { enabled: false } }, DEFAULT_CONTEXT_SETTINGS, 200_000)
      ).toEqual({ enabled: false })
      expect(
        resolveAgentCompactionPolicy(
          { context_settings: { compress: { enabled: false } } },
          DEFAULT_CONTEXT_SETTINGS,
          200_000
        )
      ).toEqual({ enabled: false })
    })

    it('computes reserveTokens from effective thresholdPercent and contextWindow', () => {
      expect(
        resolveAgentCompactionPolicy(
          { context_settings: { compress: { thresholdPercent: 75 } } },
          DEFAULT_CONTEXT_SETTINGS,
          200_000
        )
      ).toEqual({
        enabled: true,
        reserveTokens: 50_000
      })

      expect(resolveAgentCompactionPolicy({ context_settings: {} }, DEFAULT_CONTEXT_SETTINGS, undefined)).toEqual({
        enabled: true
      })
    })
  })

  describe('resolveGlobalContextSettings and taskCompactionPercent', () => {
    const reuseSession = { isTaskReuseTarget: true } as AgentSessionEntity & { isTaskReuseTarget?: boolean }

    it('inherits safe defaults even if PreferenceService only defines threshold_percent', () => {
      MockMainPreferenceServiceUtils.setPreferenceValue('chat.context_settings.compress.threshold_percent', 65)
      const globals = resolveGlobalContextSettings()
      expect(globals.enabled).toBe(true)
      expect(globals.compress.enabled).toBe(true)
      expect(globals.compress.thresholdPercent).toBe(65)
      expect(taskCompactionPercent(reuseSession)).toBe(65)
    })

    it('respects per-agent context_settings overrides and disabled compression', () => {
      MockMainPreferenceServiceUtils.setPreferenceValue('chat.context_settings.enabled', true)
      MockMainPreferenceServiceUtils.setPreferenceValue('chat.context_settings.compress.enabled', true)
      MockMainPreferenceServiceUtils.setPreferenceValue('chat.context_settings.compress.threshold_percent', 80)

      expect(
        taskCompactionPercent(reuseSession, {
          configuration: { context_settings: { compress: { thresholdPercent: 60 } } }
        })
      ).toBe(60)
      expect(
        taskCompactionPercent(reuseSession, {
          configuration: { context_settings: { compress: { enabled: false } } }
        })
      ).toBeUndefined()
      expect(
        taskCompactionPercent({ isTaskReuseTarget: false } as AgentSessionEntity & { isTaskReuseTarget?: boolean }, {
          configuration: { context_settings: { compress: { thresholdPercent: 60 } } }
        })
      ).toBeUndefined()
    })
  })
})
