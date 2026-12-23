import { mockCacheService } from '@test-mocks/renderer/CacheService'
import { mockPreferenceState } from '@test-mocks/renderer/PreferenceService'
import { act, renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { SWRConfig } from 'swr'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { toast } from '@renderer/services/toast'
import { CHERRY_CLOUD_AUTO_MODEL_ID } from '@shared/data/presets/cherryai'
import type { UniqueModelId } from '@shared/data/types/model'
import type {
  CherryCloudAccountPlans,
  CherryCloudAccountReceipt,
  CherryCloudAutoPolicy,
  CherryCloudStatus
} from '@shared/ipc/schemas/cherryCloud'

import { useCherryCloudSubscriptionReminder } from '../useCherryCloudSubscriptionReminder'

const request = vi.mocked(window.api.ipcApi.request)
let status: CherryCloudStatus
let plans: CherryCloudAccountPlans
/** The Cloud model fact a receipt carries; null leaves it unknown. */
let cloudModels: { autoPolicy: CherryCloudAutoPolicy | null; general: UniqueModelId[] } | null
/** Whether the receipt's policy was read with or after its plans. */
let policyFollowsPlans: boolean

const PLAN_ID = '22222222-2222-4222-8222-222222222222'
const FREE_DEFAULT_ID: UniqueModelId = 'cherryai-subscription::free-chat'
const autoPolicy = (version: string, isDefault = true): CherryCloudAutoPolicy => ({
  version,
  policyHash: version,
  autoModel: {
    displayName: 'auto',
    description: null,
    isDefault,
    isFree: false,
    capabilities: [],
    contextWindow: 128_000,
    maxOutputTokens: 8_192,
    availableFeatures: ['chat']
  },
  defaultProfile: 'chat',
  stickiness: { mode: 'upgrade_only', resetOnRevisionChange: false },
  fallback: { maxAttempts: 3, retryOnErrors: [] },
  profiles: {}
})

const signedIn = (accountId: string): CherryCloudStatus => ({
  phase: 'signed-in',
  accountId,
  displayName: null,
  scopeId: accountId,
  revision: 0
})
const unpaid = (): CherryCloudAccountPlans => ({
  measured_at: '2026-10-27T00:00:00Z',
  entitlements: [],
  available_plans: []
})
const paid = (planName: string): CherryCloudAccountPlans => ({
  ...unpaid(),
  entitlements: [
    {
      id: '11111111-1111-4111-8111-111111111111',
      source: 'stripe',
      plan: {
        id: PLAN_ID,
        display_name: planName,
        is_free: false,
        default_for_new_accounts: false,
        quota_pool_count: 1,
        model_count: 3,
        purchase_available: true
      },
      state: 'active',
      starts_at: '2026-10-27T00:00:00Z',
      quota_pools: []
    }
  ]
})

const listeners = new Set<(receipt: CherryCloudAccountReceipt) => void>()
let revision = 0
function receipt(reason: 'initial' | 'focus_refresh' | 'notification', fresh = true) {
  const next = ++revision
  return {
    status: { ...status, revision: next },
    reason,
    account: { freshness: 'fresh' as const },
    models: cloudModels
      ? {
          freshness: 'fresh' as const,
          observedRevision: next,
          value: {
            entitledModelIds: [FREE_DEFAULT_ID],
            freeModelIds: [FREE_DEFAULT_ID],
            defaultModelId: FREE_DEFAULT_ID,
            availableModelIds: { agent: [FREE_DEFAULT_ID], general: cloudModels.general },
            quotaExhaustedModelIds: [],
            amdActivationRequiredModels: [],
            signInRequiredModels: [],
            catalogModelIds: [FREE_DEFAULT_ID],
            gatewayAvailableModelIds: [FREE_DEFAULT_ID],
            autoPolicy: cloudModels.autoPolicy
          }
        }
      : { freshness: 'unknown' as const, error: null },
    plans: fresh
      ? { freshness: 'fresh' as const, value: plans, observedRevision: next }
      : { freshness: 'unknown' as const, error: null },
    autoPolicyFollowsPlans: policyFollowsPlans
  }
}
const wrapper = ({ children }: { children: ReactNode }) => (
  <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>{children}</SWRConfig>
)
async function returnFromBrowser() {
  await act(async () => {
    window.dispatchEvent(new Event('focus'))
  })
}
beforeEach(() => {
  vi.clearAllMocks()
  listeners.clear()
  revision = 0
  status = signedIn('account-1')
  plans = unpaid()
  cloudModels = null
  policyFollowsPlans = false
  mockCacheService._resetMockState()
  mockPreferenceState.set('chat.default_model_id', 'cherryai::qwen')
  mockPreferenceState.set('feature.translate.model_id', null)
  mockPreferenceState.set('feature.quick_assistant.model_id', null)
  vi.mocked(window.api.ipcApi.on).mockImplementation((event, listener) => {
    if (event === 'cherry_cloud.account_changed') listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  })
  request.mockImplementation(async (route, input) => {
    if (route === 'cherry_cloud.account.get') return { ok: true, data: receipt('initial', false) }
    if (route === 'cherry_cloud.account.refresh') {
      const reason =
        input && typeof input === 'object' && 'reason' in input && input.reason === 'focus_refresh'
          ? 'focus_refresh'
          : 'initial'
      return { ok: true, data: { outcome: 'refreshed', receipt: receipt(reason) } }
    }
    return { ok: true, data: undefined }
  })
})

describe('useCherryCloudSubscriptionReminder', () => {
  it('quietly establishes its first plans baseline and announces one subsequent activation', async () => {
    renderHook(() => useCherryCloudSubscriptionReminder(), { wrapper })
    await waitFor(() =>
      expect(request.mock.calls.some(([route]) => route === 'cherry_cloud.account.refresh')).toBe(true)
    )
    await act(async () => Promise.resolve())
    expect(toast.success).not.toHaveBeenCalled()
    plans = paid('Plus')
    await returnFromBrowser()
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Plus 已生效'))
    await returnFromBrowser()
    expect(toast.success).toHaveBeenCalledOnce()
  })
  it('announces a newly active plan delivered by a notification receipt', async () => {
    renderHook(() => useCherryCloudSubscriptionReminder(), { wrapper })
    await waitFor(() =>
      expect(request.mock.calls.some(([route]) => route === 'cherry_cloud.account.refresh')).toBe(true)
    )
    await act(async () => Promise.resolve())
    plans = paid('Plus')
    act(() => {
      const next = receipt('notification')
      listeners.forEach((listener) => listener(next))
    })
    await waitFor(() => expect(toast.success).toHaveBeenCalledOnce())
  })
  it.each([false, true])(
    'suppresses activation after its stream handles it or the account signs out (%s)',
    async (signOut) => {
      const edition = (globalThis as { __APP_EDITION__?: string }).__APP_EDITION__
      vi.stubGlobal('__APP_EDITION__', 'cn')
      const stream = Promise.withResolvers<boolean>()
      const fallback = request.getMockImplementation()!
      request.mockImplementation(async (route, input) =>
        route === 'cherry_cloud.notifications.active.get'
          ? { ok: true, data: await stream.promise }
          : fallback(route, input)
      )
      try {
        renderHook(() => useCherryCloudSubscriptionReminder(), { wrapper })
        await waitFor(() =>
          expect(request.mock.calls.some(([route]) => route === 'cherry_cloud.account.refresh')).toBe(true)
        )
        await act(async () => Promise.resolve())
        plans = paid('Plus')
        act(() => {
          const next = receipt('notification')
          listeners.forEach((listener) => listener(next))
        })
        await waitFor(() =>
          expect(request.mock.calls.some(([route]) => route === 'cherry_cloud.notifications.active.get')).toBe(true)
        )
        if (signOut) {
          status = { phase: 'signed-out', accountId: null, displayName: null, scopeId: 'out', revision: ++revision }
          act(() => {
            const next = receipt('initial', false)
            listeners.forEach((listener) => listener(next))
          })
        }
        await act(async () => {
          stream.resolve(!signOut)
          await stream.promise
        })
        expect(toast.success).not.toHaveBeenCalled()
      } finally {
        vi.stubGlobal('__APP_EDITION__', edition)
      }
    }
  )
  it('keeps a paid login and same-account relogin quiet', async () => {
    plans = paid('Plus')
    renderHook(() => useCherryCloudSubscriptionReminder(), { wrapper })
    await waitFor(() =>
      expect(request.mock.calls.some(([route]) => route === 'cherry_cloud.account.refresh')).toBe(true)
    )
    await act(async () => Promise.resolve())
    status = { phase: 'signed-out', accountId: null, displayName: null, scopeId: 'out', revision: ++revision }
    act(() => {
      const next = receipt('initial', false)
      listeners.forEach((listener) => listener(next))
    })
    status = { ...signedIn('account-1'), scopeId: 'relogin' }
    act(() => {
      const next = receipt('initial', false)
      listeners.forEach((listener) => listener(next))
    })
    await act(async () => Promise.resolve())
    expect(toast.success).not.toHaveBeenCalled()
  })
  const offered = (autoPolicy: CherryCloudAutoPolicy | null) => ({
    autoPolicy,
    general: [FREE_DEFAULT_ID, CHERRY_CLOUD_AUTO_MODEL_ID]
  })
  const autoAdoption = ['cherry_cloud.default_model.adopt', { modelId: CHERRY_CLOUD_AUTO_MODEL_ID }]
  const adoptions = () => request.mock.calls.filter(([route]) => route === 'cherry_cloud.default_model.adopt')
  function publish() {
    act(() => {
      const next = receipt('notification')
      listeners.forEach((listener) => listener(next))
    })
  }
  /** Establishes an unpaid baseline, then activates Plus with the Cloud models the activation receipt carries. */
  async function activate(models: typeof cloudModels, followsPlans: boolean) {
    const rendered = renderHook(() => useCherryCloudSubscriptionReminder(), { wrapper })
    await waitFor(() =>
      expect(request.mock.calls.some(([route]) => route === 'cherry_cloud.account.refresh')).toBe(true)
    )
    await act(async () => Promise.resolve())
    cloudModels = models
    policyFollowsPlans = followsPlans
    plans = paid('Plus')
    await returnFromBrowser()
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Plus 已生效'))
    return rendered
  }
  it.each(['global//2', `plan/${PLAN_ID}/4`])(
    'silently adopts Auto when the policy read after the activation makes it the default (%s)',
    async (version) => {
      await activate(offered(autoPolicy(version)), true)
      await waitFor(() => expect(adoptions()).toEqual([autoAdoption]))
      publish()
      await returnFromBrowser()
      expect(adoptions()).toHaveLength(1)
      expect(toast.info).not.toHaveBeenCalled()
      expect(toast.success).toHaveBeenCalledOnce()
    }
  )
  it.each([
    ['the policy is disabled', offered(null)],
    ['Auto is not the default', offered(autoPolicy('global//2', false))],
    ['Auto is not offered', { autoPolicy: autoPolicy('global//2'), general: [FREE_DEFAULT_ID] }]
  ])('adopts nothing, not even the catalog default, and stops waiting when %s', async (_, models) => {
    await activate(models, true)
    cloudModels = offered(autoPolicy('global//3'))
    publish()
    await act(async () => Promise.resolve())
    expect(adoptions()).toEqual([])
    expect(toast.info).not.toHaveBeenCalled()
  })
  it('ignores a policy read before the activation and decides once on the next read', async () => {
    await activate(offered(autoPolicy('global//2')), false)
    publish()
    await act(async () => Promise.resolve())
    expect(adoptions()).toEqual([])
    policyFollowsPlans = true
    publish()
    await waitFor(() => expect(adoptions()).toEqual([autoAdoption]))
    publish()
    await returnFromBrowser()
    expect(adoptions()).toHaveLength(1)
  })
  it('keeps waiting for the policy across a remount', async () => {
    const { unmount } = await activate(offered(autoPolicy('global//2')), false)
    unmount()
    policyFollowsPlans = true
    renderHook(() => useCherryCloudSubscriptionReminder(), { wrapper })
    await waitFor(() => expect(adoptions()).toEqual([autoAdoption]))
  })
  it('keeps waiting when a restored session first reads as signed out', async () => {
    mockCacheService.setPersist('feature.cherry_cloud.pending_auto_default', {
      accountId: 'account-1',
      defaultModelIds: ['cherryai::qwen', null, null]
    })
    status = { phase: 'signed-out', accountId: null, displayName: null, scopeId: 'boot', revision: 0 }
    renderHook(() => useCherryCloudSubscriptionReminder(), { wrapper })
    await act(async () => Promise.resolve())
    status = signedIn('account-1')
    cloudModels = offered(autoPolicy('global//2'))
    policyFollowsPlans = true
    publish()
    await waitFor(() => expect(adoptions()).toEqual([autoAdoption]))
  })
  it.each(['chat.default_model_id', 'feature.translate.model_id', 'feature.quick_assistant.model_id'] as const)(
    'keeps a default the user picked while the policy was pending (%s)',
    async (key) => {
      await activate(offered(autoPolicy('global//2')), false)
      mockPreferenceState.set(key, 'cherryai-subscription::glm-flash')
      policyFollowsPlans = true
      publish()
      await act(async () => Promise.resolve())
      expect(adoptions()).toEqual([])
      expect(mockCacheService.getPersist('feature.cherry_cloud.pending_auto_default')).toBeNull()
    }
  )
  it.each(['a sign-out', 'an account change'] as const)('drops a pending Auto decision after %s', async (change) => {
    await activate(offered(null), false)
    status =
      change === 'a sign-out'
        ? { phase: 'signed-out', accountId: null, displayName: null, scopeId: 'out', revision: ++revision }
        : signedIn('account-2')
    publish()
    status = change === 'a sign-out' ? { ...signedIn('account-1'), scopeId: 'relogin' } : signedIn('account-2')
    cloudModels = offered(autoPolicy('global//2'))
    policyFollowsPlans = true
    publish()
    await act(async () => Promise.resolve())
    expect(adoptions()).toEqual([])
    expect(mockCacheService.getPersist('feature.cherry_cloud.pending_auto_default')).toBeNull()
  })
  it('leaves defaults alone when the account was already paid at sign-in', async () => {
    cloudModels = offered(autoPolicy('global//2'))
    policyFollowsPlans = true
    plans = paid('Plus')
    renderHook(() => useCherryCloudSubscriptionReminder(), { wrapper })
    await waitFor(() =>
      expect(request.mock.calls.some(([route]) => route === 'cherry_cloud.account.refresh')).toBe(true)
    )
    await returnFromBrowser()
    await act(async () => Promise.resolve())
    expect(adoptions()).toEqual([])
    expect(toast.info).not.toHaveBeenCalled()
  })
})
