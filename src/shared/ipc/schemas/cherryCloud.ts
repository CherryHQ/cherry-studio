import * as z from 'zod'

import { UniqueModelIdSchema } from '@shared/data/types/model'

import { defineRoute } from '../define'

export const cherryCloudStatusSchema = z.strictObject({
  scopeId: z.string(),
  revision: z.number().int().nonnegative(),
  phase: z.enum(['signed-out', 'authorizing', 'signed-in']),
  /** The signed-in account; consumers key account-scoped data by it. */
  accountId: z.string().nullable(),
  displayName: z.string().nullable(),
  /** True only while `authorizing` and the system browser could not be opened; the sign-in is still waiting. */
  browserOpenFailed: z.boolean().optional()
})

export type CherryCloudStatus = z.infer<typeof cherryCloudStatusSchema>

export const cherryCloudModelFeatureSchema = z.enum(['agent', 'chat', 'translate'])

export type CherryCloudModelFeature = z.infer<typeof cherryCloudModelFeatureSchema>

const cherryCloudPlanModelSchema = z.looseObject({
  id: z.string(),
  display_name: z.string().min(1),
  capabilities: z.array(z.string()).optional(),
  available_features: z.array(cherryCloudModelFeatureSchema)
})

/** An AMD model the account must authorize; `activation_endpoint` is the same-origin path that issues its entry link. */
const cherryCloudAmdModelSchema = cherryCloudPlanModelSchema.extend({ activation_endpoint: z.string().optional() })

export const cherryCloudAutoProfileSchema = z.enum(['chat', 'agent', 'translate', 'quick'])

export type CherryCloudAutoProfile = z.infer<typeof cherryCloudAutoProfileSchema>

const cherryCloudAutoCandidateSchema = z.strictObject({
  /** The Cloud model ID, without the provider prefix. */
  modelId: z.string().min(1),
  displayName: z.string().min(1),
  endpointType: z.string(),
  health: z.enum(['healthy', 'degraded']),
  isFree: z.boolean(),
  capabilities: z.array(z.string()),
  contextWindow: z.number().int().positive(),
  maxOutputTokens: z.number().int().positive(),
  minContextTokens: z.number().int().nonnegative().nullable(),
  maxContextTokens: z.number().int().nonnegative().nullable(),
  requiredCapabilities: z.array(z.string()),
  whenReasoning: z.enum(['required', 'preferred', 'avoid']).nullable()
})

export type CherryCloudAutoCandidate = z.infer<typeof cherryCloudAutoCandidateSchema>

/** The enabled Auto model policy the Cloud API publishes for the current identity. */
export const cherryCloudAutoPolicySchema = z.strictObject({
  /** `scope/plan_id/revision`; stickiness compares it, while `policyHash` also changes with health. */
  version: z.string(),
  policyHash: z.string(),
  autoModel: z.strictObject({
    displayName: z.string().min(1),
    description: z.string().nullable(),
    isDefault: z.boolean(),
    isFree: z.boolean(),
    capabilities: z.array(z.string()),
    contextWindow: z.number().int().positive(),
    maxOutputTokens: z.number().int().positive(),
    availableFeatures: z.array(cherryCloudModelFeatureSchema)
  }),
  defaultProfile: cherryCloudAutoProfileSchema,
  stickiness: z.strictObject({
    mode: z.enum(['upgrade_only', 'conversation', 'none']),
    resetOnRevisionChange: z.boolean()
  }),
  fallback: z.strictObject({
    maxAttempts: z.number().int().positive(),
    retryOnErrors: z.array(z.string())
  }),
  profiles: z.partialRecord(
    cherryCloudAutoProfileSchema,
    z.strictObject({
      candidates: z.array(cherryCloudAutoCandidateSchema),
      fallbackModelIds: z.array(z.string().min(1))
    })
  )
})

export type CherryCloudAutoPolicy = z.infer<typeof cherryCloudAutoPolicySchema>

const cherryCloudModelSyncResultSchema = z.strictObject({
  entitledModelIds: z.array(UniqueModelIdSchema),
  freeModelIds: z.array(UniqueModelIdSchema),
  /** The catalog's administrator-selected default when this account can use it; otherwise null. */
  defaultModelId: UniqueModelIdSchema.nullable(),
  /**
   * `agent` lists models for Work; `general` lists models for every other module. The server always
   * grants chat and translate together, so the client has no chat-only or translate-only state.
   */
  availableModelIds: z.strictObject({
    agent: z.array(UniqueModelIdSchema),
    general: z.array(UniqueModelIdSchema)
  }),
  quotaExhaustedModelIds: z.array(UniqueModelIdSchema),
  /** AMD models the account can use only after authorizing AMD; they stay out of the model table until then. */
  amdActivationRequiredModels: z.array(cherryCloudAmdModelSchema),
  /** Standalone models that need only a Cherry AI sign-in; empty once signed in. */
  signInRequiredModels: z.array(cherryCloudPlanModelSchema),
  /** Every model the server lists, usable or not; null when the catalog could not be read. */
  catalogModelIds: z.array(UniqueModelIdSchema).nullable(),
  /** Entitled models the server opens to the API gateway; null when that catalog could not be read, which opens none. */
  gatewayAvailableModelIds: z.array(UniqueModelIdSchema).nullable(),
  /** The enabled Auto policy; null when Auto is off, unsupported or not published for this identity. */
  autoPolicy: cherryCloudAutoPolicySchema.nullable()
})

export type CherryCloudModelSyncResult = z.infer<typeof cherryCloudModelSyncResultSchema>

const cherryCloudSubscriptionPriceSchema = z.looseObject({
  product_name: z.string(),
  currency: z.string(),
  interval: z.string(),
  unit_amount: z.number().int().nonnegative()
})

const cherryCloudPlanSummarySchema = z.looseObject({
  id: z.uuid(),
  display_name: z.string().min(1),
  is_free: z.boolean(),
  default_for_new_accounts: z.boolean(),
  entitlement_duration_days: z.number().int().optional(),
  quota_pool_count: z.number().int().nonnegative(),
  model_count: z.number().int().nonnegative(),
  subscription_price: cherryCloudSubscriptionPriceSchema.optional(),
  purchase_available: z.boolean(),
  /** Catalog entries of the models the plan grants, so the client can show what subscribing unlocks. */
  models: z.array(cherryCloudPlanModelSchema).optional()
})

/** The deployment's plans and the models each grants; readable without a session. */
export const cherryCloudPublicPlanCatalogSchema = z.looseObject({
  measured_at: z.iso.datetime(),
  plans: z.array(
    z.looseObject({
      id: z.uuid(),
      display_name: z.string().min(1),
      is_free: z.boolean(),
      models: z.array(cherryCloudPlanModelSchema),
      subscription_price: cherryCloudSubscriptionPriceSchema.optional()
    })
  )
})

/** `GET /api/v1/amd/desktop/status`: what the signed-in account must do next to use AMD models. */
export const cherryCloudAmdStatusSchema = z.looseObject({
  status: z.string(),
  /** `register`, `login` (link or re-verify), `continue`, `wait`, `contact_support` or `none`. */
  action: z.string(),
  activated: z.boolean(),
  registration_enabled: z.boolean().optional(),
  reference: z.string().optional()
})

export type CherryCloudAmdStatus = z.infer<typeof cherryCloudAmdStatusSchema>

const cherryCloudQuotaWindowSchema = z.looseObject({
  /** `subscription_month` follows the billing period and resets at `period_end`. */
  window_type: z.enum(['rolling', 'calendar_day', 'subscription_month']),
  duration_seconds: z.number().int().positive(),
  limit_units: z.number().int().nonnegative(),
  used_units: z.number().int().nonnegative(),
  active_reserved_units: z.number().int().nonnegative(),
  remaining_units: z.number().int().nonnegative(),
  next_recovery_at: z.iso.datetime().optional(),
  period_start: z.iso.datetime().optional(),
  period_end: z.iso.datetime().optional()
})

const cherryCloudQuotaPoolSchema = z.looseObject({
  allocation_id: z.uuid(),
  display_name: z.string().min(1),
  measurement_kind: z.enum(['money', 'requests']),
  currency: z.enum(['CNY', 'USD']).optional(),
  model_ids: z.array(z.string()),
  windows: z.array(cherryCloudQuotaWindowSchema)
})

const cherryCloudPlanEntitlementSchema = z.looseObject({
  id: z.uuid(),
  source: z.string(),
  plan: cherryCloudPlanSummarySchema,
  state: z.enum(['active', 'upcoming', 'expired', 'disabled']),
  starts_at: z.iso.datetime(),
  expires_at: z.iso.datetime().optional(),
  quota_pools: z.array(cherryCloudQuotaPoolSchema)
})

export const cherryCloudAccountPlansSchema = z.looseObject({
  measured_at: z.iso.datetime(),
  entitlements: z.array(cherryCloudPlanEntitlementSchema),
  available_plans: z.array(cherryCloudPlanSummarySchema)
})

export type CherryCloudAccountPlans = z.infer<typeof cherryCloudAccountPlansSchema>
export type CherryCloudPlanModel = z.infer<typeof cherryCloudPlanModelSchema>
export type CherryCloudPublicPlanCatalog = z.infer<typeof cherryCloudPublicPlanCatalogSchema>

const cherryCloudLoginResultSchema = z.strictObject({
  outcome: z.enum(['signed-in', 'cancelled', 'expired', 'rejected', 'stopped']),
  status: cherryCloudStatusSchema
})
export type CherryCloudLoginResult = z.infer<typeof cherryCloudLoginResultSchema>

function endpointFactSchema<TSchema extends z.ZodType>(value: TSchema) {
  return z.discriminatedUnion('freshness', [
    z.strictObject({ freshness: z.literal('unknown'), error: z.string().nullable() }),
    z.strictObject({ freshness: z.literal('fresh'), value, observedRevision: z.number().int().nonnegative() }),
    z.strictObject({
      freshness: z.literal('stale'),
      value,
      observedRevision: z.number().int().nonnegative(),
      error: z.string().nullable()
    })
  ])
}

export type CherryCloudEndpointFact<T> = z.infer<ReturnType<typeof endpointFactSchema<z.ZodType<T>>>>

export const cherryCloudRefreshReasonSchema = z.enum([
  'initial',
  'focus_refresh',
  'notification',
  'models',
  'quota_refusal'
])
export type CherryCloudRefreshReason = z.infer<typeof cherryCloudRefreshReasonSchema>

export const cherryCloudAccountReceiptSchema = z.strictObject({
  status: cherryCloudStatusSchema,
  reason: cherryCloudRefreshReasonSchema,
  account: z.discriminatedUnion('freshness', [
    z.strictObject({ freshness: z.literal('fresh') }),
    z.strictObject({ freshness: z.enum(['unknown', 'stale']), error: z.string().nullable() })
  ]),
  models: endpointFactSchema(cherryCloudModelSyncResultSchema),
  plans: endpointFactSchema(cherryCloudAccountPlansSchema),
  /**
   * Whether `models.value.autoPolicy` comes from a policy read that started after the latest plans read
   * answered, so a plan change shown in `plans` is reflected in it. False while that read is pending or failed.
   */
  autoPolicyFollowsPlans: z.boolean()
})
export type CherryCloudAccountReceipt = z.infer<typeof cherryCloudAccountReceiptSchema>

const cherryCloudAccountRefreshResultSchema = z.discriminatedUnion('outcome', [
  z.strictObject({ outcome: z.literal('refreshed'), receipt: cherryCloudAccountReceiptSchema }),
  z.strictObject({ outcome: z.literal('failed'), receipt: cherryCloudAccountReceiptSchema }),
  z.strictObject({ outcome: z.enum(['superseded', 'aborted', 'signed-out']), status: cherryCloudStatusSchema })
])
export type CherryCloudAccountRefreshResult = z.infer<typeof cherryCloudAccountRefreshResultSchema>

export const cherryCloudRequestSchemas = {
  'cherry_cloud.status.get': defineRoute({ input: z.void(), output: cherryCloudStatusSchema }),
  'cherry_cloud.account_origin.get': defineRoute({ input: z.void(), output: z.url() }),
  'cherry_cloud.login.start': defineRoute({ input: z.void(), output: cherryCloudLoginResultSchema }),
  'cherry_cloud.subscription.start': defineRoute({ input: z.void(), output: z.void() }),
  'cherry_cloud.amd_entry.open': defineRoute({
    input: z.strictObject({ modelId: z.string().min(1).max(200) }),
    output: z.void()
  }),
  'cherry_cloud.login.cancel': defineRoute({ input: z.void(), output: cherryCloudStatusSchema }),
  /** Copies the pending sign-in link to the clipboard in main; `inactive` when no sign-in is waiting. */
  'cherry_cloud.login.copy_link': defineRoute({
    input: z.void(),
    output: z.strictObject({ outcome: z.enum(['copied', 'inactive']) })
  }),
  'cherry_cloud.login.reopen_browser': defineRoute({
    input: z.void(),
    output: z.strictObject({ outcome: z.enum(['opened', 'failed', 'inactive']) })
  }),
  'cherry_cloud.session.revoke': defineRoute({ input: z.void(), output: cherryCloudStatusSchema }),
  'cherry_cloud.models.sync': defineRoute({
    input: z.void(),
    output: cherryCloudModelSyncResultSchema
  }),
  'cherry_cloud.account.get': defineRoute({ input: z.void(), output: cherryCloudAccountReceiptSchema }),
  'cherry_cloud.account.refresh': defineRoute({
    input: z.strictObject({ scopeId: z.string(), reason: z.enum(['initial', 'focus_refresh']) }),
    output: cherryCloudAccountRefreshResultSchema
  }),
  'cherry_cloud.account_portal.open': defineRoute({
    input: z.strictObject({ scopeId: z.string() }),
    output: z.strictObject({ outcome: z.enum(['opened', 'superseded']) })
  }),
  'cherry_cloud.public_plans.get': defineRoute({ input: z.void(), output: cherryCloudPublicPlanCatalogSchema }),
  'cherry_cloud.amd_status.get': defineRoute({ input: z.void(), output: cherryCloudAmdStatusSchema.nullable() }),
  'cherry_cloud.notifications.active.get': defineRoute({ input: z.void(), output: z.boolean() }),
  /** Moves defaults, assistants and built-in Agents the user has not configured to this model; resolves whether any changed. */
  'cherry_cloud.default_model.adopt': defineRoute({
    input: z.strictObject({ modelId: UniqueModelIdSchema }),
    output: z.boolean()
  })
}

export type CherryCloudEventSchemas = {
  'cherry_cloud.status_changed': CherryCloudStatus
  'cherry_cloud.account_changed': CherryCloudAccountReceipt
}
