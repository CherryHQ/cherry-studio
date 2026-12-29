import { resolve } from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { describe, expect, it } from 'vitest'

import { personalAssistantHandlers } from '@data/api/handlers/personalAssistant'
import { ErrorCode } from '@shared/data/api/errors'

import { agentWorkspaceService } from '../AgentWorkspaceService'
import { recordProjectRuleProposal, resolveProjectRuleProposal } from '../assistantPlaybookProposals'
import { personalAssistantService as pa } from '../PersonalAssistantService'

describe('Personal Assistant project playbook rule proposals', () => {
  setupTestDatabase()

  function createProject(name: string, instructions = '') {
    const workspaceId = agentWorkspaceService.findOrCreateByPath(resolve('test', name)).id
    pa.enableProject({ workspaceId })
    if (instructions) {
      pa.updateProject(workspaceId, { expectedRevision: 1, instructions })
    }
    return workspaceId
  }

  it('records steer and approval_denied proposals, deduplicates case-insensitively, ignores short/non-project/archived inputs, and caps at 10', () => {
    const workspaceId = createProject('playbook-dedup', '- Always run unit tests')
    const plainWorkspaceId = agentWorkspaceService.findOrCreateByPath(resolve('test', 'plain-ws')).id
    const archivedWorkspaceId = createProject('playbook-archived')
    pa.updateProject(archivedWorkspaceId, { expectedRevision: 1, state: 'archived' })

    // Non-project, archived, and short (<4 char) inputs are ignored without mutating anything.
    expect(
      recordProjectRuleProposal({ workspaceId: plainWorkspaceId, source: 'steer', proposedRule: 'Use pnpm' })
    ).toBeUndefined()
    expect(
      recordProjectRuleProposal({ workspaceId: archivedWorkspaceId, source: 'steer', proposedRule: 'Use pnpm' })
    ).toBeUndefined()
    expect(recordProjectRuleProposal({ workspaceId, source: 'steer', proposedRule: '  ok ' })).toBeUndefined()
    expect(pa.resolveProject(workspaceId).ruleProposals).toBeUndefined()

    // Duplicate of existing instruction (case-insensitive, ignoring bullet prefix) is skipped.
    expect(
      recordProjectRuleProposal({
        workspaceId,
        source: 'steer',
        proposedRule: 'always   run unit tests'
      })
    ).toBeUndefined()

    // Valid proposals from both sources are recorded and exposed on ProjectScope.
    const steer = recordProjectRuleProposal({
      workspaceId,
      source: 'steer',
      proposedRule: '  Prefer pnpm   over npm  ',
      workRef: 'work-steer'
    })
    const denied = recordProjectRuleProposal({
      workspaceId,
      source: 'approval_denied',
      proposedRule: 'Never push directly to main',
      workRef: 'work-denied'
    })
    expect(steer).toMatchObject({
      source: 'steer',
      proposedRule: 'Prefer pnpm over npm',
      workRef: 'work-steer'
    })
    expect(denied).toMatchObject({
      source: 'approval_denied',
      proposedRule: 'Never push directly to main',
      workRef: 'work-denied'
    })

    // Case-insensitive duplicate against pending proposals is ignored.
    expect(
      recordProjectRuleProposal({
        workspaceId,
        source: 'approval_denied',
        proposedRule: 'PREFER PNPM OVER NPM'
      })
    ).toBeUndefined()

    // Proposal capture never mutates instructions or bumps revision.
    const scope = pa.resolveProject(workspaceId)
    expect(scope.instructions).toBe('- Always run unit tests')
    expect(scope.revision).toBe(2)
    expect(scope.ruleProposals?.map((item) => item.proposedRule)).toEqual([
      'Prefer pnpm over npm',
      'Never push directly to main'
    ])

    // Adding more proposals caps the queue at the latest 10 entries.
    for (let i = 1; i <= 10; i++) {
      expect(
        recordProjectRuleProposal({
          workspaceId,
          source: 'steer',
          proposedRule: `Rule number ${i}`
        })
      ).toBeDefined()
    }
    const capped = pa.resolveProject(workspaceId).ruleProposals
    expect(capped).toHaveLength(10)
    expect(capped?.map((item) => item.proposedRule)).toEqual(
      Array.from({ length: 10 }, (_, index) => `Rule number ${index + 1}`)
    )
  })

  it('accepts a proposal via DataApi, appends a bullet, bumps revision, and enforces expectedRevision', async () => {
    const workspaceId = createProject('playbook-accept', 'Use TypeScript')
    const first = recordProjectRuleProposal({
      workspaceId,
      source: 'steer',
      proposedRule: 'Keep diffs small'
    })!
    const second = recordProjectRuleProposal({
      workspaceId,
      source: 'approval_denied',
      proposedRule: 'Avoid force push'
    })!

    const handler = personalAssistantHandlers['/pa/projects/:workspaceId/proposals/:proposalId']

    // Stale expectedRevision fails with CONFLICT and leaves state untouched.
    await expect(
      handler.POST({
        params: { workspaceId, proposalId: first.id },
        body: { action: 'accept', expectedRevision: 1 }
      })
    ).rejects.toMatchObject({ code: ErrorCode.CONFLICT })
    expect(pa.resolveProject(workspaceId).instructions).toBe('Use TypeScript')
    expect(pa.resolveProject(workspaceId).ruleProposals).toHaveLength(2)

    // Accepting with an edited ruleText appends `- <ruleText>`, bumps revision, and removes the proposal.
    const afterFirst = (await handler.POST({
      params: { workspaceId, proposalId: first.id },
      body: { action: 'accept', ruleText: 'Keep pull requests focused', expectedRevision: 2 }
    })) as ReturnType<typeof pa.resolveProject>
    expect(afterFirst.instructions).toBe('Use TypeScript\n- Keep pull requests focused')
    expect(afterFirst.revision).toBe(3)
    expect(afterFirst.ruleProposals?.map((item) => item.id)).toEqual([second.id])

    // Accepting the last proposal with default text clears ruleProposals (omitted on ProjectScope).
    const afterSecond = (await handler.POST({
      params: { workspaceId, proposalId: second.id },
      body: { action: 'accept', expectedRevision: 3 }
    })) as ReturnType<typeof pa.resolveProject>
    expect(afterSecond.instructions).toBe('Use TypeScript\n- Keep pull requests focused\n- Avoid force push')
    expect(afterSecond.revision).toBe(4)
    expect(afterSecond.ruleProposals).toBeUndefined()
    expect('ruleProposals' in afterSecond).toBe(false)

    // Resolving an already-removed proposal throws NOT_FOUND.
    expect(() => resolveProjectRuleProposal(workspaceId, second.id, { action: 'dismiss' })).toThrow(
      expect.objectContaining({ code: ErrorCode.NOT_FOUND })
    )
  })

  it('dismisses a proposal without changing instructions or revision', async () => {
    const workspaceId = createProject('playbook-dismiss', 'Existing rule')
    const proposal = recordProjectRuleProposal({
      workspaceId,
      source: 'approval_denied',
      proposedRule: 'Skip network calls in tests'
    })!

    const handler = personalAssistantHandlers['/pa/projects/:workspaceId/proposals/:proposalId']
    const dismissed = (await handler.POST({
      params: { workspaceId, proposalId: proposal.id },
      body: { action: 'dismiss' }
    })) as ReturnType<typeof pa.resolveProject>

    expect(dismissed.instructions).toBe('Existing rule')
    expect(dismissed.revision).toBe(2)
    expect(dismissed.ruleProposals).toBeUndefined()
    expect(pa.listProjects().find((item) => item.workspaceId === workspaceId)?.ruleProposals).toBeUndefined()
  })

  it('preserves 241-500 char accepted rule text without 240-char truncation and fires workAccessChanged', async () => {
    const workspaceId = createProject('playbook-long-rule', 'Base rule')
    const proposal = recordProjectRuleProposal({
      workspaceId,
      source: 'steer',
      proposedRule: 'Short initial capture'
    })!
    const longRule =
      'Always verify database migrations against a populated snapshot before editing schema files, ' +
      'keep backwards compatibility with existing columns, run focused SQLite tests on both empty and upgraded databases, ' +
      'and include rollback notes in the PR description unless the change is purely additive with a nullable default value.'
    expect(longRule.length).toBeGreaterThan(240)
    expect(longRule.length).toBeLessThanOrEqual(500)

    const accessEvents: Array<{ resumed: boolean }> = []
    const sub = pa.onWorkAccessChanged((event) => accessEvents.push(event))
    try {
      const accepted = resolveProjectRuleProposal(workspaceId, proposal.id, {
        action: 'accept',
        ruleText: longRule,
        expectedRevision: 2
      })
      expect(accepted.instructions).toBe(`Base rule\n- ${longRule}`)
      expect(accepted.revision).toBe(3)
      expect(accessEvents).toEqual([{ resumed: false }])
    } finally {
      sub.dispose()
    }
  })
})
