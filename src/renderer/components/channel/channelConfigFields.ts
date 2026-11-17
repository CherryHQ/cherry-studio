export function readChannelText(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

export function readChannelIds(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : []
}

export function readMentionOnly(value: unknown): boolean {
  return typeof value === 'boolean' ? value : true
}
