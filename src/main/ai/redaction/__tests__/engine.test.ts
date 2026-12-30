import { describe, expect, it } from 'vitest'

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

  it('masks the captured text at its real offset for saved zero-width rules', () => {
    const text = 'ref: customer-blue and ref: customer-green'
    const pattern = '(?=ref: (customer-[a-z]+))'
    const spans = detectSensitiveSpans(text, {
      ...DEFAULT_REDACTION_SETTINGS,
      customRules: [{ id: '1', name: 'Customer', pattern, isRegex: true, category: 'custom', enabled: true }]
    })
    expect(spans.map((span) => text.slice(span.start, span.end))).toEqual(['customer-blue', 'customer-green'])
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

  it('respects layer toggles and generates deterministic hashes', () => {
    const offSettings: RedactionSettings = {
      ...DEFAULT_REDACTION_SETTINGS,
      layers: { secrets: false, rules: false, localModel: false }
    }
    expect(detectSensitiveSpans('alice@example.com sk-proj-1234567890abcdefghijklmnop', offSettings)).toEqual([])

    expect(hashRedactionValue('alice@example.com')).toBe(hashRedactionValue('alice@example.com'))
    expect(hashRedactionValue('alice@example.com')).not.toBe(hashRedactionValue('bob@example.com'))
  })

  it.each([
    ['phone', '138 1234 5678'],
    ['phone', '138-1234-5678'],
    ['phone', '+86 138 1234 5678'],
    ['phone', '+14155552671'],
    ['phone', '+1 (415) 555-2671'],
    ['phone', '010-87654321'],
    ['phone', '(021) 61234567'],
    ['phone', '0755-12345678'],
    ['bank_card', '4532 0151 1283 0366'],
    ['bank_card', '4532-0151-1283-0366'],
    ['bank_card', '3782 822463 10005'],
    ['bank_card', 'GB82 WEST 1234 5698 7654 32'],
    ['bank_card', 'DE89370400440532013000'],
    ['ip_address', '2001:db8:85a3::8a2e:370:7334'],
    ['ip_address', '::ffff:192.0.2.128'],
    ['ip_address', '02:42:ac:11:00:02'],
    ['ip_address', '02-42-AC-11-00-02'],
    ['id_card', '91350211M000100Y46']
  ])('protects the complete %s span in %s', (category, value) => {
    const text = '📌 [' + value + ']'
    const spans = detectSensitiveSpans(text, DEFAULT_REDACTION_SETTINGS)
    expect(spans.map((s) => [s.category, text.slice(s.start, s.end)])).toEqual([[category, value]])
  })

  it.each([
    ['微信号', 'alice_927'],
    ['微信', 'alice_927'],
    ['座机', '01087654321'],
    ['Telegram username', 'alice_demo'],
    ['SSN', '123456789'],
    ['QQ', '12345678'],
    ['Telegram', '@alice_demo'],
    ['WeChat ID', 'wxid_demo998'],
    ['护照号', 'E12345678'],
    ['Passport No.', 'P1234567'],
    ['港澳通行证', 'C12345678'],
    ['驾驶证号', 'DL12345678'],
    ['SSN', '123-45-6789'],
    ['National ID', 'AB1234567'],
    ['SWIFT', 'DEUTDEFF500'],
    ['BIC', 'NWBKGB2L'],
    ['IMEI', '490154203237518'],
    ['设备序列号', 'ABCD-998877'],
    ['Serial Number', 'SN123456789'],
    ['纳税人识别号', '123456789012345'],
    ['Tax ID', '12-3456789']
  ])('requires a label for ambiguous %s values', (label, value) => {
    const text = '📌 ' + label + '：' + value + '，done'
    const spans = detectSensitiveSpans(text, DEFAULT_REDACTION_SETTINGS)
    expect(spans.map((s) => text.slice(s.start, s.end))).toEqual([value])
    if (label !== 'IMEI') expect(detectSensitiveSpans('example ' + value, DEFAULT_REDACTION_SETTINGS)).toEqual([])
  })

  it.each([
    '4532-0151-1283-0367',
    '0000 0000 0000 0000',
    'GB81 WEST 1234 5698 7654 32',
    'DE89370400440532013001',
    '91350211M000100Y47',
    'IMEI: 490154203237519',
    'SSN: 000-00-0000',
    'QQ: 0123456',
    'Serial Number: undefined',
    'SWIFT: compiler',
    'Swift: Codable',
    'Telegram: message',
    '微信号：请输入微信号',
    '微信号：username',
    'WeChat: example',
    '::1 :: localhost 00:00:00:00:00:00 ff:ff:ff:ff:ff:ff 12:34:56',
    'a::b::c',
    '2026-12-27 12:30:45',
    'version 1.2.3.4',
    'ver. 1.2.3.4',
    '0:0:0:0:0:0:0:1',
    'abc::def',
    'dead::beef()',
    'QQ: [CS_ACCOUNT_3]',
    '1234-5678-9012-3456',
    'build_138-1234-5678',
    'lines 20238-20345',
    'v1.2.3.4',
    'order: 12345678901',
    '+1234567890123456',
    '1+14155552671',
    'serial: abcdef1234567890abcdef1234567890'
  ])('leaves invalid checksums and ordinary developer text intact (%s)', (text) => {
    expect(detectSensitiveSpans(text, DEFAULT_REDACTION_SETTINGS)).toEqual([])
  })

  it('rejects a checksum-correct ID with an impossible date', () => {
    expect(detectSensitiveSpans('110105200102290029', DEFAULT_REDACTION_SETTINGS)).toEqual([])
  })

  it('uses the explicit field over an incidental card match and still honors the whitelist and toggles', () => {
    const text = 'IMEI: 490154203237518\nTax ID: 12-3456789\n密码：102938'
    const settings = { ...DEFAULT_REDACTION_SETTINGS, whitelist: [{ id: 'tax', value: '12-3456789', createdAt: 1 }] }
    const spans = detectSensitiveSpans(text, settings)
    expect(spans.map((s) => [s.category, s.value])).toEqual([
      ['custom', '490154203237518'],
      ['password', '102938']
    ])
    expect(
      detectSensitiveSpans(text, { ...settings, layers: { rules: false, secrets: false, localModel: false } })
    ).toEqual([])
  })
})
