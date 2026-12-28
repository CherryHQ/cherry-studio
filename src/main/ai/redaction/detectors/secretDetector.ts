import type { RedactionCategory } from '@shared/data/types/redaction'

import type { DetectedSpan, DetectionContext, RedactionDetector } from '../types'

interface PatternSpec {
  category: RedactionCategory
  regex: RegExp
  confidence?: number
  validate?: (value: string) => boolean
}

const ASSIGNMENT_KEY =
  /(?:API_?KEY|(?:ALIBABA_CLOUD_|ALICLOUD_)?ACCESS_?KEY(?:_?(?:ID|SECRET))?|(?:TENCENTCLOUD_)?SECRET_?(?:KEY|ID)|SECRET|HUAWEICLOUD_(?:SDK_)?(?:AK|SK)|(?:AWS_)?SECRET_ACCESS_KEY|AWS_ACCESS_KEY_ID|CLIENT_?SECRET|PRIVATE_?SECRET|AUTH_?TOKEN|ACCESS_?TOKEN|REFRESH_?TOKEN|PASSWORD|PASSWD|DB_?PASS(?:WORD)?|SESSION[_-]?ID|JSESSIONID|PHPSESSID|密码|口令|(?:华为云|访问|API)?密钥|访问令牌|刷新令牌|会话ID)/
const ASSIGNMENT_VALUE =
  /(?!\w)["']?\s*[:：=]\s*(?:"((?:\\[^\r\n]?|[^"\\\r\n])+)|'((?:\\[^\r\n]?|[^'\\\r\n])+)|([^\s"',;}{，；。]{8,}))/
const SECRET_FIELD_RE = new RegExp(`^${ASSIGNMENT_KEY.source}$`, 'i')

const SECRET_PATTERNS: readonly PatternSpec[] = [
  // PEM private key blocks (RSA, EC, OPENSSH, PKCS8, etc.)
  {
    category: 'private_key',
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]{16,8192}?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    confidence: 1
  },
  // Vendor API keys with unambiguous prefixes
  {
    category: 'api_key',
    regex:
      /\b(?:sk-(?:proj-|ant-|or-v1-|live-|test-)?[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{35}|AKIA[0-9A-Z]{16}|(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|glpat-[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{20,}|(?:sk|rk)_live_[A-Za-z0-9]{20,})\b/g,
    confidence: 0.99
  },
  // Distinct prefixes keep ordinary hashes and opaque build IDs out of the match.
  {
    category: 'api_key',
    regex:
      /\b(?:gsk_[A-Za-z0-9]{40,}|hf_[A-Za-z0-9]{30,}|(?:xai-|pplx-|nvapi-|r8_|tvly-(?:dev-|prod-)?)[A-Za-z0-9_-]{30,}|LTAI[A-Za-z0-9]{12,20}|AKID[A-Za-z0-9]{32}|npm_[A-Za-z0-9]{36}|pypi-AgEIcHlwaS5vcmc[A-Za-z0-9_-]{20,}|dckr_pat_[A-Za-z0-9_-]{20,})(?![A-Za-z0-9_-])/g,
    confidence: 0.99
  },
  {
    category: 'token',
    regex: /\bBasic[ \t]+([A-Za-z0-9+/]{4,4096}={0,2})(?![A-Za-z0-9+/=])/dgi,
    validate: (value) => Buffer.from(value, 'base64').includes(0x3a)
  },
  // JWT tokens (3 base64url segments)
  {
    category: 'token',
    regex: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    confidence: 0.98
  },
  // Authorization Bearer tokens (capture token only so header prefix stays readable)
  {
    category: 'token',
    regex: /\bBearer\s+([A-Za-z0-9._~+/=-]{20,})/dgi,
    confidence: 0.95
  },
  // Database / broker connection strings with embedded credentials
  {
    category: 'connection_string',
    regex: /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?):\/\/[^\s:@/]+:[^\s@/]+@[^\s"'<>]+/gi,
    confidence: 0.98
  },
  // Explicit PIN and session labels also occur with short, unquoted values.
  {
    category: 'password',
    regex:
      /(?:密码|口令|密钥|访问令牌|刷新令牌|会话ID|\bSESSION[_-]?ID)["']?[ \t]*[:：=][ \t]*([a-z0-9_!@#$%^&*.+/-]{4,7})(?=$|[\s,;，；。}])/dgi,
    confidence: 0.9
  },
  // Env / config key-value secret assignments (capture value only so key names stay intact)
  {
    category: 'password',
    regex: new RegExp(String.raw`(?<!\w)${ASSIGNMENT_KEY.source}${ASSIGNMENT_VALUE.source}`, 'dgi'),
    confidence: 0.9
  }
]

const PLACEHOLDER_VALUE_RE =
  /^(?:true|false|null|undefined|none|example|changeme|placeholder|your[_-]?key|你的密钥|请输入密码|\*{3,}|\$\{[^}]+\}|<[^>]+>)$/i

function cookieValues(header: string, text: string, offset: number): DetectedSpan[] {
  const spans: DetectedSpan[] = []
  // Set-Cookie attributes such as Path and SameSite describe the first pair.
  for (const pair of text.matchAll(/(?:^|;)[ \t]*[!#$%&'*+.^_\x60|~\w-]+=[ \t]*"?([^";\s,]+)/g)) {
    const value = pair[1]
    if (!PLACEHOLDER_VALUE_RE.test(value)) {
      const start = offset + pair.index + pair[0].length - value.length
      spans.push({ start, end: start + value.length, value, layer: 'secret', category: 'token', confidence: 0.95 })
    }
    if (header.toLowerCase() === 'set-cookie') break
  }
  return spans
}

// JSON values are already decoded. Use their real offsets, including quotes and newlines.
export function secretFieldDetector(field: string): RedactionDetector | undefined {
  if (/^(?:set-)?cookie$/i.test(field)) {
    return (value, { settings }) => (settings.layers.secrets ? cookieValues(field, value, 0) : [])
  }
  if (!SECRET_FIELD_RE.test(field)) return undefined
  return (value, { settings }) => {
    if (!settings.layers.secrets || !value || PLACEHOLDER_VALUE_RE.test(value)) return []
    return [{ start: 0, end: value.length, value, layer: 'secret', category: 'password', confidence: 0.9 }]
  }
}

function pushMatch(spans: DetectedSpan[], match: RegExpExecArray, spec: PatternSpec): void {
  // The value may also occur in the key. Use the matched group's actual offsets.
  const group = match.findIndex((value, index) => index > 0 && value !== undefined)
  const captured = group === -1 ? match[0] : match[group]
  const start = group === -1 ? match.index : match.indices?.[group]?.[0]
  if (!captured || start === undefined || (spec.validate && !spec.validate(captured))) return

  // Skip obvious template/example placeholders in config snippets to avoid false positives.
  if (spec.category === 'password' && PLACEHOLDER_VALUE_RE.test(captured)) {
    return
  }

  spans.push({
    start,
    end: start + captured.length,
    value: captured,
    layer: 'secret',
    category: spec.category,
    confidence: spec.confidence ?? 0.95
  })
}

export function detectSecrets(text: string, _context: DetectionContext): DetectedSpan[] {
  if (!text) return []
  const spans: DetectedSpan[] = []

  for (const header of text.matchAll(/(?<![\w-])((?:Set-)?Cookie)["']?[ \t]*:[ \t]*["']?([^\r\n,]+)/gi)) {
    for (const span of cookieValues(header[1], header[2], header.index + header[0].length - header[2].length)) {
      spans.push(span)
    }
  }

  for (const spec of SECRET_PATTERNS) {
    spec.regex.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = spec.regex.exec(text)) !== null) {
      pushMatch(spans, match, spec)
      if (match[0].length === 0) spec.regex.lastIndex++
    }
  }

  return spans
}
