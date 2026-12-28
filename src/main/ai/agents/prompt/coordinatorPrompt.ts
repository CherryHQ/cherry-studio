const RESULT_STATUSES = ['completed', 'failed', 'cancelled', 'partial'] as const
const ACTIVE_WORK_STATUSES = ['accepted', 'running', 'blocked'] as const

type WorkVersion = { readonly workId: string; readonly revision: number }
type DeliveryFact = { readonly inputId: string; readonly deliveryId: string } & Partial<WorkVersion>

export type CoordinatorFact =
  | { readonly kind: 'request'; readonly inputId: string }
  | { readonly kind: 'project'; readonly workspaceId: string; readonly revision: number }
  | ({ readonly kind: 'work'; readonly deliveryId: string } & WorkVersion)
  | ({ readonly kind: 'assignment'; readonly inputId: string; readonly assignmentId: string } & WorkVersion)
  | ({ readonly kind: 'result'; readonly status: (typeof RESULT_STATUSES)[number] } & DeliveryFact)
  | ({ readonly kind: 'pending' } & DeliveryFact)
  | ({
      readonly kind: 'active_work'
      readonly deliveryId: string
      readonly status: (typeof ACTIVE_WORK_STATUSES)[number]
    } & WorkVersion)
  | ({
      readonly kind: 'sibling_result'
      readonly deliveryId: string
      readonly status: (typeof RESULT_STATUSES)[number]
    } & WorkVersion)
  | {
      readonly kind: 'active_workspace'
      readonly workspaceId: string
      readonly ordinaryTurns: number
      readonly workerTurns: number
    }

function validId(id: string) {
  return typeof id === 'string' && /^[A-Za-z0-9_.:-]+$/.test(id)
}

function validRevision(revision: number) {
  return Number.isSafeInteger(revision) && revision > 0
}

function validNonNegativeCount(count: number) {
  return Number.isSafeInteger(count) && count >= 0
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
          if (validId(fact.deliveryId)) {
            lines.add(`  <work ${work} delivery_id="${fact.deliveryId}" />`)
            lines.add(
              '  The user selected this work via Continue. Interpret short or numbered replies against this work rather than unrelated recent messages; call list_work with work_id first if its title, receipt or latest_reply is not obvious.'
            )
          }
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
        break
      }
      case 'active_work': {
        if (
          !validId(fact.workId) ||
          !validRevision(fact.revision) ||
          !validId(fact.deliveryId) ||
          !ACTIVE_WORK_STATUSES.includes(fact.status)
        )
          break
        lines.add(
          `  <active_work work_id="${fact.workId}" revision="${fact.revision}" delivery_id="${fact.deliveryId}" status="${fact.status}" />`
        )
        break
      }
      case 'sibling_result': {
        if (
          !validId(fact.workId) ||
          !validRevision(fact.revision) ||
          !validId(fact.deliveryId) ||
          !RESULT_STATUSES.includes(fact.status)
        )
          break
        lines.add(
          `  <sibling_result work_id="${fact.workId}" revision="${fact.revision}" delivery_id="${fact.deliveryId}" status="${fact.status}" />`
        )
        break
      }
      case 'active_workspace': {
        if (
          !validId(fact.workspaceId) ||
          !validNonNegativeCount(fact.ordinaryTurns) ||
          !validNonNegativeCount(fact.workerTurns) ||
          fact.ordinaryTurns + fact.workerTurns === 0
        )
          break
        lines.add(
          `  <active_workspace workspace_id="${fact.workspaceId}" ordinary_turns="${fact.ordinaryTurns}" worker_turns="${fact.workerTurns}" />`
        )
        break
      }
    }
  }

  if (lines.size === 0) return ''
  return ['<system-reminder>', ...lines, '</system-reminder>'].join('\n')
}
