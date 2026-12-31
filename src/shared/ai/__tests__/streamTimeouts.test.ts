import { describe, expect, it } from 'vitest'

import {
  APPROVAL_IDLE_TIMEOUT_PRESET_MINUTES,
  DEFAULT_APPROVAL_IDLE_TIMEOUT_MINUTES,
  DEFAULT_STREAM_IDLE_TIMEOUT_MINUTES,
  MAX_SAFE_TIMEOUT_MINUTES,
  MAX_SAFE_TIMEOUT_MS,
  normalizeApprovalIdleTimeoutMinutes,
  normalizeStreamIdleTimeoutMinutes,
  resolveApprovalIdleTimeoutMs,
  resolveStreamIdleTimeoutMs,
  STREAM_IDLE_TIMEOUT_PRESET_MINUTES
} from '../streamTimeouts'

describe('streamTimeouts', () => {
  it('keeps 120 minutes as the default and prevents 32-bit timer overflow', () => {
    expect(DEFAULT_STREAM_IDLE_TIMEOUT_MINUTES).toBe(120)
    expect(DEFAULT_APPROVAL_IDLE_TIMEOUT_MINUTES).toBe(120)
    expect(MAX_SAFE_TIMEOUT_MS).toBe(2_147_483_647)
    expect(MAX_SAFE_TIMEOUT_MINUTES).toBe(35_791)
    expect(STREAM_IDLE_TIMEOUT_PRESET_MINUTES).not.toContain(0)
    expect(APPROVAL_IDLE_TIMEOUT_PRESET_MINUTES).toContain(0)
  })

  it('normalizes valid finite stream idle timeout minutes and rejects 0 or invalid values', () => {
    for (const preset of STREAM_IDLE_TIMEOUT_PRESET_MINUTES) {
      expect(normalizeStreamIdleTimeoutMinutes(preset)).toBe(preset)
      expect(resolveStreamIdleTimeoutMs(preset)).toBe(preset * 60_000)
    }
    expect(normalizeStreamIdleTimeoutMinutes(1)).toBe(1)
    expect(normalizeStreamIdleTimeoutMinutes(MAX_SAFE_TIMEOUT_MINUTES)).toBe(MAX_SAFE_TIMEOUT_MINUTES)

    for (const invalid of [
      0,
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      MAX_SAFE_TIMEOUT_MINUTES + 1,
      '120',
      null,
      undefined,
      {}
    ]) {
      expect(normalizeStreamIdleTimeoutMinutes(invalid)).toBe(DEFAULT_STREAM_IDLE_TIMEOUT_MINUTES)
      expect(resolveStreamIdleTimeoutMs(invalid)).toBe(DEFAULT_STREAM_IDLE_TIMEOUT_MINUTES * 60_000)
    }
  })

  it('allows 0 as disabled for approval wait timeout and falls back on invalid values', () => {
    expect(normalizeApprovalIdleTimeoutMinutes(0)).toBe(0)
    expect(resolveApprovalIdleTimeoutMs(0)).toBeNull()

    for (const preset of APPROVAL_IDLE_TIMEOUT_PRESET_MINUTES) {
      expect(normalizeApprovalIdleTimeoutMinutes(preset)).toBe(preset)
      expect(resolveApprovalIdleTimeoutMs(preset)).toBe(preset === 0 ? null : preset * 60_000)
    }
    expect(normalizeApprovalIdleTimeoutMinutes(1)).toBe(1)
    expect(normalizeApprovalIdleTimeoutMinutes(MAX_SAFE_TIMEOUT_MINUTES)).toBe(MAX_SAFE_TIMEOUT_MINUTES)

    for (const invalid of [
      -1,
      -0.5,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      MAX_SAFE_TIMEOUT_MINUTES + 1,
      '0',
      null,
      undefined,
      false
    ]) {
      expect(normalizeApprovalIdleTimeoutMinutes(invalid)).toBe(DEFAULT_APPROVAL_IDLE_TIMEOUT_MINUTES)
      expect(resolveApprovalIdleTimeoutMs(invalid)).toBe(DEFAULT_APPROVAL_IDLE_TIMEOUT_MINUTES * 60_000)
    }
  })
})
