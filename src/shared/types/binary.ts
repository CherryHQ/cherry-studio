import type { CustomToolDefinition } from '@shared/data/preference/preferenceTypes'

/**
 * Install lifecycle stages. `queued` waits on another managed mutation; the
 * rest follow the work mise performs. Byte totals are not exposed by the
 * backend, so every stage is indeterminate. `ready` and `failed` are terminal
 * and are derived from the absence of an operation / a failed operation.
 */
export type BinaryInstallStage = 'queued' | 'downloading' | 'verifying' | 'installing' | 'migrating'

/** Fields shared by an in-flight and a failed install, so both show the same version transition. */
export type BinaryInstallDetails = {
  /** Epoch ms when the install was requested; elapsed time derives from it. */
  startedAt?: number
  /** Version active before the install, when known. */
  currentVersion?: string
}

/** Transient main-owned operation state, shared across renderer windows. */
export type BinaryOperation =
  | ({ status: 'installing'; stage?: BinaryInstallStage; targetVersion?: string } & BinaryInstallDetails)
  | { status: 'removing' }
  // `targetVersion` is retained for a failed one-shot update (or inherited from
  // the in-flight operation, e.g. a pinned Custom Add) so Retry can repeat the
  // same targeted install instead of a name-only no-op. `stage` is the stage
  // that was running when the install failed.
  | ({
      status: 'failed'
      action: 'install' | 'remove'
      error: string
      targetVersion?: string
      /**
       * The target came from the in-flight operation rather than an explicit request, so it is a
       * diagnostic fact, not an update request: Retry must not replay it as one, or the cleanup that
       * only explicit updates run would prune the older versions a pinned repair left alone.
       */
      targetInherited?: boolean
      stage?: BinaryInstallStage
      elapsedMs?: number
    } & BinaryInstallDetails)

export type BinaryOperations = Record<string, BinaryOperation>

/**
 * Name-only install command. Main resolves the recipe from its code-owned fixed
 * catalog or the custom registry — the renderer never supplies a recipe on this
 * route (arbitrary recipes go through the Custom Add route instead).
 */
export type BinaryInstallByNameRequest = {
  name: string
  targetVersion?: string
}

/**
 * Remove command addressed by name. `definitionOnly` drops just a custom tool's
 * durable definition without touching the backend — valid only for a custom
 * tool (a fixed tool has no removable definition, so the route rejects it).
 */
export type BinaryRemoveRequest = {
  name: string
  definitionOnly?: boolean
}

/**
 * Typed outcome of a remove. `removed` is the success terminal for every branch
 * (fixed cleanup, custom cleanup + definition delete, definition-only delete, or
 * an already-absent no-op). `cleanup_blocked` is a fail-closed non-error the
 * renderer branches on: the backend could not be safely cleaned, so nothing was
 * removed and — for a custom tool — its definition is retained. The renderer
 * never parses the message; it branches on `reason` and may surface `message` /
 * `dependents` for display.
 */
export type BinaryRemoveResult =
  | { status: 'removed' }
  | {
      status: 'cleanup_blocked'
      reason: 'backend_unavailable' | 'query_failed' | 'conflict' | 'dependency_blocked' | 'cleanup_failed'
      message?: string
      dependents?: string[]
    }

/** Runtime availability independently observed by BinaryManager. */
export type BinaryAvailability =
  | { source: 'mise'; path: string; version?: string }
  | { source: 'bundled'; path: string; version?: string }
  | { source: 'system'; path: string }
  | { source: 'none' }

/**
 * Whether the exact managed recipe for a tool is applied through the mise
 * backend — an independent live fact, deliberately distinct from runnable
 * {@link BinaryAvailability}. A tool can be runnable yet not exactly applied
 * (a foreign shim mise still resolves → `conflict`), and a backend that cannot
 * answer yields `unknown` rather than a misleading `absent`.
 *
 * - `applied`  — the exact recipe has an active installed entry and a runnable isolated shim.
 * - `broken`   — the exact recipe has only inactive entries, no executable shim, or a shim that resolves outside the active entry's install.
 * - `absent`   — the exact recipe has no installed entries (and no live shim of its own).
 * - `conflict` — no exact entries, but a shim mise still resolves to a runnable target.
 * - `unknown`  — the mise backend was unavailable or its query failed/was malformed; query failures carry a sanitized message.
 */
export type BinaryApplication =
  | { status: 'applied'; version?: string }
  | { status: 'broken'; version?: string }
  | { status: 'absent' }
  | { status: 'conflict' }
  | { status: 'unknown'; reason: 'backend_unavailable' | 'query_failed'; message?: string }

/** Main-computed runtime facts for one binary. */
export type BinaryToolSnapshot = {
  name: string
  /** The user-added custom definition backing this name; absent for a fixed tool. */
  definition?: CustomToolDefinition
  /** Exact-backend-application fact, independent of `availability`. */
  application?: BinaryApplication
  availability: BinaryAvailability
  operation?: BinaryOperation
}

export type BinaryToolInstalledSizes = Record<string, number | null>
