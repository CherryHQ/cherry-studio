import { mockPreferenceState } from '@test-mocks/renderer/PreferenceService'
import { act, renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { SWRConfig } from 'swr'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { toast } from '@renderer/services/toast'
import type { UniqueModelId } from '@shared/data/types/model'
import type {
  CherryCloudAccountPlans,
  CherryCloudAccountReceipt,
  CherryCloudStatus
} from '@shared/ipc/schemas/cherryCloud'

import { useCherryCloudSubscriptionReminder } from '../useCherryCloudSubscriptionReminder'

const request = vi.mocked(window.api.ipcApi.request)
let status: CherryCloudStatus
let plans: CherryCloudAccountPlans
let defaultModelId: UniqueModelId | null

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
        id: '22222222-2222-4222-8222-222222222222',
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
    models: defaultModelId
      ? {
          freshness: 'fresh' as const,
          observedRevision: next,
          value: {
            entitledModelIds: [defaultModelId],
            freeModelIds: [],
            defaultModelId,
            availableModelIds: { agent: [defaultModelId], general: [defaultModelId] },
            quotaExhaustedModelIds: [],
            amdActivationRequiredModels: [],
            signInRequiredModels: [],
            catalogModelIds: [defaultModelId],
            gatewayAvailableModelIds: [defaultModelId]
          }
        }
      : { freshness: 'unknown' as const, error: null },
    plans: fresh
      ? { freshness: 'fresh' as const, value: plans, observedRevision: next }
      : { freshness: 'unknown' as const, error: null }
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
  defaultModelId = null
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
  it('does not adopt for a paid session that was already signed in when the window opened', async () => {
    defaultModelId = 'cherryai-subscription::auto'
    plans = paid('Plus')
    renderHook(() => useCherryCloudSubscriptionReminder(), { wrapper })
    await waitFor(() =>
      expect(request.mock.calls.some(([route]) => route === 'cherry_cloud.account.refresh')).toBe(true)
    )
    await returnFromBrowser()
    await act(async () => Promise.resolve())
    expect(request.mock.calls.some(([route]) => route === 'cherry_cloud.default_model.adopt')).toBe(false)
    expect(toast.info).not.toHaveBeenCalled()
  })
})

describe('useCherryCloudSubscriptionReminder sign-in default model', () => {
  const AUTO: UniqueModelId = 'cherryai-subscription::auto'
  const adoptCalls = () => request.mock.calls.filter(([route]) => route === 'cherry_cloud.default_model.adopt')
  const emit = (next: CherryCloudAccountReceipt) =>
    act(() => {
      listeners.forEach((listener) => listener(next))
    })
  // Main resets model facts at sign-in, so the signed-in receipt carries none until the first sync.
  const withoutModels = (next: CherryCloudAccountReceipt): CherryCloudAccountReceipt => ({
    ...next,
    models: { freshness: 'unknown', error: null }
  })

  beforeEach(() => {
    status = { phase: 'signed-out', accountId: null, displayName: null, scopeId: 'out', revision: 0 }
    const fallback = request.getMockImplementation()!
    request.mockImplementation(async (route, input) =>
      route === 'cherry_cloud.default_model.adopt' ? { ok: true, data: true } : fallback(route, input)
    )
  })

  async function mountSignedOut() {
    renderHook(() => useCherryCloudSubscriptionReminder(), { wrapper })
    await waitFor(() => expect(request.mock.calls.some(([route]) => route === 'cherry_cloud.account.get')).toBe(true))
    await act(async () => Promise.resolve())
  }
  async function signIn(scopeId = 'login-1', authorize = true) {
    if (authorize) {
      status = { phase: 'authorizing', accountId: null, displayName: null, scopeId: 'out', revision: 0 }
      emit(withoutModels(receipt('initial', false)))
    }
    status = { ...signedIn('account-1'), scopeId }
    emit(withoutModels(receipt('initial', false)))
    await waitFor(() =>
      expect(request.mock.calls.some(([route]) => route === 'cherry_cloud.account.refresh')).toBe(true)
    )
    await act(async () => Promise.resolve())
  }

  it('silently adopts the catalog default once the first fresh models arrive after a sign-in', async () => {
    defaultModelId = AUTO
    await mountSignedOut()
    expect(adoptCalls()).toHaveLength(0)

    await signIn()

    await waitFor(() => expect(adoptCalls()).toEqual([['cherry_cloud.default_model.adopt', { modelId: AUTO }]]))
    await returnFromBrowser()
    await act(async () => Promise.resolve())
    expect(adoptCalls()).toHaveLength(1)
    expect(toast.info).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('silently adopts once when a paid account signs in', async () => {
    defaultModelId = AUTO
    plans = paid('Plus')
    await mountSignedOut()

    await signIn()

    await waitFor(() => expect(adoptCalls()).toEqual([['cherry_cloud.default_model.adopt', { modelId: AUTO }]]))
    await returnFromBrowser()
    await act(async () => Promise.resolve())
    expect(adoptCalls()).toHaveLength(1)
    expect(toast.info).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('keeps a default the user changed while the sign-in waited for fresh models', async () => {
    mockPreferenceState.set('chat.default_model_id', 'cherryai::qwen')
    await mountSignedOut()
    await signIn()
    mockPreferenceState.set('chat.default_model_id', 'cherryai-subscription::glm-flash')
    defaultModelId = AUTO
    await returnFromBrowser()
    await act(async () => Promise.resolve())

    expect(request.mock.calls.filter(([route]) => route === 'cherry_cloud.account.refresh').length).toBeGreaterThan(1)
    expect(adoptCalls()).toHaveLength(0)
  })

  it('does not adopt when the user signs out before the first fresh models arrive', async () => {
    await mountSignedOut()
    await signIn()
    status = { phase: 'signed-out', accountId: null, displayName: null, scopeId: 'out', revision: 0 }
    emit(withoutModels(receipt('initial', false)))
    // A late fresh receipt for the abandoned sign-in scope.
    defaultModelId = AUTO
    status = { ...signedIn('account-1'), scopeId: 'login-1' }
    emit(receipt('notification'))
    await act(async () => Promise.resolve())

    expect(adoptCalls()).toHaveLength(0)
  })

  it('does not adopt for a session restored after the window first saw it signed out', async () => {
    defaultModelId = AUTO
    await mountSignedOut()
    await signIn('restored', false)
    await returnFromBrowser()
    await act(async () => Promise.resolve())
    expect(adoptCalls()).toHaveLength(0)
  })

  it('skips the sign-in when its first fresh models report no default', async () => {
    await mountSignedOut()
    await signIn()
    emit({
      ...receipt('notification'),
      models: {
        freshness: 'fresh',
        observedRevision: revision,
        value: {
          entitledModelIds: [],
          freeModelIds: [],
          defaultModelId: null,
          availableModelIds: { agent: [], general: [] },
          quotaExhaustedModelIds: [],
          amdActivationRequiredModels: [],
          signInRequiredModels: [],
          catalogModelIds: [],
          gatewayAvailableModelIds: []
        }
      }
    })
    defaultModelId = AUTO
    await returnFromBrowser()
    await act(async () => Promise.resolve())
    expect(adoptCalls()).toHaveLength(0)
  })

  it('adopts once, silently, when the first fresh receipt after a sign-in also activates a plan', async () => {
    await mountSignedOut()
    await signIn()
    defaultModelId = AUTO
    plans = paid('Plus')
    emit(receipt('notification'))

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Plus 已生效'))
    expect(adoptCalls()).toEqual([['cherry_cloud.default_model.adopt', { modelId: AUTO }]])
    expect(toast.info).not.toHaveBeenCalled()
  })

  it('keeps defaults and shows only the plan notice when a plan activates without a sign-in', async () => {
    status = signedIn('account-1')
    renderHook(() => useCherryCloudSubscriptionReminder(), { wrapper })
    await waitFor(() =>
      expect(request.mock.calls.some(([route]) => route === 'cherry_cloud.account.refresh')).toBe(true)
    )
    await act(async () => Promise.resolve())
    defaultModelId = AUTO
    plans = paid('Plus')
    await returnFromBrowser()

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Plus 已生效'))
    expect(adoptCalls()).toHaveLength(0)
    expect(toast.info).not.toHaveBeenCalled()
  })
})
