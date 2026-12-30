import { describe, expect, it } from 'vitest'

import { DEFAULT_REDACTION_SETTINGS, type RedactionSettings } from '@shared/data/types/redaction'

import { detectRules, isValidChinaIdCard, passesLuhnCheck } from '../detectors/ruleDetector'

describe('ruleDetector (L2)', () => {
  it('validates China 18-digit ID card checksum and Luhn bank card check', () => {
    expect(isValidChinaIdCard('11010519491231002X')).toBe(true)
    expect(isValidChinaIdCard('110105194912310021')).toBe(false)
    expect(passesLuhnCheck('4532015112830366')).toBe(true)
    expect(passesLuhnCheck('4532015112830367')).toBe(false)
  })

  it('detects emails, phones, valid ID/card numbers, and non-loopback IPv4 while ignoring versions', () => {
    const text = [
      'email alice@example.com',
      'phone 13812345678',
      'id 11010519491231002X',
      'card 4532015112830366',
      'bad_id 110105194912310021',
      'server 10.20.30.40',
      'local 127.0.0.1',
      'ver v1.2.3.4'
    ].join('\n')

    const spans = detectRules(text, { settings: DEFAULT_REDACTION_SETTINGS })
    const values = spans.map((s) => s.value)

    expect(values).toContain('alice@example.com')
    expect(values).toContain('13812345678')
    expect(values).toContain('11010519491231002X')
    expect(values).toContain('4532015112830366')
    expect(values).toContain('10.20.30.40')
    expect(values).not.toContain('110105194912310021')
    expect(values).not.toContain('127.0.0.1')
    expect(values).not.toContain('1.2.3.4')
  })

  it('ends an IPv4 match before sentence punctuation without matching versions or dotted names', () => {
    const text =
      'version 1.2.3.4. v2.3.4.5. 10.20.30.40.example host.10.20.30.40 10.20.30.40.5 The server is at 10.20.30.40.'
    const spans = detectRules(text, { settings: DEFAULT_REDACTION_SETTINGS })
    expect(spans).toEqual([
      expect.objectContaining({ category: 'ip_address', start: text.lastIndexOf('10.20.30.40'), end: text.length - 1 })
    ])
  })

  it('applies custom literal and regex rules while skipping invalid or disabled rules safely', () => {
    const settings: RedactionSettings = {
      ...DEFAULT_REDACTION_SETTINGS,
      customRules: [
        { id: '1', name: 'Project', pattern: 'ProjectOrion', isRegex: false, category: 'custom', enabled: true },
        { id: '2', name: 'Ticket', pattern: 'SEC-\\d{4}', isRegex: true, category: 'custom', enabled: true },
        { id: '3', name: 'Broken', pattern: '[unclosed', isRegex: true, category: 'custom', enabled: true },
        { id: '4', name: 'Off', pattern: 'DisabledSecret', isRegex: false, category: 'custom', enabled: false }
      ]
    }

    const spans = detectRules('ProjectOrion ticket SEC-2048 DisabledSecret', { settings })
    expect(spans.map((s) => s.value)).toEqual(['ProjectOrion', 'SEC-2048'])
  })
})
