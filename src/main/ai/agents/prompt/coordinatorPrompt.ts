const RESULT_STATUSES = ['completed', 'failed', 'cancelled', 'partial'] as const

type WorkVersion = { readonly workId: string; readonly revision: number }
type DeliveryFact = { readonly inputId: string; readonly deliveryId: string } & Partial<WorkVersion>

export type CoordinatorFact =
  | { readonly kind: 'request'; readonly inputId: string }
  | { readonly kind: 'project'; readonly workspaceId: string; readonly revision: number }
  | ({ readonly kind: 'work'; readonly deliveryId: string } & WorkVersion)
  | ({ readonly kind: 'assignment'; readonly inputId: string; readonly assignmentId: string } & WorkVersion)
  | ({ readonly kind: 'result'; readonly status: (typeof RESULT_STATUSES)[number] } & DeliveryFact)
  | ({ readonly kind: 'pending' } & DeliveryFact)

function validId(id: string) {
  return typeof id === 'string' && /^[A-Za-z0-9_.:-]+$/.test(id)
}

function validRevision(revision: number) {
  return Number.isSafeInteger(revision) && revision > 0
}

/** Render newly relevant facts already authorized by Main for the intended coordinator root. */
export function buildCoordinatorReminder(facts: readonly CoordinatorFact[]): string {
  const lines = new Set<string>()
  for (const fact of facts) {
    switch (fact.kind) {
      case 'request':
        if (validId(fact.inputId)) lines.add(`  <request input_id="${fact.inputId}" />`)
        break
      case 'project':
        if (validId(fact.workspaceId) && validRevision(fact.revision))
          lines.add(`  <project workspace_id="${fact.workspaceId}" revision="${fact.revision}" />`)
        break
      case 'work':
      case 'assignment': {
        if (!validId(fact.workId) || !validRevision(fact.revision)) break
        const work = `work_id="${fact.workId}" revision="${fact.revision}"`
        if (fact.kind === 'work') {
          if (validId(fact.deliveryId)) lines.add(`  <work ${work} delivery_id="${fact.deliveryId}" />`)
        } else if (validId(fact.inputId) && validId(fact.assignmentId)) {
          lines.add(`  <assignment input_id="${fact.inputId}" assignment_id="${fact.assignmentId}" ${work} />`)
          lines.add(
            '  New work inherits this project. Use dispatch_work directly unless you need more information. Report verified results to your coordinator via reply.'
          )
        }
        break
      }
      case 'result':
      case 'pending': {
        if (!validId(fact.inputId) || !validId(fact.deliveryId)) break
        if (fact.kind === 'result' && !RESULT_STATUSES.includes(fact.status)) break
        let work = ''
        if (fact.workId !== undefined || fact.revision !== undefined) {
          if (!fact.workId || !validId(fact.workId) || !fact.revision || !validRevision(fact.revision)) break
          work = ` work_id="${fact.workId}" revision="${fact.revision}"`
        }
        const status = fact.kind === 'result' ? ` status="${fact.status}"` : ''
        lines.add(`  <${fact.kind} input_id="${fact.inputId}"${work} delivery_id="${fact.deliveryId}"${status} />`)
      }
    }
  }

  if (lines.size === 0) return ''
  return ['<system-reminder>', ...lines, '</system-reminder>'].join('\n')
}
