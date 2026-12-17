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
  CherryCloudModelSyncResult,
  CherryCloudStatus
} from '@shared/ipc/schemas/cherryCloud'

import { useCherryCloudSubscriptionReminder } from '../useCherryCloudSubscriptionReminder'

const request = vi.mocked(window.api.ipcApi.request)
let status: CherryCloudStatus
let plans: CherryCloudAccountPlans
let syncedModels: CherryCloudModelSyncResult | null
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
const planModel = (id: string, features: Array<'agent' | 'chat' | 'translate'> = ['chat', 'translate']) => ({
  id,
  display_name: id,
  available_features: features
})
const paid = (
  planName: string,
  models?: ReturnType<typeof planModel>[],
  quotaPools: CherryCloudAccountPlans['entitlements'][number]['quota_pools'] = []
): CherryCloudAccountPlans => ({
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
        purchase_available: true,
        ...(models && { models })
      },
      state: 'active',
      starts_at: '2026-10-27T00:00:00Z',
      quota_pools: quotaPools
    }
  ]
})

const listeners = new Set<(receipt: CherryCloudAccountReceipt) => void>()
let revision = 0
function modelSync(general: UniqueModelId[]): CherryCloudModelSyncResult {
  return {
    entitledModelIds: [],
    freeModelIds: [],
    defaultModelId: null,
    availableModelIds: { agent: [], general },
    quotaExhaustedModelIds: [],
    amdActivationRequiredModels: [],
    signInRequiredModels: [],
    catalogModelIds: []
  }
}

function receipt(reason: 'initial' | 'focus_refresh' | 'notification', fresh = true) {
  const next = ++revision
  return {
    status: { ...status, revision: next },
    reason,
    account: { freshness: 'fresh' as const },
    models: syncedModels
      ? { freshness: 'fresh' as const, value: syncedModels, observedRevision: next }
      : defaultModelId
        ? {
            freshness: 'fresh' as const,
            observedRevision: next,
            value: {
              ...modelSync([defaultModelId]),
              entitledModelIds: [defaultModelId],
              defaultModelId,
              availableModelIds: { agent: [defaultModelId], general: [defaultModelId] },
              catalogModelIds: [defaultModelId]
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
  syncedModels = null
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
  it('opens the activation guide for the plan chat models already synced, instead of the toast', async () => {
    syncedModels = modelSync([
      'cherryai-subscription::chat-a',
      'cherryai-subscription::agent-only',
      'cherryai-subscription::chat-b'
    ])
    const { result } = renderHook(() => useCherryCloudSubscriptionReminder(), { wrapper })
    await waitFor(() =>
      expect(request.mock.calls.some(([route]) => route === 'cherry_cloud.account.refresh')).toBe(true)
    )
    await act(async () => Promise.resolve())
    plans = paid('Plus', [
      planModel('chat-b'),
      planModel('agent-only', ['agent']),
      planModel('not-synced'),
      planModel('chat-a')
    ])
    await returnFromBrowser()

    await waitFor(() =>
      expect(result.current.activation).toEqual({
        modelIds: ['cherryai-subscription::chat-b', 'cherryai-subscription::chat-a'],
        expiresAt: null
      })
    )
    expect(toast.success).not.toHaveBeenCalled()
    act(() => result.current.dismiss())
    expect(result.current.activation).toBeNull()
  })
  it('dates a monthly subscription without expires_at by the end of its current billing period', async () => {
    syncedModels = modelSync(['cherryai-subscription::chat-a'])
    const { result } = renderHook(() => useCherryCloudSubscriptionReminder(), { wrapper })
    await waitFor(() =>
      expect(request.mock.calls.some(([route]) => route === 'cherry_cloud.account.refresh')).toBe(true)
    )
    await act(async () => Promise.resolve())
    plans = paid(
      'Plus',
      [planModel('chat-a')],
      [
        {
          allocation_id: '33333333-3333-4333-8333-333333333333',
          display_name: 'Plus',
          measurement_kind: 'requests',
          model_ids: ['chat-a'],
          windows: [
            {
              window_type: 'subscription_month',
              duration_seconds: 2_678_400,
              limit_units: 100,
              used_units: 0,
              active_reserved_units: 0,
              remaining_units: 100,
              period_start: '2026-11-13T08:00:00Z',
              period_end: '2026-12-13T08:00:00Z'
            }
          ]
        }
      ]
    )
    await returnFromBrowser()

    await waitFor(() => expect(result.current.activation?.expiresAt).toBe('2026-12-13T08:00:00Z'))
  })
  it('keeps the toast when none of the plan models are synced locally', async () => {
    syncedModels = modelSync(['cherryai-subscription::other'])
    const { result } = renderHook(() => useCherryCloudSubscriptionReminder(), { wrapper })
    await waitFor(() =>
      expect(request.mock.calls.some(([route]) => route === 'cherry_cloud.account.refresh')).toBe(true)
    )
    await act(async () => Promise.resolve())
    plans = paid('Plus', [planModel('chat-a')])
    await returnFromBrowser()

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Plus 已生效'))
    expect(result.current.activation).toBeNull()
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
  it('leaves a China-edition activation to the notification center while its stream is live', async () => {
    syncedModels = modelSync(['cherryai-subscription::chat-a'])
    const edition = (globalThis as { __APP_EDITION__?: string }).__APP_EDITION__
    vi.stubGlobal('__APP_EDITION__', 'cn')
    const fallback = request.getMockImplementation()!
    request.mockImplementation(async (route, input) =>
      route === 'cherry_cloud.notifications.active.get' ? { ok: true, data: true } : fallback(route, input)
    )
    try {
      const { result } = renderHook(() => useCherryCloudSubscriptionReminder(), { wrapper })
      await waitFor(() =>
        expect(request.mock.calls.some(([route]) => route === 'cherry_cloud.account.refresh')).toBe(true)
      )
      await act(async () => Promise.resolve())
      plans = paid('Plus', [planModel('chat-a')])
      act(() => {
        const next = receipt('notification')
        listeners.forEach((listener) => listener(next))
      })
      await waitFor(() =>
        expect(request.mock.calls.some(([route]) => route === 'cherry_cloud.notifications.active.get')).toBe(true)
      )
      await act(async () => Promise.resolve())
      expect(toast.success).not.toHaveBeenCalled()
      expect(result.current.activation).toBeNull()
    } finally {
      vi.stubGlobal('__APP_EDITION__', edition)
    }
  })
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
  async function activateWithAdoption(adopted: boolean, name = 'Auto Router') {
    const fallback = request.getMockImplementation()!
    request.mockImplementation(async (route, input) =>
      route === 'cherry_cloud.default_model.adopt' ? { ok: true, data: adopted } : fallback(route, input)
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
      await act(async () => {
        lookup.resolve({ name: 'Auto Router' })
        await lookup.promise
      })

      if (remaining) expect(toast.info).toHaveBeenCalledWith('默认模型已切换为 Auto Router')
      else expect(toast.info).not.toHaveBeenCalled()
      expect(mockPreferenceState.get('chat.default_model_id')).toBe('openai::gpt-4o-mini')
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
