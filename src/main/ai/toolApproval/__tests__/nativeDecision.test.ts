import { describe, expect, it } from 'vitest'

import {
  authorizeNativeTool,
  NATIVE_EXPLICIT_ASK_UNATTENDED_BLOCK,
  NATIVE_INTERACTIVE_UNATTENDED_BLOCK,
  NATIVE_OUT_OF_TURN_BLOCK,
  NATIVE_PLAN_BLOCK,
  NATIVE_UNATTENDED_BLOCK
} from '../nativeDecision'
import { PLAN_BLOCK, UNATTENDED } from '../toolDecision'

const INTERACTIVE = { currentTurn: 'interactive', userResponse: 'stream' } as const
const MESSAGE = { currentTurn: 'interactive', userResponse: 'message' } as const
const HEADLESS = { currentTurn: 'headless', userResponse: 'unavailable' } as const
const HEADLESS_EDIT_GRANT = {
  currentTurn: 'headless',
  userResponse: 'unavailable',
  autoApproveHeadlessTools: true
} as const

describe('authorizeNativeTool', () => {
  it('shares canonical plan and unattended denial copy with MCP toolDecision', () => {
    expect(NATIVE_PLAN_BLOCK).toBe(PLAN_BLOCK)
    expect(NATIVE_UNATTENDED_BLOCK).toBe(UNATTENDED)
  })

  it.each(['default', 'acceptEdits', 'auto', 'bypassPermissions', 'plan'] as const)(
    'hard-blocks in %s regardless of holds or interaction state',
    (mode) => {
      expect(
        authorizeNativeTool(
          { category: 'shell', hardBlock: 'denied-by-guard', readOnlyShell: true, baselineAuto: true },
          mode,
          INTERACTIVE
        )
      ).toEqual({ kind: 'block', reason: 'denied-by-guard' })
    }
  )

  it('never allows interactiveOnly or alwaysAsk unattended, and never auto-allows alwaysAsk in bypassPermissions', () => {
    expect(authorizeNativeTool({ category: 'other', interactiveOnly: true }, 'bypassPermissions', HEADLESS)).toEqual({
      kind: 'block',
      reason: NATIVE_INTERACTIVE_UNATTENDED_BLOCK
    })
    expect(
      authorizeNativeTool(
        { category: 'other', interactiveOnly: true, alwaysAsk: true },
        'bypassPermissions',
        INTERACTIVE
      )
    ).toEqual({ kind: 'ask' })
    expect(authorizeNativeTool({ category: 'other', explicitAsk: true }, 'default', HEADLESS)).toEqual({
      kind: 'block',
      reason: NATIVE_EXPLICIT_ASK_UNATTENDED_BLOCK
    })
  })

  it('allows provably read-only shell commands in plan mode while blocking mutating, global-install, edit, and explicit-ask calls', () => {
    expect(authorizeNativeTool({ category: 'shell', readOnlyShell: true }, 'plan', INTERACTIVE)).toEqual({
      kind: 'ask'
    })
    expect(
      authorizeNativeTool({ category: 'shell', readOnlyShell: true }, 'auto', INTERACTIVE, { planning: true })
    ).toEqual({ kind: 'allow' })
    expect(
      authorizeNativeTool({ category: 'shell', readOnlyShell: true, explicitAsk: true }, 'plan', INTERACTIVE)
    ).toEqual({ kind: 'block', reason: NATIVE_PLAN_BLOCK })
    expect(authorizeNativeTool({ category: 'shell', readOnlyShell: false }, 'plan', INTERACTIVE)).toEqual({
      kind: 'block',
      reason: NATIVE_PLAN_BLOCK
    })
    expect(
      authorizeNativeTool({ category: 'shell', readOnlyShell: true, globalInstall: true }, 'plan', INTERACTIVE)
    ).toEqual({ kind: 'block', reason: NATIVE_PLAN_BLOCK })
    expect(authorizeNativeTool({ category: 'edit', insideRoots: true }, 'plan', INTERACTIVE)).toEqual({
      kind: 'block',
      reason: NATIVE_PLAN_BLOCK
    })
    expect(authorizeNativeTool({ category: 'other', interactiveOnly: true }, 'plan', INTERACTIVE)).toEqual({
      kind: 'ask'
    })
  })

  it('keeps malformed shell calls out of auto-allow and headless-allow fast paths', () => {
    expect(authorizeNativeTool({ category: 'shell', hasShellCommand: false }, 'auto', INTERACTIVE)).toEqual({
      kind: 'ask'
    })
    expect(
      authorizeNativeTool({ category: 'shell', hasShellCommand: false }, 'auto', MESSAGE, {
        runtimeClassifiesAuto: true,
        headlessTurn: true,
        subagent: true,
        requireStreamForOrdinaryAsk: true
      })
    ).toEqual({ kind: 'ask' })
  })

  it('captures explicit runtime profile differences between Pi Durable and Claude Code', () => {
    // Auto mode: Pi classifies in-workspace edits and ordinary tools locally; Claude relies on SDK escalation.
    expect(
      authorizeNativeTool({ category: 'edit', insideRoots: true }, 'auto', INTERACTIVE, {
        runtimeClassifiesAuto: false
      })
    ).toEqual({ kind: 'allow' })
    expect(
      authorizeNativeTool({ category: 'edit', insideRoots: true }, 'auto', INTERACTIVE, {
        runtimeClassifiesAuto: true
      })
    ).toEqual({ kind: 'ask' })
    expect(authorizeNativeTool({ category: 'other' }, 'auto', INTERACTIVE, { runtimeClassifiesAuto: false })).toEqual({
      kind: 'allow'
    })
    expect(authorizeNativeTool({ category: 'other' }, 'auto', INTERACTIVE, { runtimeClassifiesAuto: true })).toEqual({
      kind: 'ask'
    })

    // Escalated acceptEdits write stays pending even with baselineAuto.
    expect(
      authorizeNativeTool(
        { category: 'edit', insideRoots: true, escalatedFromAcceptEdits: true, baselineAuto: true },
        'acceptEdits',
        INTERACTIVE,
        { runtimeClassifiesAuto: true }
      )
    ).toEqual({ kind: 'ask' })

    // Out-of-turn ordinary calls block for the main agent, while a subagent can still ask through
    // its own message and a headless turn keeps its unattended fast path.
    expect(
      authorizeNativeTool({ category: 'other' }, 'default', MESSAGE, {
        runtimeClassifiesAuto: true,
        requireStreamForOrdinaryAsk: true
      })
    ).toEqual({ kind: 'block', reason: NATIVE_OUT_OF_TURN_BLOCK })
    expect(
      authorizeNativeTool({ category: 'other' }, 'default', MESSAGE, {
        runtimeClassifiesAuto: true,
        subagent: true,
        requireStreamForOrdinaryAsk: true
      })
    ).toEqual({ kind: 'ask' })
    expect(
      authorizeNativeTool({ category: 'edit' }, 'default', HEADLESS, {
        runtimeClassifiesAuto: true,
        subagent: true,
        requireStreamForOrdinaryAsk: true
      })
    ).toEqual({ kind: 'block', reason: NATIVE_OUT_OF_TURN_BLOCK })
    expect(
      authorizeNativeTool({ category: 'other' }, 'default', MESSAGE, {
        runtimeClassifiesAuto: true,
        headlessTurn: true,
        requireStreamForOrdinaryAsk: true
      })
    ).toEqual({ kind: 'allow' })

    // Headless edit grant allows in-workspace edits on Pi unattended turns.
    expect(authorizeNativeTool({ category: 'edit', insideRoots: true }, 'default', HEADLESS_EDIT_GRANT)).toEqual({
      kind: 'allow'
    })
  })

  it('allows outside reads in Pi auto while keeping holds, plan, edits, and headless grants strict', () => {
    expect(
      authorizeNativeTool({ category: 'read', insideRoots: false }, 'auto', INTERACTIVE, {
        runtimeClassifiesAuto: false
      })
    ).toEqual({ kind: 'allow' })
    expect(
      authorizeNativeTool({ category: 'read', insideRoots: false }, 'auto', HEADLESS, {
        runtimeClassifiesAuto: false
      })
    ).toEqual({ kind: 'allow' })
    expect(
      authorizeNativeTool({ category: 'read', insideRoots: false, explicitAsk: true }, 'auto', INTERACTIVE, {
        runtimeClassifiesAuto: false
      })
    ).toEqual({ kind: 'ask' })
    expect(
      authorizeNativeTool({ category: 'read', insideRoots: false }, 'auto', INTERACTIVE, {
        planning: true,
        runtimeClassifiesAuto: false
      })
    ).toEqual({ kind: 'block', reason: NATIVE_PLAN_BLOCK })
    expect(
      authorizeNativeTool({ category: 'read', insideRoots: false }, 'default', HEADLESS_EDIT_GRANT, {
        runtimeClassifiesAuto: false
      })
    ).toEqual({ kind: 'block', reason: NATIVE_UNATTENDED_BLOCK })
    expect(
      authorizeNativeTool({ category: 'edit', insideRoots: false }, 'auto', HEADLESS, {
        runtimeClassifiesAuto: false
      })
    ).toEqual({ kind: 'block', reason: NATIVE_UNATTENDED_BLOCK })
  })
})
