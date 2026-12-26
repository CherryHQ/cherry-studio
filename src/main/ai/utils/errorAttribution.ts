export interface ErrorAttribution {
  providerId: string
  modelId?: string
}

// Keep trusted routing metadata off provider payloads, including frozen stream errors.
const errorAttribution = new WeakMap<object, ErrorAttribution>()

export function attachErrorAttribution(error: unknown, attribution: Partial<ErrorAttribution> | undefined): void {
  if (!attribution?.providerId || typeof error !== 'object' || error === null || errorAttribution.has(error)) return
  const record = error as Record<string, unknown>
  if (record.errorSource === 'local' || record.i18nKey !== undefined) return
  errorAttribution.set(error, { providerId: attribution.providerId, modelId: attribution.modelId })
}

export function getAttachedErrorAttribution(error: unknown): ErrorAttribution | undefined {
  return typeof error === 'object' && error !== null ? errorAttribution.get(error) : undefined
}
