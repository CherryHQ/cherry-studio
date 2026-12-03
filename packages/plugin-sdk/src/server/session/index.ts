import { defineObserverHook, defineTransformHook } from '..'

export interface SessionBeforeCreateInput {
  readonly workspacePath: string
  readonly options: Readonly<Record<string, unknown>>
}

export interface SessionBeforeCreatePatch {
  readonly workspacePath?: string
  readonly metadata?: Readonly<Record<string, unknown>>
}

export interface SessionCreatedInput {
  readonly sessionId: string
  readonly workspaceId: string
  readonly workspacePath: string
  readonly metadata?: Readonly<Record<string, unknown>>
}

export const sessionBeforeCreateHook = defineTransformHook<SessionBeforeCreateInput, SessionBeforeCreatePatch>(
  'session.create.before'
)

export const sessionCreatedHook = defineObserverHook<SessionCreatedInput>('session.created')
