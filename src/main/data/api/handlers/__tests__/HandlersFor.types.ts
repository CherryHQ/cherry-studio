/**
 * Type-safety regression test matrix for `HandlersFor<Schemas>`.
 *
 * This file has NO runtime tests. It exists solely to be typechecked by tsc
 * (covered by tsconfig.node.json / `pnpm typecheck:node`). Vitest ignores it
 * because the filename does not contain `.test.` or `.spec.`.
 *
 * Every `@ts-expect-error` directive is a compile-time assertion: if the
 * expected error does not occur, tsc produces "Unused '@ts-expect-error'
 * directive" and typecheck fails. So running `pnpm typecheck:node` with
 * zero diagnostics in this file proves the entire matrix holds.
 */

import type { GroupSchemas } from '@shared/data/api/schemas/groups'
import type { HandlersFor } from '@shared/data/api/types'

const ok = async (): Promise<any> => ({}) as any

// ============================================================================
// P1 — POSITIVE: a fully-covered, correctly-typed handler compiles.
// Each negative case changes one dimension of this valid shape.
// ============================================================================

const _p1_new: HandlersFor<GroupSchemas> = {
  '/groups': { GET: ok, POST: ok },
  '/groups/:id': { GET: ok, PATCH: ok, DELETE: async () => undefined },
  '/groups/:id/order': { PATCH: async () => undefined },
  '/groups/order:batch': { PATCH: async () => undefined }
}

// ============================================================================
// N1 — NEGATIVE: missing entire path(s). Exhaustiveness must reject this.
// ============================================================================

// @ts-expect-error - all '/groups/*' paths missing
const _n1_new: HandlersFor<GroupSchemas> = {
  '/groups': { GET: ok, POST: ok }
}

// ============================================================================
// N2 — NEGATIVE: missing one method on a present path. Intra-path method
// exhaustiveness must reject this.
// ============================================================================

const _n2_new: HandlersFor<GroupSchemas> = {
  '/groups': { GET: ok, POST: ok },
  // @ts-expect-error - DELETE missing on '/groups/:id'
  '/groups/:id': { GET: ok, PATCH: ok },
  '/groups/:id/order': { PATCH: async () => undefined },
  '/groups/order:batch': { PATCH: async () => undefined }
}

// ============================================================================
// N3 — NEGATIVE: extra path not in this module's schema (e.g. typo). Excess
// property check must reject this.
// ============================================================================

const _n3_new: HandlersFor<GroupSchemas> = {
  '/groups': { GET: ok, POST: ok },
  '/groups/:id': { GET: ok, PATCH: ok, DELETE: async () => undefined },
  '/groups/:id/order': { PATCH: async () => undefined },
  '/groups/order:batch': { PATCH: async () => undefined },
  // @ts-expect-error - '/gropus' is a typo; not in GroupSchemas
  '/gropus': { GET: ok }
}

// ============================================================================
// N4 — NEGATIVE: cross-module path leak. `/agent-sessions/:sessionId` exists in
// ApiSchemas (via AgentSessionSchemas) but not in GroupSchemas.
// ============================================================================

const _n4_new: HandlersFor<GroupSchemas> = {
  '/groups': { GET: ok, POST: ok },
  '/groups/:id': { GET: ok, PATCH: ok, DELETE: async () => undefined },
  '/groups/:id/order': { PATCH: async () => undefined },
  '/groups/order:batch': { PATCH: async () => undefined },
  // @ts-expect-error - '/agent-sessions/:sessionId' belongs to AgentSessionSchemas, not GroupSchemas
  '/agent-sessions/:sessionId': { GET: ok }
}

// ============================================================================
// N5 — NEGATIVE: extra method on an otherwise-valid path.
// ============================================================================

const _n5_new: HandlersFor<GroupSchemas> = {
  '/groups': {
    GET: ok,
    POST: ok,
    // @ts-expect-error - DELETE not declared on '/groups' in GroupSchemas
    DELETE: ok
  },
  '/groups/:id': { GET: ok, PATCH: ok, DELETE: async () => undefined },
  '/groups/:id/order': { PATCH: async () => undefined },
  '/groups/order:batch': { PATCH: async () => undefined }
}

// ============================================================================
// N6 — NEGATIVE: wrong param name. Schema declares `params: { id: string }`
// for `/groups/:id`; accessing `params.wrongKey` must be rejected.
// ============================================================================

const _n6_new: HandlersFor<GroupSchemas> = {
  '/groups': { GET: ok, POST: ok },
  '/groups/:id': {
    GET: async ({ params }) => {
      // @ts-expect-error - 'wrongKey' does not exist on params (only 'id' does)
      void params.wrongKey
      return {} as any
    },
    PATCH: ok,
    DELETE: async () => undefined
  },
  '/groups/:id/order': { PATCH: async () => undefined },
  '/groups/order:batch': { PATCH: async () => undefined }
}

// ============================================================================
// N7 — NEGATIVE: wrong body field on POST /groups (`CreateGroupDto` has `entityType` & `name`).
// ============================================================================

const _n7_new: HandlersFor<GroupSchemas> = {
  '/groups': {
    GET: ok,
    POST: async ({ body }) => {
      // @ts-expect-error - 'nonExistentField' is not part of CreateGroupDto
      void body.nonExistentField
      return {} as any
    }
  },
  '/groups/:id': { GET: ok, PATCH: ok, DELETE: async () => undefined },
  '/groups/:id/order': { PATCH: async () => undefined },
  '/groups/order:batch': { PATCH: async () => undefined }
}

// Prevent "declared but never used" diagnostics — these are type-level probes.
void _p1_new
void _n1_new
void _n2_new
void _n3_new
void _n4_new
void _n5_new
void _n6_new
void _n7_new
