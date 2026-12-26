import type { GenUiInput } from '@cherrystudio/gen-ui-protocol'

export interface SurfaceScope {
  readonly sessionId: string
  readonly workspacePath: string | null
  readonly locale: string
}

interface Contribution {
  readonly id: string
  readonly label: string
}

/** A single activation publishes the entire set together. Page code belongs to an isolated guest. */
export interface SurfaceDeclaration {
  readonly routes: readonly (Contribution & { readonly launchpad?: boolean })[]
  readonly badge?: Contribution
  readonly summary?: Contribution
  readonly header?: Contribution & { readonly route: string }
}

export interface SurfaceAction {
  readonly ref: string
  readonly route: string
  readonly target: Readonly<Record<string, string | number>>
}

export interface SurfaceSnapshot {
  readonly badge?: { readonly label: string; readonly tone: 'success' | 'warning' | 'error' | 'neutral' }
  readonly summary?: GenUiInput
  readonly actions: readonly SurfaceAction[]
}

export interface SurfaceProvider {
  readonly declaration: SurfaceDeclaration
  /** Stable for one account lifetime, including a new login under the same name. */
  identity(signal: AbortSignal): Promise<string>
  read(scope: SurfaceScope, signal: AbortSignal): Promise<SurfaceSnapshot>
}
