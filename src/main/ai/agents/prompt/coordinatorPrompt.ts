const RESULT_STATUSES = ['completed', 'failed', 'cancelled', 'partial'] as const

export type CoordinatorFact =
  | { readonly kind: 'request'; readonly ref: string }
  | { readonly kind: 'project'; readonly ref: string; readonly revision: number }
  | { readonly kind: 'assignment'; readonly ref: string; readonly revision: number }
  | { readonly kind: 'result'; readonly ref: string; readonly status: (typeof RESULT_STATUSES)[number] }
  | { readonly kind: 'pending'; readonly ref: string }

/** Render newly relevant facts already authorized by Main for the intended coordinator root. */
export function buildCoordinatorReminder(facts: readonly CoordinatorFact[]): string {
  const lines = new Set<string>()
  for (const fact of facts) {
    if (typeof fact.ref !== 'string' || !/^[A-Za-z0-9_-]+$/.test(fact.ref)) continue

    switch (fact.kind) {
      case 'request':
        lines.add(`  <request ref="${fact.ref}" />`)
        break
      case 'project':
      case 'assignment':
        if (Number.isSafeInteger(fact.revision) && fact.revision >= 0) {
          lines.add(`  <${fact.kind} ref="${fact.ref}" revision="${fact.revision}" />`)
        }
        break
      case 'result':
        if (RESULT_STATUSES.includes(fact.status)) {
          lines.add(`  <result ref="${fact.ref}" status="${fact.status}" />`)
        }
        break
      case 'pending':
        lines.add(`  <pending ref="${fact.ref}" />`)
    }
  }

  if (lines.size === 0) return ''
  return ['<system-reminder>', ...lines, '</system-reminder>'].join('\n')
}
