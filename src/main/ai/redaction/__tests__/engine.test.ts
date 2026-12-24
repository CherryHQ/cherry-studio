import { describe, expect, it } from 'vitest'

import { DEFAULT_REDACTION_SETTINGS, type RedactionSettings } from '@shared/data/types/redaction'

import { detectSensitiveSpans, hashRedactionValue, maskValuePreview } from '../engine'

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
    expect(maskValuePreview('postgres://admin:secret123@db:5432/app', 'connection_string')).toBe(
      'postgres://admin:****@db:5432/app'
    )
    expect(hashRedactionValue('alice@example.com')).toBe(hashRedactionValue('alice@example.com'))
    expect(hashRedactionValue('alice@example.com')).not.toBe(hashRedactionValue('bob@example.com'))
  })
})
