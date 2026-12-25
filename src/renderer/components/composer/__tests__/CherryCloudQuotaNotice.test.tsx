import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { SWRConfig } from 'swr'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useCherryCloudQuotaExhaustion } from '@renderer/hooks/useCherryCloudQuotaExhaustion'
import { CHERRY_CLOUD_PROVIDER_ID } from '@shared/data/presets/cherryai'
import { createUniqueModelId, type Model } from '@shared/data/types/model'
import type { CherryCloudAccountReceipt } from '@shared/ipc/schemas/cherryCloud'

import { CherryCloudQuotaNotice } from '../CherryCloudQuotaNotice'

const { execute, openSettingsTab, startCherryCloudSubscription } = vi.hoisted(() => ({
  execute: vi.fn(),
  openSettingsTab: vi.fn(),
  startCherryCloudSubscription: vi.fn()
}))

vi.mock('@renderer/hooks/command', () => ({ useCommandRuntime: () => ({ execute }) }))
vi.mock('@renderer/services/mainWindowNavigation', () => ({ openSettingsTab }))
vi.mock('@renderer/services/cherryCloudSubscription', () => ({ startCherryCloudSubscription }))

const request = vi.mocked(window.api.ipcApi.request)
beforeEach(() => {
  vi.clearAllMocks()
})

describe('CherryCloudQuotaNotice', () => {
  describe('for the server default free model main reports exhausted', () => {
    const modelId = createUniqueModelId(CHERRY_CLOUD_PROVIDER_ID, 'free-default')
    const models = {
      entitledModelIds: [modelId],
      freeModelIds: [modelId],
      defaultModelId: modelId,
      availableModelIds: { agent: [modelId], general: [modelId] },
      quotaExhaustedModelIds: [modelId],
      amdActivationRequiredModels: [],
      signInRequiredModels: [],
      catalogModelIds: [modelId],
      gatewayAvailableModelIds: null,
      autoPolicy: null
    }
    const freePlan = {
      id: crypto.randomUUID(),
      display_name: 'Free',
      is_free: true,
      default_for_new_accounts: true,
      quota_pool_count: 1,
      model_count: 1,
      purchase_available: false
    }
    const paidPlan = {
      ...freePlan,
      id: crypto.randomUUID(),
      display_name: 'Cherry Flash',
      is_free: false,
      default_for_new_accounts: false,
      purchase_available: true
    }
    const receipt: CherryCloudAccountReceipt = {
      status: { phase: 'signed-in', accountId: 'account', displayName: null, scopeId: '1:1', revision: 1 },
      reason: 'quota_refusal',
      account: { freshness: 'fresh' },
      models: { freshness: 'fresh', value: models, observedRevision: 1 },
      plans: {
        freshness: 'fresh',
        value: { measured_at: '2030-01-02T03:00:00Z', available_plans: [freePlan, paidPlan], entitlements: [] },
        observedRevision: 1
      },
      autoPolicyFollowsPlans: false
    }
    function ComposerQuotaNotice({ model }: { model: Model }) {
      const exhaustion = useCherryCloudQuotaExhaustion(model)
      return exhaustion ? <CherryCloudQuotaNotice exhaustion={exhaustion} /> : null
    }
    afterEach(() => request.mockResolvedValue(undefined))

    it('offers a subscription to a signed-in user without a paid plan', async () => {
      request.mockImplementation(async (route: string) => ({
        ok: true,
        data:
          route === 'cherry_cloud.models.sync'
            ? models
            : route === 'cherry_cloud.account.refresh'
              ? { outcome: 'refreshed', receipt }
              : receipt
      }))
      render(
        <SWRConfig value={{ provider: () => new Map() }}>
          <ComposerQuotaNotice model={{ id: modelId, providerId: CHERRY_CLOUD_PROVIDER_ID } as Model} />
        </SWRConfig>
      )

      expect(await screen.findByText('免费模型已达当日次数限制，请明天再试或订阅 Cherry Flash')).toBeInTheDocument()
      await userEvent.click(await screen.findByRole('button', { name: '去订阅' }))

      expect(startCherryCloudSubscription).toHaveBeenCalledOnce()
    })
  })

  it('asks to subscribe without a plan name while no paid plan is known', () => {
    render(
      <CherryCloudQuotaNotice exhaustion={{ reason: 'quota_exhausted', isFreeModel: true, isSubscribed: undefined }} />
    )

    expect(screen.getByText('免费模型已达当日次数限制，请明天再试或订阅')).toBeInTheDocument()
  })

  it('tells a subscriber to switch to a subscription model at the daily free limit', () => {
    render(<CherryCloudQuotaNotice exhaustion={{ reason: 'quota_exhausted', isFreeModel: true, isSubscribed: true }} />)

    expect(screen.getByText('免费模型已达当日次数限制，请明天再试或切换订阅模型')).toBeInTheDocument()
    expect(screen.queryByText(/Cherry Flash/)).toBeNull()
  })

  it('opens usage settings and switches models from a paid quota notice', async () => {
    render(
      <CherryCloudQuotaNotice exhaustion={{ reason: 'quota_exhausted', isFreeModel: false, isSubscribed: true }} />
    )

    expect(screen.getByText('套餐额度已用完，待重置')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: '查看用量' }))
    await userEvent.click(screen.getByRole('button', { name: '切换模型' }))

    expect(openSettingsTab).toHaveBeenCalledWith('/settings/profile')
    expect(execute).toHaveBeenCalledWith('chat.model.select')
    expect(startCherryCloudSubscription).not.toHaveBeenCalled()
  })

  it('asks a signed-out user to sign in', async () => {
    render(
      <CherryCloudQuotaNotice exhaustion={{ reason: 'sign_in_required', isFreeModel: false, isSubscribed: false }} />
    )

    expect(screen.getByText('登录 CherryAI 后才能使用此模型')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: '登录' }))

    expect(request).toHaveBeenCalledWith('cherry_cloud.login.start', undefined)
    expect(startCherryCloudSubscription).not.toHaveBeenCalled()
  })

  it('offers only a model switch for a delisted model', async () => {
    render(
      <CherryCloudQuotaNotice exhaustion={{ reason: 'model_delisted', isFreeModel: false, isSubscribed: false }} />
    )

    expect(screen.getByText('该模型已下架，请切换模型')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '去订阅' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '登录' })).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: '切换模型' }))
    expect(execute).toHaveBeenCalledWith('chat.model.select')
  })

  it('sends an unauthorized AMD model to the AMD entry, never to a subscription', async () => {
    render(
      <CherryCloudQuotaNotice
        exhaustion={{
          reason: 'amd_activation_required',
          cloudModelId: 'amd/qwen',
          isFreeModel: true,
          isSubscribed: false
        }}
      />
    )

    expect(screen.getByText('登录 AMD 授权后即可免费使用')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'AMD 授权' }))

    expect(request).toHaveBeenCalledWith('cherry_cloud.amd_entry.open', { modelId: 'amd/qwen' })
    expect(startCherryCloudSubscription).not.toHaveBeenCalled()
  })

  it.each([
    ['subscription_required', '订阅后才能使用该模型', true],
    ['not_in_plan', '当前套餐不包含该模型', false]
  ] as const)(
    'explains a locked model (%s) and offers a subscription only when it helps',
    async (reason, text, offers) => {
      render(<CherryCloudQuotaNotice exhaustion={{ reason, isFreeModel: false, isSubscribed: !offers }} />)

      expect(screen.getByText(text)).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: '去订阅' }) !== null).toBe(offers)
      await userEvent.click(screen.getByRole('button', { name: '切换模型' }))
      expect(execute).toHaveBeenCalledWith('chat.model.select')
    }
  )
})

it('offers no purchase or login while quota subscription facts are unknown', () => {
  render(
    <CherryCloudQuotaNotice exhaustion={{ reason: 'quota_exhausted', isFreeModel: true, isSubscribed: undefined }} />
  )
  expect(screen.queryByRole('button', { name: '去订阅' })).toBeNull()
  expect(screen.queryByRole('button', { name: '登录' })).toBeNull()
})

it.each(['loading', 'error', 'stale'] as const)('keeps %s session/plan facts neutral', (state) => {
  render(
    <CherryCloudQuotaNotice exhaustion={{ reason: 'unknown', state, isFreeModel: false, isSubscribed: undefined }} />
  )
  expect(screen.queryByRole('button', { name: '登录' })).toBeNull()
  expect(screen.queryByRole('button', { name: '去订阅' })).toBeNull()
  expect(screen.queryByText('当前套餐不包含该模型')).toBeNull()
})
