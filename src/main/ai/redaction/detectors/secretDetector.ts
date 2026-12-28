import type { RedactionCategory } from '@shared/data/types/redaction'

import type { DetectedSpan, DetectionContext, RedactionDetector } from '../types'

interface PatternSpec {
  category: RedactionCategory
  regex: RegExp
  confidence?: number
}

const ASSIGNMENT_KEY =
  /(?:API_?KEY|ACCESS_?KEY|SECRET(?:_?KEY)?|CLIENT_?SECRET|PRIVATE_?SECRET|AUTH_?TOKEN|ACCESS_?TOKEN|REFRESH_?TOKEN|PASSWORD|PASSWD|DB_?PASS)/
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
  // Env / config key-value secret assignments (capture value only so key names stay intact)
  {
    category: 'password',
    regex: new RegExp(
      String.raw`\b${ASSIGNMENT_KEY.source}\b["']?\s*[:=]\s*(?:"((?:\\[^\r\n]?|[^"\\\r\n])+)|'((?:\\[^\r\n]?|[^'\\\r\n])+)|([^\s"',;}{]{8,}))`,
      'dgi'
    ),
    confidence: 0.9
  }
]

const PLACEHOLDER_VALUE_RE =
  /^(?:true|false|null|undefined|none|example|changeme|placeholder|your[_-]?key|\*{3,}|\$\{[^}]+\}|<[^>]+>)$/i

// JSON values are already decoded. Use their real offsets, including quotes and newlines.
export function secretFieldDetector(field: string): RedactionDetector | undefined {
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
  if (!captured || start === undefined) return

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
