import { validateCustomRulePattern } from '@shared/data/types/redaction'

import type { DetectedSpan, DetectionContext } from '../types'

const EMAIL_RE = /\b[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,24}\b/g
const CN_PHONE_RE = /(?<![A-Za-z0-9_])(?:\+?86[-\s]?)?(1[3-9]\d{9})(?![A-Za-z0-9_])/g
const INTL_PHONE_RE = /(?<![A-Za-z0-9_])(\+[1-9]\d{0,2}[-\s]\d{2,4}[-\s]\d{3,4}[-\s]?\d{3,4})(?![A-Za-z0-9_])/g
const CN_ID_CARD_RE =
  /(?<![A-Za-z0-9_])([1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx])(?![A-Za-z0-9_])/g
const BANK_CARD_RE = /(?<![A-Za-z0-9_])(\d{13,19})(?![A-Za-z0-9_])/g
const IPV4_RE = /(?<![A-Za-z0-9_.])((?:\d{1,3}\.){3}\d{1,3})(?![A-Za-z0-9_.])/g

const CN_ID_WEIGHTS = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2] as const
const CN_ID_CHECK_CHARS = ['1', '0', 'X', '9', '8', '7', '6', '5', '4', '3', '2'] as const

export function isValidChinaIdCard(value: string): boolean {
  if (value.length !== 18) return false
  let sum = 0
  for (let i = 0; i < 17; i++) {
    const digit = value.charCodeAt(i) - 48
    if (digit < 0 || digit > 9) return false
    sum += digit * CN_ID_WEIGHTS[i]
  }
  const expected = CN_ID_CHECK_CHARS[sum % 11]
  return value[17].toUpperCase() === expected
}

export function passesLuhnCheck(digits: string): boolean {
  if (digits.length < 13 || digits.length > 19) return false
  let sum = 0
  let shouldDouble = false
  for (let i = digits.length - 1; i >= 0; i--) {
    let digit = digits.charCodeAt(i) - 48
    if (digit < 0 || digit > 9) return false
    if (shouldDouble) {
      digit *= 2
      if (digit > 9) digit -= 9
    }
    sum += digit
    shouldDouble = !shouldDouble
  }
  return sum % 10 === 0
}

function isValidIpv4(value: string, fullText: string, start: number): boolean {
  // Exclude version-prefixed strings such as v1.2.3.4 or "version 1.2.3.4".
  if (start > 0 && /[vV]/.test(fullText[start - 1])) {
    const beforePrefix = start >= 2 ? fullText[start - 2] : ''
    if (!beforePrefix || /[^A-Za-z0-9_]/.test(beforePrefix)) return false
  }
  const parts = value.split('.')
  if (parts.length !== 4) return false
  for (const part of parts) {
    if (part.length > 1 && part.startsWith('0')) return false
    const num = Number(part)
    if (!Number.isInteger(num) || num < 0 || num > 255) return false
  }
  // Skip loopback and unspecified addresses so local dev docs stay readable.
  if (value === '127.0.0.1' || value === '0.0.0.0') return false
  return true
}

function scanRegex(
  text: string,
  regex: RegExp,
  onMatch: (value: string, start: number, fullMatch: RegExpExecArray) => void
): void {
  regex.lastIndex = 0
  let match: RegExpExecArray | null
  let safetyCounter = 0
  while ((match = regex.exec(text)) !== null) {
    if (++safetyCounter > 5000) break
    const value = match[1] ?? match[0]
    if (!value) {
      if (match[0].length === 0) regex.lastIndex++
      continue
    }
    const offset = match[1] ? match[0].indexOf(match[1]) : 0
    onMatch(value, match.index + Math.max(0, offset), match)
    if (match[0].length === 0) regex.lastIndex++
  }
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function detectRules(text: string, context: DetectionContext): DetectedSpan[] {
  if (!text) return []
  const spans: DetectedSpan[] = []

  scanRegex(text, EMAIL_RE, (value, start) => {
    spans.push({ start, end: start + value.length, value, layer: 'rule', category: 'email', confidence: 0.96 })
  })

  scanRegex(text, CN_PHONE_RE, (value, start) => {
    spans.push({ start, end: start + value.length, value, layer: 'rule', category: 'phone', confidence: 0.92 })
  })

  scanRegex(text, INTL_PHONE_RE, (value, start) => {
    spans.push({ start, end: start + value.length, value, layer: 'rule', category: 'phone', confidence: 0.9 })
  })

  scanRegex(text, CN_ID_CARD_RE, (value, start) => {
    if (!isValidChinaIdCard(value)) return
    spans.push({ start, end: start + value.length, value, layer: 'rule', category: 'id_card', confidence: 0.97 })
  })

  scanRegex(text, BANK_CARD_RE, (value, start) => {
    if (!passesLuhnCheck(value)) return
    spans.push({ start, end: start + value.length, value, layer: 'rule', category: 'bank_card', confidence: 0.9 })
  })

  scanRegex(text, IPV4_RE, (value, start) => {
    if (!isValidIpv4(value, text, start)) return
    spans.push({ start, end: start + value.length, value, layer: 'rule', category: 'ip_address', confidence: 0.85 })
  })

  // Apply user-defined literal terms and guarded custom regexes.
  for (const rule of context.settings.customRules) {
    if (!rule.enabled) continue
    if (validateCustomRulePattern(rule.pattern, rule.isRegex) !== null) continue
    try {
      const source = rule.isRegex ? rule.pattern : escapeRegExp(rule.pattern)
      const regex = new RegExp(source, rule.isRegex ? 'gu' : 'giu')
      scanRegex(text, regex, (value, start) => {
        spans.push({
          start,
          end: start + value.length,
          value,
          layer: 'rule',
          category: rule.category,
          confidence: 0.95
        })
      })
    } catch {
      // Invalid or failing custom rule must never disrupt redaction or the chat path.
      continue
    }
  }

  return spans
}
