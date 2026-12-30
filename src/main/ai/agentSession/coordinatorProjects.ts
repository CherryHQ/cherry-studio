import { application } from '@application'
import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import type { DbOrTx } from '@data/db/types'
import { findProjectCreationTx, readProjectTx } from '@data/services/assistantProjects'
import { assistantPublicationService as publications } from '@data/services/AssistantPublicationService'
import { personalAssistantService as pa } from '@data/services/PersonalAssistantService'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { CreateManagedProject, ProjectScope } from '@shared/data/api/schemas/personalAssistant'

import { assertCoordinatorTurn, readScheduledCoordinateTx, type TrustedTurn } from './paAccess'

/** A project selected for this one input never changes the global conversation's identity. */
export function selectedProjectTx(tx: DbOrTx, origin: Pick<TrustedTurn, 'sessionId' | 'sourceRef'>) {
  const binding = pa.getCoordinatorBinding(origin.sessionId, tx)
  if (!binding) throw DataApiErrorFactory.notFound('Coordinator')
  const selected = publications.inputProjectTx(tx, origin.sessionId, origin.sourceRef)
  if (binding.workspaceId && selected && selected.workspaceId !== binding.workspaceId)
    throw DataApiErrorFactory.notFound('Project')
  return binding.workspaceId ?? selected?.workspaceId
}

/** A read filter never changes the admitted scope of later actions. */
export function workQueryScopeTx(tx: DbOrTx, origin: TrustedTurn, workspaceId?: string) {
  const scheduled = origin.scheduledRun ? readScheduledCoordinateTx(tx, origin) : undefined
  if (!scheduled) assertCoordinatorTurn(origin)
  const selected = scheduled ? scheduled.dispatchWorkspaceId : selectedProjectTx(tx, origin)
  if (workspaceId !== undefined && workspaceId !== selected) {
    if (scheduled || selected !== undefined || !pa.isCoordinatorUserInput(origin.sessionId, origin.sourceRef, tx))
      throw DataApiErrorFactory.notFound('Project')
    assertCoordinatorTurn(origin, { interactiveOnly: true })
  }
  const scope = workspaceId ?? selected
  const project = scope ? readProjectTx(tx, scope).scope : undefined
  if (workspaceId !== undefined && (project?.state !== 'active' || project.binding === 'needs_repair'))
    throw DataApiErrorFactory.notFound('Project')
  return { scheduled, project }
}

export function readProjectBrief(origin: TrustedTurn, workspaceId: string) {
  workQueryScopeTx(application.get('DbService').getDb(), origin, workspaceId)
  return publications.works(workspaceId)
}

/** The filesystem reservation stays outside the database write and cannot be supplied by the renderer. */
export function createManagedProject(request: CreateManagedProject): ProjectScope {
  const db = application.get('DbService')
  const existing = findProjectCreationTx(db.getDb(), request)
  if (existing) return existing
  const prepared = application.get('AgentWorkspaceStorageService').prepareManagedProjectDirectory()
  let consumed = false
  try {
    const result = db.withWriteTx((tx) => {
      const replay = findProjectCreationTx(tx, request)
      if (replay) return { scope: replay, created: false }
      return { scope: pa.createManagedProjectTx(tx, request, prepared.path), created: true }
    })
    consumed = result.created
    if (result.created)
      notifyDataApiDataChange([
        { endpoint: '/pa/scopes', kind: 'membership' },
        { endpoint: '/agent-workspaces', kind: 'membership' }
      ])
    return result.scope
  } finally {
    if (!consumed) prepared.discardIfUnused()
  }
}
