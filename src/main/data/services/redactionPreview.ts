import type { RedactionCategory } from '@shared/data/types/redaction'

/** Produces a safe display mask that never exposes full sensitive values in audit lists. */
export function maskValuePreview(value: string, category: RedactionCategory): string {
  const trimmed = value.trim()
  const preview = formatPreview(trimmed, category)
  // A literal mask can be part of the original or even the entire value.
  return trimmed && preview.includes(trimmed) ? '•••' : preview
}

function formatPreview(trimmed: string, category: RedactionCategory): string {
  if (trimmed.length <= 4) return '***'

  if (category === 'email') {
    const atIndex = trimmed.indexOf('@')
    if (atIndex > 0) {
      const [first] = trimmed
      return `${atIndex > first.length ? first : ''}***${trimmed.slice(atIndex)}`
    }
  }

  if (category === 'phone' && trimmed.length > 7) {
    return `${trimmed.slice(0, 3)}****${trimmed.slice(-4)}`
  }

  if (category === 'private_key') {
    return '-----BEGIN **** PRIVATE KEY-----'
  }

  if (category === 'connection_string') {
    const scheme = trimmed.match(/^[a-z][a-z0-9+.-]*:\/\//i)?.[0]
    return (scheme ?? '') + '****'
  }

  if (trimmed.length <= 8) {
    return `${trimmed.slice(0, 2)}****`
  }

  return `${trimmed.slice(0, 4)}****${trimmed.slice(-3)}`
}
