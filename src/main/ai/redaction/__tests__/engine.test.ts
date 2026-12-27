import { describe, expect, it } from 'vitest'

import { maskValuePreview } from '@main/utils/redactionPreview'
import { DEFAULT_REDACTION_SETTINGS, type RedactionSettings } from '@shared/data/types/redaction'

import { detectSensitiveSpans, hashRedactionValue } from '../engine'
import { RedactionBlockedError, RedactionService } from '../RedactionService'

describe('redaction engine and false-positive filter', () => {
  it('suppresses whitelisted values, existing placeholders, and code line-number ranges', () => {
    const settings: RedactionSettings = {
      ...DEFAULT_REDACTION_SETTINGS,
      whitelist: [{ id: 'w1', value: 'safe@example.com', createdAt: 1 }]
    }
    const text = 'safe@example.com real@example.com [CS_EMAIL_1] lines 20238-20345 13812345678-13812345699'

    const spans = detectSensitiveSpans(text, settings)
    expect(spans.map((s) => s.value)).toEqual(['real@example.com'])
  })

  it('protects the whole phone number and custom match even when the regex contains groups', () => {
    const text = '+86-13800138000 / +86 13800138000 / 13800138000 ACME-123456 BETA-654321'
    const spans = detectSensitiveSpans(text, {
      ...DEFAULT_REDACTION_SETTINGS,
      customRules: [
        { id: '1', name: 'Order', pattern: '(ACME|BETA)-(\\d{6})', isRegex: true, category: 'custom', enabled: true }
      ]
    })
    expect(spans.map((s) => text.slice(s.start, s.end))).toEqual([
      '+86-13800138000',
      '+86 13800138000',
      '13800138000',
      'ACME-123456',
      'BETA-654321'
    ])
  })

  it('shares a slow custom regex timeout across messages while preserving built-in and literal protection', async () => {
    const settings: RedactionSettings = {
      ...DEFAULT_REDACTION_SETTINGS,
      enabled: true,
      customRules: [
        { id: '1', name: 'Slow', pattern: '^(a+)+$|SEC-123', isRegex: true, category: 'custom', enabled: true },
        { id: '2', name: 'Ticket', pattern: 'SEC-\\d+', isRegex: true, category: 'custom', enabled: true },
        { id: '3', name: 'Project', pattern: 'ProjectOrion', isRegex: false, category: 'custom', enabled: true }
      ]
    }
    // A check after matchAll yields would still accept SEC-123. Keep the slow prefix bounded.
    const texts = [`${'a'.repeat(23)}! alice@example.com SEC-123`, 'bob@example.com ProjectOrion SEC-456']
    const service = new RedactionService()
    const batch = await service.redactTextsSafe(texts, 'open', settings, { timeoutMs: 10 })

    expect(batch.degraded).toBe(true)
    expect(batch.results.map((result) => result.degraded)).toEqual([true, true])
    expect(batch.results[0].redactedText).toContain('[CS_EMAIL_1] SEC-123')
    expect(batch.results[1].redactedText).toBe('[CS_EMAIL_2] [CS_CUSTOM_1] SEC-456')
    await expect(
      service.redactTextsSafe(texts, 'closed', { ...settings, failureMode: 'fail-closed' }, { timeoutMs: 10 })
    ).rejects.toThrow(RedactionBlockedError)
  })

  it('selects assignment values by offset, including quoted JSON with escapes', () => {
    const text = 'PASSWORD=PASSWORD\nDB_PASS=\'alpha beta gamma\'\n{"password":"one \\"two\\" three"}'
    const spans = detectSensitiveSpans(text, DEFAULT_REDACTION_SETTINGS)
    expect(spans.map((s) => [s.start, text.slice(s.start, s.end)])).toEqual([
      [9, 'PASSWORD'],
      [text.indexOf('alpha'), 'alpha beta gamma'],
      [text.indexOf('one'), 'one \\"two\\" three']
    ])
  })

  it('resolves overlaps deterministically preferring secret > rule > local_model', () => {
    const apiKey = 'sk-proj-1234567890abcdefghijklmnop'
    const settings: RedactionSettings = {
      ...DEFAULT_REDACTION_SETTINGS,
      customRules: [
        { id: 'c1', name: 'Prefix', pattern: 'sk-proj-1234', isRegex: false, category: 'custom', enabled: true }
      ]
    }
    const spans = detectSensitiveSpans(apiKey, settings, [
      () => [
        { start: 0, end: apiKey.length, value: apiKey, layer: 'local_model', category: 'account', confidence: 0.8 }
      ]
    ])

    expect(spans).toHaveLength(1)
    expect(spans[0].layer).toBe('secret')
    expect(spans[0].value).toBe(apiKey)
  })

  it('masks complete passwords and custom values containing literal placeholders', () => {
    const password = 'demo-[CS_EMAIL_1]-private'
    const custom = '[CS_EMAIL_2]-private'
    const text = `PASSWORD="${password}"\n${custom}`
    const spans = detectSensitiveSpans(text, {
      ...DEFAULT_REDACTION_SETTINGS,
      customRules: [{ id: 'c1', name: 'Private', pattern: custom, isRegex: false, category: 'custom', enabled: true }]
    })

    expect(spans.map((span) => text.slice(span.start, span.end))).toEqual([password, custom])
  })

  it('leaves placeholder-only values intact and rejects matches cutting through either edge of a token', () => {
    const text = 'PASSWORD="[CS_PASSWORD_1]"\nPASSWORD="[CS_EMAIL_1][CS_PHONE_1]"\nleft[CS_EMAIL_2]right'
    const spans = detectSensitiveSpans(text, {
      ...DEFAULT_REDACTION_SETTINGS,
      customRules: [
        { id: 'c1', name: 'Left', pattern: 'left[CS_', isRegex: false, category: 'custom', enabled: true },
        { id: 'c2', name: 'Right', pattern: 'EMAIL_2]right', isRegex: false, category: 'custom', enabled: true }
      ]
    })

    expect(spans).toEqual([])
  })

  it('hides at least one character even for short identifiers and literal masks', () => {
    expect(maskValuePreview('a@example.com', 'email')).toBe('***@example.com')
    expect(maskValuePreview('1234567', 'phone').replaceAll('*', '')).not.toBe('1234567')
    for (const original of ['x', '*', '**', '***', '****', 'ab****', 'abcd****xyz']) {
      expect(maskValuePreview(original, 'password')).not.toContain(original)
    }
  })

  it('respects layer toggles and generates masked previews and deterministic hashes', () => {
    const offSettings: RedactionSettings = {
      ...DEFAULT_REDACTION_SETTINGS,
      layers: { secrets: false, rules: false, localModel: false }
    }
    expect(detectSensitiveSpans('alice@example.com sk-proj-1234567890abcdefghijklmnop', offSettings)).toEqual([])

    expect(maskValuePreview('sk-proj-1234567890', 'api_key')).toBe('sk-p****890')
    expect(maskValuePreview('13812345678', 'phone')).toBe('138****5678')
    expect(maskValuePreview('alice@example.com', 'email')).toBe('a***@example.com')
    expect(maskValuePreview('abc', 'custom')).toBe('***')
    expect(maskValuePreview('postgres://admin:secret123@db:5432/app', 'connection_string')).toBe('postgres://****')
    expect(hashRedactionValue('alice@example.com')).toBe(hashRedactionValue('alice@example.com'))
    expect(hashRedactionValue('alice@example.com')).not.toBe(hashRedactionValue('bob@example.com'))
  })
})
