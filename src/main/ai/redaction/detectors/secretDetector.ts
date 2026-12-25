import type { RedactionCategory } from '@shared/data/types/redaction'

import type { DetectedSpan, DetectionContext } from '../types'

interface PatternSpec {
  category: RedactionCategory
  regex: RegExp
  /** Capture group index holding only the sensitive value; 0 uses the whole match. */
  group?: number
  confidence?: number
}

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
    regex: /\bBearer\s+([A-Za-z0-9._~+/=-]{20,})/gi,
    group: 1,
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
    regex:
      /\b(?:API_KEY|APIKEY|ACCESS_KEY|SECRET_KEY|CLIENT_SECRET|PRIVATE_SECRET|AUTH_TOKEN|ACCESS_TOKEN|REFRESH_TOKEN|PASSWORD|PASSWD|DB_PASS)\s*[:=]\s*["']?([^\s"',;}{]{8,256})["']?/gi,
    group: 1,
    confidence: 0.9
  }
]

const PLACEHOLDER_VALUE_RE =
  /^(?:true|false|null|undefined|none|example|changeme|placeholder|your[_-]?key|\*{3,}|\$\{[^}]+\}|<[^>]+>)$/i

function pushMatch(spans: DetectedSpan[], match: RegExpExecArray, spec: PatternSpec): void {
  const groupIndex = spec.group ?? 0
  const captured = match[groupIndex]
  if (!captured) return

  let start = match.index
  if (groupIndex > 0) {
    const relative = match[0].indexOf(captured)
    if (relative < 0) return
    start += relative
  }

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
