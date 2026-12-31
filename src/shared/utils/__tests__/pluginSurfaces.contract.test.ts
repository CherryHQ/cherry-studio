import { describe, expect, it } from 'vitest'
import type * as z from 'zod'

import type * as SurfaceProtocol from '@cherrystudio/protocol/plugin/surfaces'
import {
  type SurfaceContractChecks,
  commandResult,
  surfaceCommand,
  surfaceDeclaration,
  surfaceHostAction,
  surfacePageAction,
  surfaceScope,
  surfaceValues,
  workspaceChoice,
  workspaceProgress
} from '@shared/utils/pluginSurfaces'

type DeepMutable<T> = T extends (...args: never[]) => unknown
  ? T
  : T extends readonly (infer U)[]
    ? DeepMutable<U>[]
    : T extends object
      ? { -readonly [K in keyof T]: DeepMutable<T[K]> }
      : T
type IsExact<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
type AssertFalse<T extends false> = T

// Fault-evidence type checks: verify that optional-field, nested-field, and union drift
// in either direction fails the bidirectional contract check at compile time.
type DriftedActionMissingOptionalOnHost = AssertFalse<
  IsExact<
    DeepMutable<z.input<typeof surfacePageAction>>,
    DeepMutable<SurfaceProtocol.SurfaceAction & { readonly shortcut?: string }>
  >
>
type DriftedActionExtraOptionalOnHost = AssertFalse<
  IsExact<
    DeepMutable<z.input<typeof surfacePageAction> & { extra?: string }>,
    DeepMutable<SurfaceProtocol.SurfaceAction>
  >
>
type DriftedScopeNestedOptional = AssertFalse<
  IsExact<
    DeepMutable<z.input<typeof surfaceScope>>,
    DeepMutable<
      Omit<SurfaceProtocol.SurfaceScope, 'environment'> & {
        readonly environment?: { readonly provisionerId: string; readonly label: string; readonly kind?: string }
      }
    >
  >
>
type DriftedHostActionUnion = AssertFalse<
  IsExact<
    DeepMutable<z.input<typeof surfaceHostAction>>,
    DeepMutable<
      | SurfaceProtocol.SurfaceHostAction
      | { readonly kind: 'host'; readonly ref: string; readonly request: { type: 'openTerminal'; sourceId: string } }
    >
  >
>

const _contractChecks: SurfaceContractChecks = [
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true
]
const _driftChecks: [
  DriftedActionMissingOptionalOnHost,
  DriftedActionExtraOptionalOnHost,
  DriftedScopeNestedOptional,
  DriftedHostActionUnion
] = [false, false, false, false]

describe('pluginSurfaces protocol contract alignment', () => {
  it('keeps compile-time contract and drift checks wired', () => {
    expect(_contractChecks.every(Boolean)).toBe(true)
    expect(_driftChecks.every((v) => v === false)).toBe(true)
  })

  it('parses valid protocol-shaped payloads and rejects undeclared keys at runtime', () => {
    const scope: SurfaceProtocol.SurfaceScope = {
      sessionId: 'session-1',
      workspaceId: 'ws-1',
      environmentId: null,
      workspacePath: '/tmp/workspace',
      locale: 'en-US'
    }
    expect(surfaceScope.parse(scope)).toEqual(scope)
    expect(() => surfaceScope.parse({ ...scope, unknownField: true })).toThrow()

    const action: SurfaceProtocol.SurfaceAction = {
      ref: 'open-item',
      route: 'detail',
      target: { id: 42 },
      tab: { label: 'PR #42', icon: { symbol: 'git-pull-request', tone: 'success' } }
    }
    expect(surfacePageAction.parse(action)).toEqual(action)
    expect(() => surfacePageAction.parse({ ...action, shortcut: 'drifted' })).toThrow()

    const hostAction: SurfaceProtocol.SurfaceHostAction = {
      kind: 'host',
      ref: 'open-diff',
      request: { type: 'openDiffReview', sourceId: 'vcs.diff', scopeId: 'working' }
    }
    expect(surfaceHostAction.parse(hostAction)).toEqual(hostAction)

    const cmd: SurfaceProtocol.SurfaceCommandMetadata = {
      kind: 'command',
      ref: 'submit',
      form: 'draft-form',
      fields: ['message'],
      disabled: false,
      permission: 'vcs.commit'
    }
    expect(surfaceCommand.parse(cmd)).toEqual(cmd)

    const values: SurfaceProtocol.SurfaceValues = { message: 'hello', files: ['a.ts'] }
    expect(surfaceValues.parse(values)).toEqual(values)

    const result: SurfaceProtocol.SurfaceCommandResult = { status: 'success', message: 'Done' }
    expect(commandResult.parse(result)).toEqual(result)

    const declaration: SurfaceProtocol.SurfaceDeclaration = {
      badge: { id: 'status', labelKey: 'badge.label' },
      summary: { id: 'summary', labelKey: 'summary.label' },
      panel: { id: 'panel', titleKey: 'panel.title' }
    }
    expect(surfaceDeclaration.parse(declaration)).toMatchObject({ ...declaration, launchpad: [] })

    const progress: SurfaceProtocol.WorkspaceProgress = {
      statusLine: 'Cloning...',
      percent: 50,
      logLines: ['step 1']
    }
    expect(workspaceProgress.parse(progress)).toEqual(progress)

    const choice: SurfaceProtocol.SurfaceWorkspaceChoiceData & { token: string } = {
      token: '00000000-0000-4000-8000-000000000001',
      label: 'Repo',
      name: 'repo',
      path: '/tmp/repo'
    }
    expect(workspaceChoice.parse(choice)).toEqual(choice)
  })
})
