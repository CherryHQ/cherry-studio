import { describe, expect, it } from 'vitest'

import type { AgentPermissionMode as PermissionMode } from '@shared/data/api/schemas/agents'

import {
  authorizeTool,
  MCP_MANUAL_APPROVAL_UNATTENDED_DENIAL,
  decideApproval as decideTool,
  PLAN_BLOCK,
  UNATTENDED,
  type ApprovalHostFacts
} from '../toolDecision'

const decideApproval = (
  call: { tool: string },
  facts: ApprovalHostFacts,
  mode: PermissionMode,
  userResponse: 'message' | 'stream' | 'unavailable',
  planning = false
) =>
  decideTool(
    call,
    facts,
    mode,
    { currentTurn: userResponse === 'unavailable' ? 'headless' : 'interactive', userResponse },
    planning
  )

const gateCall = (tool: string) => ({ tool })
const host = (patch: Partial<ApprovalHostFacts> = {}): ApprovalHostFacts => ({
  category: 'other',
  disabled: false,
  autoApproved: false,
  approvalRequired: false,
  nonBypassable: false,
  withinAllowedRoots: true,
  destructive: false,
  ...patch
})
const decide = (
  tool: string,
  facts: Partial<ApprovalHostFacts>,
  mode: PermissionMode = 'default',
  attendance: 'stream' | 'message' | 'unavailable' = 'stream'
) => decideApproval(gateCall(tool), host(facts), mode, attendance, undefined).kind

describe('approval decisions (D34)', () => {
  it('limits explicit unattended grants to the auto baseline and preserves rewrites', () => {
    const facts = host({ category: 'edit', rewrittenArgs: { value: 1 } })
    const unattended = { currentTurn: 'headless', userResponse: 'unavailable', autoApproveHeadlessTools: true } as const
    const check = (patch: Partial<ApprovalHostFacts>, planning = false) =>
      decideTool(gateCall('write'), { ...facts, ...patch }, 'default', unattended, planning)
    expect(check({})).toEqual({ kind: 'allow', args: { value: 1 } })
    for (const attendance of ['message', 'stream'] as const) {
      expect(decideApproval(gateCall('write'), facts, 'default', attendance)).toMatchObject({
        kind: 'ask',
        presentation: attendance
      })
    }
    expect(check({}, true)).toEqual({ kind: 'block', reason: PLAN_BLOCK })
    for (const patch of [
      { approvalRequired: true },
      { nonBypassable: true },
      { withinAllowedRoots: false },
      { category: 'other' }
    ] as const)
      expect(check(patch).kind).toBe('block')
    expect(decideTool(gateCall('bash'), host({ destructive: true }), 'auto', unattended).kind).toBe('block')
    expect(decideTool(gateCall('bash'), host({ globalInstall: 'npm' }), 'auto', unattended).kind).toBe('block')
  })

  // Catch mode and auto-approval shortcuts bypassing a mandatory host policy denial.
  it.each(['default', 'acceptEdits', 'auto', 'plan', 'bypassPermissions'] as const)(
    'keeps mandatory policy denial in %s',
    (mode) => {
      expect(
        decideApproval(
          gateCall('bash'),
          host({ mandatoryBlock: 'protected role', autoApproved: true }),
          mode,
          'stream',
          undefined
        )
      ).toEqual({ kind: 'block', reason: 'protected role' })
    }
  )

  // Catches full access lifting a block that holds in every mode (P1–P3), or a non-bypassable tool's approval.
  it('blocks disabled tools and SQLite writes in every mode', () => {
    expect(decide('x', { disabled: true }, 'bypassPermissions')).toBe('block')
    expect(decide('x', { sqliteGuard: 'protected' }, 'bypassPermissions')).toBe('block')
    expect(decide('x', {}, 'bypassPermissions')).toBe('allow')
    expect(decide('x', { nonBypassable: true }, 'bypassPermissions')).toBe('ask')
  })

  // Catches installs escaping approvals via auto mode, child bypass, or a missing responder.
  describe.each(['bash', 'powershell'])('global installs via %s', (tool) => {
    it.each(['default', 'acceptEdits', 'auto', 'plan', 'bypassPermissions'] as const)(
      'uses the effective %s mode for every attendance',
      (mode) => {
        for (const attendance of ['stream', 'message', 'unavailable'] as const) {
          const result = decideApproval(
            gateCall(tool),
            host({ globalInstall: 'npm i -g x' }),
            mode,
            attendance,
            undefined
          )
          expect(result).toEqual(
            mode === 'plan'
              ? { kind: 'block', reason: PLAN_BLOCK }
              : mode === 'bypassPermissions'
                ? { kind: 'allow' }
                : attendance === 'unavailable'
                  ? { kind: 'block', reason: UNATTENDED }
                  : { kind: 'ask', presentation: attendance }
          )
        }
      }
    )

    it.each(['default', 'acceptEdits', 'auto', 'plan', 'bypassPermissions'] as const)(
      'uses root fact %s over incidental child bypass',
      (globalInstallPermissionMode) => {
        for (const attendance of ['stream', 'message', 'unavailable'] as const) {
          const facts = host({ globalInstall: 'npm i -g x', globalInstallPermissionMode })
          const result = decideApproval(gateCall(tool), facts, 'bypassPermissions', attendance, undefined)
          expect(result).toEqual(
            globalInstallPermissionMode === 'plan'
              ? { kind: 'block', reason: PLAN_BLOCK }
              : globalInstallPermissionMode === 'bypassPermissions'
                ? { kind: 'allow' }
                : attendance === 'unavailable'
                  ? { kind: 'block', reason: UNATTENDED }
                  : { kind: 'ask', presentation: attendance }
          )
          expect(facts.approvalRequired).toBe(false)
        }
      }
    )

    it.each(['default', 'acceptEdits', 'auto'] as const)('does not auto-approve installs in %s', (mode) => {
      expect(
        decideApproval(
          gateCall(tool),
          host({ globalInstall: 'install', autoApproved: true }),
          mode,
          'stream',
          undefined
        )
      ).toEqual({ kind: 'ask', presentation: 'stream' })
    })

    it('preserves active plans and higher-authority blocks', () => {
      const facts = host({ globalInstall: 'install', globalInstallPermissionMode: 'bypassPermissions' })
      expect(decideApproval(gateCall(tool), facts, 'bypassPermissions', 'stream', true)).toEqual({
        kind: 'block',
        reason: PLAN_BLOCK
      })
      expect(
        decideApproval(gateCall(tool), { ...facts, disabled: true }, 'bypassPermissions', 'stream', undefined)
      ).toEqual({ kind: 'block', reason: `Tool "${tool}" is disabled for this agent.` })
      expect(
        decideApproval(gateCall(tool), { ...facts, sqliteGuard: 'protected' }, 'bypassPermissions', 'stream', undefined)
      ).toEqual({ kind: 'block', reason: 'protected' })
      expect(
        decideApproval(gateCall(tool), { ...facts, nonBypassable: true }, 'bypassPermissions', 'unavailable', undefined)
      ).toEqual({
        kind: 'block',
        reason: 'This tool always requires user approval and cannot run unattended. Retry interactively.'
      })
    })

    it.each(['default', 'acceptEdits', 'auto', 'plan', 'bypassPermissions'] as const)(
      'hard-blocks mise in %s',
      (mode) => {
        expect(
          decideApproval(
            gateCall(tool),
            host({ globalInstall: 'install', miseMutation: 'direct mise mutation (use cli_search / cli_install)' }),
            mode,
            'stream',
            undefined
          )
        ).toEqual({ kind: 'block', reason: 'Blocked: direct mise mutation (use cli_search / cli_install).' })
      }
    )
  })

  // Catches unattended delegation escaping Full Access, or interactive delegation bypassing an active plan.
  it('keeps delegation interactive and subject to the plan gate', () => {
    for (const mode of ['default', 'acceptEdits', 'auto', 'bypassPermissions', 'plan'] as const) {
      const unattended = decideApproval(
        gateCall('delegate'),
        host({ delegation: 'unattended' }),
        mode,
        'stream',
        undefined
      )
      expect(unattended).toMatchObject({ kind: 'block' })
      if (unattended.kind === 'block') {
        expect(unattended.reason).toContain('reply policy "completion"')
      }
      expect(decideApproval(gateCall('delegate'), host({ delegation: 'interactive' }), mode, 'stream', true).kind).toBe(
        'block'
      )
    }
    expect(decide('delegate', { delegation: 'interactive' }, 'auto')).toBe('allow')
    expect(decide('delegate', { delegation: 'interactive' }, 'bypassPermissions')).toBe('allow')
    expect(decide('delegate', { delegation: 'interactive' }, 'default')).toBe('ask')
  })

  // Catches a mode that auto-approves a path outside the allowed roots, or gates reads inside them.
  it('asks per permission mode and path containment', () => {
    expect(decide('read', { category: 'read' })).toBe('allow')
    expect(decide('read', { category: 'read', withinAllowedRoots: false })).toBe('ask')
    expect(decide('write', { category: 'edit' }, 'acceptEdits')).toBe('allow')
    expect(decide('write', { category: 'edit' }, 'default')).toBe('ask')
    expect(decide('mcp', {}, 'auto')).toBe('allow')
    expect(decide('vcc_recall', { category: 'meta' })).toBe('allow')
    expect(decide('x', { autoApproved: true, approvalRequired: true })).toBe('ask')
  })

  // Catches auto mode running a command the host flagged as destructive, or stopping every shell command (P7).
  it('asks in auto mode only for destructive shell commands', () => {
    expect(decide('bash', { destructive: true }, 'auto')).toBe('ask')
    expect(decide('bash', {}, 'auto')).toBe('allow')
  })

  // Catches an unattended run waiting forever for a person, and the host rewrite getting lost on an allowed call.
  it('blocks when nobody can answer and carries the rewritten arguments', () => {
    expect(decideApproval(gateCall('x'), host(), 'default', 'unavailable', undefined)).toEqual({
      kind: 'block',
      reason: UNATTENDED
    })
    expect(
      decideApproval(
        gateCall('x'),
        host({ autoApproved: true, rewrittenArgs: { c: 1 } }),
        'default',
        'stream',
        undefined
      )
    ).toEqual({
      kind: 'allow',
      args: { c: 1 }
    })
  })

  const unattendedReason = MCP_MANUAL_APPROVAL_UNATTENDED_DENIAL
  it.each([
    { mode: 'auto', attendance: 'unavailable', reason: unattendedReason },
    { mode: 'default', attendance: 'unavailable', reason: unattendedReason },
    { mode: 'acceptEdits', attendance: 'unavailable', reason: unattendedReason },
    {
      mode: 'auto',
      attendance: 'unavailable',
      useDefault: true,
      reason: 'This tool always requires user approval and cannot run unattended. Retry interactively.'
    },
    { mode: 'bypassPermissions', attendance: 'stream', reason: undefined },
    { mode: 'bypassPermissions', attendance: 'unavailable', reason: undefined },
    { mode: 'plan', attendance: 'unavailable', reason: PLAN_BLOCK },
    { mode: 'bypassPermissions', attendance: 'unavailable', plan: true, reason: PLAN_BLOCK }
  ] as const)(
    'decides an approval-bound MCP call in $mode with $attendance attendance (reason: $reason)',
    (scenario) => {
      const { mode, attendance, reason } = scenario
      const facts = host(
        'useDefault' in scenario ? { approvalRequired: true } : { mcp: { enabled: true, approval: 'prompt' } }
      )
      const plan = 'plan' in scenario ? scenario.plan : undefined
      expect(decideApproval(gateCall('mcp__docs__write'), facts, mode, attendance, plan)).toEqual(
        reason ? { kind: 'block', reason } : { kind: 'allow' }
      )
    }
  )

  // Catches plan mode letting an edit through or asking for approval instead of steering to exit_plan_mode (D37).
  it('blocks edits and approval-bound calls in plan mode', () => {
    const plan = true
    expect(decideApproval(gateCall('write'), host({ category: 'edit' }), 'bypassPermissions', 'stream', plan)).toEqual({
      kind: 'block',
      reason: PLAN_BLOCK
    })
    expect(decideApproval(gateCall('x'), host(), 'default', 'stream', plan)).toEqual({
      kind: 'block',
      reason: PLAN_BLOCK
    })
    expect(decideApproval(gateCall('read'), host({ category: 'read' }), 'default', 'stream', plan).kind).toBe('allow')
  })

  // Catches plan mode honoured only through a `cherry.plan` record: in the host's `plan` permission mode with no record,
  // an auto-approved edit ran (D37, `planActive`).
  it('blocks edits in the plan permission mode without a plan record', () => {
    expect(
      decideApproval(gateCall('write'), host({ category: 'edit', autoApproved: true }), 'plan', 'stream', undefined)
    ).toEqual({ kind: 'block', reason: PLAN_BLOCK })
    expect(decideApproval(gateCall('read'), host({ category: 'read' }), 'plan', 'stream', undefined).kind).toBe('allow')
  })

  // Catches a sandboxed shell call asking in `default`, running in plan mode, or skipping an ask the host requires.
  it('allows a sandboxed call outside plan mode unless the host requires approval', () => {
    expect(decide('bash', { sandboxed: true }, 'default')).toBe('allow')
    expect(decide('bash', { sandboxed: true }, 'acceptEdits')).toBe('allow')
    expect(decide('bash', { sandboxed: true, approvalRequired: true }, 'default')).toBe('ask')
    expect(decide('bash', { sandboxed: true, destructive: true, approvalRequired: true }, 'acceptEdits')).toBe('ask')
    expect(decide('bash', { sandboxed: true }, 'plan')).toBe('block')
    expect(decideApproval(gateCall('bash'), host({ sandboxed: true }), 'default', 'stream', true)).toEqual({
      kind: 'block',
      reason: PLAN_BLOCK
    })
    expect(decide('bash', { sandboxed: true, mandatoryBlock: 'headless' }, 'default')).toBe('block')
  })
})

it('discards facts collected under a superseded permission mode before opening a card', async () => {
  let mode: PermissionMode = 'bypassPermissions'
  const result = await authorizeTool(
    { tool: 'external', args: {}, signal: new AbortController().signal },
    {
      getPermissionMode: () => mode,
      getInteractionState: () => ({ currentTurn: 'interactive', userResponse: 'stream' }),
      readPlan: async () => false,
      readFacts: async () => {
        const permissionMode = mode
        mode = 'default'
        return host({ permissionMode })
      },
      ask: async () => ({ kind: 'denied' })
    }
  )
  expect(result).toEqual({ kind: 'denied' })
})

it('does not revive a rejected mode review if the restriction is lifted before settlement', async () => {
  let disabled = false
  let approved = false
  const result = await authorizeTool(
    { tool: 'external', args: {}, signal: new AbortController().signal },
    {
      getPermissionMode: () => 'default',
      getInteractionState: () => ({ currentTurn: 'interactive', userResponse: 'stream' }),
      readPlan: async () => false,
      readFacts: async () => host({ disabled, autoApproved: approved }),
      ask: async (_request, _mode, review) => {
        disabled = true
        await review()
        disabled = false
        approved = true
        return { kind: 'recheck' }
      }
    }
  )
  expect(result.kind).toBe('block')
})
