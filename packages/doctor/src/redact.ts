const SECRET_PATTERN = /\b(sk-[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{20,})\b/g

export class Secrets {
  private readonly values = new Set<string>()

  add(value: string | null | undefined): void {
    if (value && value.length >= 8) this.values.add(value)
  }

  redact(text: string): string {
    let result = text
    for (const value of this.values) {
      result = result.split(value).join('<redacted>')
    }
    return result.replace(SECRET_PATTERN, '<redacted>')
  }

  containsSecret(text: string): boolean {
    for (const value of this.values) {
      if (text.includes(value)) return true
    }
    SECRET_PATTERN.lastIndex = 0
    return SECRET_PATTERN.test(text)
  }
}

export function redactJson(value: unknown, secrets: Secrets): string {
  return secrets.redact(JSON.stringify(value, null, 2))
}
