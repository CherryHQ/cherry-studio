// oxlint-disable-next-line anti-slop/no-unsafe-dictionary-type -- This proves only an opaque argument container; its tool-owned fields remain unvalidated.
export function isToolArgumentObject(input: unknown): input is Record<string, unknown> {
  return typeof input === 'object' && input !== null && !Array.isArray(input)
}

export function readToolStringArgument(input: unknown, key: string): string | undefined {
  if (!isToolArgumentObject(input)) return undefined
  const value = input[key]

  return typeof value === 'string' ? value : undefined
}
