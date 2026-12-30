import { eq } from 'drizzle-orm'
import { v7 as uuidv7 } from 'uuid'

import { application } from '@application'
import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import { assistantProjectTable as projects, type ProjectRuleProposal } from '@data/db/schemas/personalAssistant'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { ProjectScope, ResolveProjectRuleProposal } from '@shared/data/api/schemas/personalAssistant'

import { advanceProjectRevisionTx } from './assistantAssignments'
import { findProjectTx, readProjectTx } from './assistantProjects'
import { personalAssistantService } from './PersonalAssistantService'

const MAX_PROJECT_RULE_PROPOSALS = 10
const MIN_PROPOSAL_LENGTH = 4
const MAX_PROPOSAL_LENGTH = 240
export const MAX_ACCEPTED_RULE_LENGTH = 500

function normalizeRuleText(raw: string, maxLength = MAX_PROPOSAL_LENGTH): string {
  return raw.replace(/\s+/g, ' ').trim().slice(0, maxLength)
}

function canonicalRule(raw: string): string {
  return raw
    .replace(/^[-*•]\s*/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

function instructionsContainRule(instructions: string, normalized: string): boolean {
  const needle = canonicalRule(normalized)
  if (!needle) return true
  const lines = instructions.split(/\r?\n/).map(canonicalRule)
  return lines.some((line) => line === needle || (line.length >= MIN_PROPOSAL_LENGTH && line.includes(needle)))
}

export interface RecordProjectRuleProposalInput {
  workspaceId: string
  source: ProjectRuleProposal['source']
  proposedRule: string
  workRef?: string
}

/** Capture a high-signal user correction as a reviewable rule proposal without mutating instructions. */
export function recordProjectRuleProposal(input: RecordProjectRuleProposalInput): ProjectRuleProposal | undefined {
  const normalized = normalizeRuleText(input.proposedRule)
  if (normalized.length < MIN_PROPOSAL_LENGTH) return undefined
  const created = application.get('DbService').withWriteTx((tx) => {
    const project = findProjectTx(tx, input.workspaceId)
    if (!project || project.state === 'archived') return undefined
    if (instructionsContainRule(project.instructions, normalized)) return undefined
    const existing = project.ruleProposals ?? []
    const needle = canonicalRule(normalized)
    if (existing.some((item) => canonicalRule(item.proposedRule) === needle)) return undefined
    const proposal: ProjectRuleProposal = {
      id: uuidv7(),
      source: input.source,
      proposedRule: normalized,
      ...(input.workRef ? { workRef: input.workRef } : {}),
      createdAt: Date.now()
    }
    const next = [...existing, proposal].slice(-MAX_PROJECT_RULE_PROPOSALS)
    tx.update(projects).set({ ruleProposals: next }).where(eq(projects.workspaceId, input.workspaceId)).run()
    return proposal
  })
  if (created) {
    notifyDataApiDataChange([{ endpoint: '/pa/scopes', kind: 'projection', entityIds: [input.workspaceId] }])
  }
  return created
}

/** Accept or dismiss a pending rule proposal; only explicit acceptance modifies project instructions. */
export function resolveProjectRuleProposal(
  workspaceId: string,
  proposalId: string,
  input: ResolveProjectRuleProposal
): ProjectScope {
  const scope = application.get('DbService').withWriteTx((tx) => {
    const current = readProjectTx(tx, workspaceId)
    if (input.expectedRevision !== undefined && input.expectedRevision !== current.revision) {
      throw DataApiErrorFactory.conflict('The project has changed.', 'Project')
    }
    const existing = current.ruleProposals ?? []
    const target = existing.find((item) => item.id === proposalId)
    if (!target) throw DataApiErrorFactory.notFound('Project rule proposal', proposalId)
    const remaining = existing.filter((item) => item.id !== proposalId)
    const nextProposals = remaining.length > 0 ? remaining : null

    if (input.action === 'accept') {
      const rule = normalizeRuleText(input.ruleText ?? target.proposedRule, MAX_ACCEPTED_RULE_LENGTH)
      if (!rule) throw DataApiErrorFactory.validation({ ruleText: ['Rule text cannot be empty.'] })
      const base = current.instructions.trimEnd()
      const bullet = rule.startsWith('- ') ? rule : `- ${rule}`
      const nextInstructions = base ? `${base}\n${bullet}` : bullet
      advanceProjectRevisionTx(tx, current, { instructions: nextInstructions })
    }
    tx.update(projects).set({ ruleProposals: nextProposals }).where(eq(projects.workspaceId, workspaceId)).run()
    return readProjectTx(tx, workspaceId).scope
  })
  if (input.action === 'accept') {
    personalAssistantService.notifyProjectRuleAccepted()
  }
  notifyDataApiDataChange([
    { endpoint: '/pa/scopes', kind: 'projection', entityIds: [workspaceId] },
    ...(input.action === 'accept'
      ? [{ endpoint: '/pa/conversation' as const }, { endpoint: '/pa/works' as const, kind: 'projection' as const }]
      : [])
  ])
  return scope
}
