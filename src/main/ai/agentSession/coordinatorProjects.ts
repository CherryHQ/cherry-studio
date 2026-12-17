import { application } from '@application'
import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import { findProjectCreationTx } from '@data/services/assistantProjects'
import { personalAssistantService as pa } from '@data/services/PersonalAssistantService'
import type { CreateManagedProject, ProjectScope } from '@shared/data/api/schemas/personalAssistant'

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
