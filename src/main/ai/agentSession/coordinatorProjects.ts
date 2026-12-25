import { application } from '@application'
import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import type { DbOrTx } from '@data/db/types'
import { findProjectCreationTx } from '@data/services/assistantProjects'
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

/** Look up authorized work at the time of the decision, without copying other conversations. */
export function readProjectBrief(origin: TrustedTurn, workspaceId: string) {
  assertCoordinatorTurn(origin)
  const tx = application.get('DbService').getDb()
  const selected = origin.scheduledRun
    ? readScheduledCoordinateTx(tx, origin).dispatchWorkspaceId
    : selectedProjectTx(tx, origin)
  if (origin.scheduledRun && selected !== workspaceId) throw DataApiErrorFactory.notFound('Project')
  const scope = pa.resolveProject(workspaceId)
  if (
    (selected !== undefined && selected !== workspaceId) ||
    scope.state !== 'active' ||
    scope.binding === 'needs_repair'
  )
    throw DataApiErrorFactory.notFound('Project')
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
