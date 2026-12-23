import { mockPreferenceState } from '@test-mocks/renderer/PreferenceService'
import { act, renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { SWRConfig } from 'swr'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { dataApiService } from '@data/DataApiService'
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
  async function activateWithAdoption(adopted: boolean, name = 'Auto Router', adoption?: Promise<boolean>) {
    const fallback = request.getMockImplementation()!
    request.mockImplementation(async (route, input) =>
      route === 'cherry_cloud.default_model.adopt'
        ? { ok: true, data: adoption ? await adoption : adopted }
        : fallback(route, input)
    )
    vi.mocked(dataApiService.get).mockImplementation(async (path: string) =>
      path === '/models/cherryai-subscription::auto' ? { name } : undefined
    )
    renderHook(() => useCherryCloudSubscriptionReminder(), { wrapper })
    await waitFor(() =>
      expect(request.mock.calls.some(([route]) => route === 'cherry_cloud.account.refresh')).toBe(true)
    )
    await act(async () => Promise.resolve())
    defaultModelId = 'cherryai-subscription::auto'
    mockPreferenceState.set('chat.default_model_id', adopted ? defaultModelId : null)
    mockPreferenceState.set('feature.translate.model_id', adopted ? defaultModelId : null)
    mockPreferenceState.set('feature.quick_assistant.model_id', null)
    plans = paid('Plus')
    await returnFromBrowser()
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Plus 已生效'))
    expect(request).toHaveBeenCalledWith('cherry_cloud.default_model.adopt', { modelId: 'cherryai-subscription::auto' })
  }
  it('names the adopted model when main reports that a default changed', async () => {
    await activateWithAdoption(true)
    await waitFor(() => expect(toast.info).toHaveBeenCalledWith('默认模型已切换为 Auto Router'))
  })
  it.each(['', '   '])('names the adopted model by ID when its display name is %j', async (name) => {
    await activateWithAdoption(true, name)
    await waitFor(() => expect(toast.info).toHaveBeenCalledWith('默认模型已切换为 auto'))
  })
  it('shows no model notice when main reports that no default changed', async () => {
    await activateWithAdoption(false)
    await act(async () => Promise.resolve())
    expect(toast.info).not.toHaveBeenCalled()
  })
  it.each([null, 'feature.translate.model_id', 'feature.quick_assistant.model_id'] as const)(
    'checks defaults again after a delayed model lookup (remaining cloud default: %s)',
    async (remaining) => {
      const lookup = Promise.withResolvers<{ name: string }>()
      vi.mocked(dataApiService.get).mockImplementationOnce(() => lookup.promise)
      await activateWithAdoption(true)
      expect(dataApiService.get).toHaveBeenCalledWith('/models/cherryai-subscription::auto')
      mockPreferenceState.set('chat.default_model_id', 'openai::gpt-4o-mini')
      mockPreferenceState.set('feature.translate.model_id', 'openai::gpt-4o-mini')
      if (remaining) mockPreferenceState.set(remaining, defaultModelId)
      await returnFromBrowser()
      await act(async () => {
        lookup.resolve({ name: 'Auto Router' })
        await lookup.promise
      })

      if (remaining) expect(toast.info).toHaveBeenCalledWith('默认模型已切换为 Auto Router')
      else expect(toast.info).not.toHaveBeenCalled()
      expect(mockPreferenceState.get('chat.default_model_id')).toBe('openai::gpt-4o-mini')
    }
  )
  it.each(['adoption', 'lookup'] as const)(
    'discards a previous account notice after sign-out during %s',
    async (stage) => {
      const adoption = Promise.withResolvers<boolean>()
      const lookup = Promise.withResolvers<{ name: string }>()
      if (stage === 'lookup') vi.mocked(dataApiService.get).mockImplementationOnce(() => lookup.promise)
      await activateWithAdoption(true, 'Auto Router', stage === 'adoption' ? adoption.promise : undefined)
      status = { phase: 'signed-out', accountId: null, displayName: null, scopeId: 'out', revision: ++revision }
      act(() => {
        const next = receipt('initial', false)
        listeners.forEach((listener) => listener(next))
      })
      await act(async () => {
        adoption.resolve(true)
        lookup.resolve({ name: 'Auto Router' })
        await Promise.all([adoption.promise, lookup.promise])
      })
      expect(toast.info).not.toHaveBeenCalled()
    }
  )
  it('leaves defaults alone when the account was already paid at sign-in', async () => {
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
    vi.mocked(dataApiService.get).mockResolvedValue({ name: 'Auto Router' })
    mockPreferenceState.set('chat.default_model_id', AUTO)
    mockPreferenceState.set('feature.translate.model_id', AUTO)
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

  it('does not adopt for a session that was already signed in when the window opened', async () => {
    defaultModelId = AUTO
    status = signedIn('account-1')
    renderHook(() => useCherryCloudSubscriptionReminder(), { wrapper })
    await waitFor(() =>
      expect(request.mock.calls.some(([route]) => route === 'cherry_cloud.account.refresh')).toBe(true)
    )
    await returnFromBrowser()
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

  it('leaves a plan activation on the same receipt to the plan path and its notice', async () => {
    await mountSignedOut()
    await signIn()
    defaultModelId = AUTO
    plans = paid('Plus')
    emit(receipt('notification'))

    await waitFor(() => expect(toast.info).toHaveBeenCalledWith('默认模型已切换为 Auto Router'))
    expect(adoptCalls()).toHaveLength(1)
    expect(toast.info).toHaveBeenCalledOnce()
  })
})
