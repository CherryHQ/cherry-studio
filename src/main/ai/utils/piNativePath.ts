const PI_UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g

/** Match Pi's file-tool preprocessing before policy or containment checks. */
export function normalizePiNativePathInput(value: string): string {
  const normalized = value.replace(PI_UNICODE_SPACES, ' ')
  return normalized.startsWith('@') ? normalized.slice(1) : normalized
}
