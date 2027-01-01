import type { RedactionCategory } from '@shared/data/types/redaction'

import type { DetectedSpan, RedactionDetector } from '../types'
import { passesLuhnCheck } from './checksums'

interface IdentifierRule {
  label: RegExp
  value: RegExp
  category: RedactionCategory
  validate?: (value: string) => boolean
}

// Ambiguous identifiers need the same explicit field in plain text and decoded tool arguments.
const identifiers: IdentifierRule[] = [
  {
    label: /微信(?:号|號|ID)?|wechat(?:[ _-]?id)?|weixin/i,
    value: /[A-Za-z][A-Za-z0-9_-]{5,19}/,
    category: 'account'
  },
  { label: /QQ(?:号码?|[ _-]?id)?/i, value: /[1-9]\d{4,11}/, category: 'account' },
  { label: /Telegram(?:[ _-]?id)?|电报账号/i, value: /@[A-Za-z][A-Za-z0-9_]{4,31}|[1-9]\d{5,11}/, category: 'account' },
  { label: /Telegram[ _-]?username|电报用户名/i, value: /@?[A-Za-z][A-Za-z0-9_]{4,31}/, category: 'account' },
  {
    label: /护照(?:号(?:码)?)?|passport(?:[ _-]?(?:no\.?|number))?/i,
    value: /(?=[A-Za-z0-9]{0,8}\d)[A-Za-z0-9]{6,10}/,
    category: 'id_card'
  },
  { label: /港澳通行证(?:号(?:码)?)?|往来港澳通行证(?:号码)?/, value: /[CW]\d{8}/i, category: 'id_card' },
  {
    label:
      /驾驶证(?:号(?:码)?)?|驾照(?:号)?|driver'?s?[ _-]?licen[cs]e(?:[ _-]?(?:no\.?|number))?|national[ _-]?id|身份证件号|境外身份证(?:号)?/i,
    value: /(?=[A-Za-z0-9-]{0,17}\d)[A-Za-z0-9][A-Za-z0-9-]{4,16}[A-Za-z0-9]/,
    category: 'id_card'
  },
  {
    label: /SSN|social security number/i,
    value: /(?!000|666|9)\d{3}(-?)(?!00)\d{2}\1(?!0000)\d{4}/,
    category: 'id_card'
  },
  { label: /SWIFT(?:[ /_-]?(?:code|BIC))?|BIC/i, value: /[A-Z]{6}[A-Z0-9]{2}(?:[A-Z0-9]{3})?/, category: 'account' },
  { label: /座机(?:号)?|固定电话|landline/i, value: /0(?:10|2\d|[3-9]\d{2})\d{7,8}/, category: 'phone' },
  { label: /IMEI/i, value: /\d{15}/, category: 'custom', validate: passesLuhnCheck },
  {
    label: /设备序列号|序列号|(?:device[ _-]?)?serial[ _-]?(?:number|no\.?)|S\/N/i,
    value: /(?=[A-Za-z0-9-]{0,23}\d)[A-Za-z0-9][A-Za-z0-9-]{4,22}[A-Za-z0-9]/,
    category: 'custom'
  },
  { label: /纳税人识别号|税号|tax[ _-]?id|EIN/i, value: /\d{2}-\d{7}|\d{15}|\d{20}/, category: 'id_card' }
]

const fields = identifiers.map((rule) => ({
  category: rule.category,
  validate: rule.validate,
  key: new RegExp('^(?:' + rule.label.source + ')$', rule.label.flags),
  exact: new RegExp('^(?:' + rule.value.source + ')$', rule.value.flags)
}))

function matchIdentifier(rule: (typeof fields)[number], value: string, start: number): DetectedSpan | undefined {
  if (/^(?:example|placeholder|undefined|anonymous|unknown|redacted|username)$/i.test(value)) return
  if (!rule.exact.test(value) || (rule.validate && !rule.validate(value))) return
  return {
    start,
    end: start + value.length,
    value,
    category: rule.category,
    layer: 'rule',
    confidence: 0.9,
    formatVerified: true
  }
}

export function identifierFieldDetector(field: string): RedactionDetector | undefined {
  const rule = fields.find((item) => item.key.test(field))
  if (!rule) return undefined
  return (value, { settings }) => {
    const hit = settings.layers.rules && matchIdentifier(rule, value, 0)
    return hit ? [hit] : []
  }
}

const labelPattern = identifiers.map((rule) => rule.label.source).join('|')
const labeledValue = /["']?[ \t]*[:：=是][ \t]*["']?(@?[a-z0-9_-]{2,32})(?![\w-])/
export const LABELED_IDENTIFIER_RE = new RegExp(String.raw`(?<![\w-])(${labelPattern})${labeledValue.source}`, 'dgi')

export function identifierFromMatch(match: RegExpMatchArray): DetectedSpan | undefined {
  const rule = fields.find((item) => item.key.test(match[1]))
  const start = match.indices?.[2]?.[0]
  if (!rule || start === undefined) return
  return matchIdentifier(rule, match[2], start)
}
