import { MockDataApiUtils } from '@test-mocks/renderer/DataApiService'
import { MockUseCacheUtils } from '@test-mocks/renderer/useCache'
import { mockUseQuery } from '@test-mocks/renderer/useDataApi'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Fragment, type ReactNode } from 'react'
import { SWRConfig } from 'swr'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { startCherryCloudSubscription } from '@renderer/services/cherryCloudSubscription'
import type { Model } from '@shared/data/types/model'

import { CherryCloudModelSelector } from '../CherryCloudModelSelector'

vi.unmock('@cherrystudio/ui')
vi.mock('@renderer/components/VirtualList', () => ({
  DynamicVirtualList: ({
    list,
    children
  }: {
    list: { key: string }[]
    children: (item: any, index: number) => ReactNode
  }) => list.map((item, index) => <Fragment key={item.key}>{children(item, index)}</Fragment>)
}))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => (key === 'settings.subscription.go_to_subscribe' ? 'Subscribe' : key) })
}))
const plans = vi.hoisted(() => ({ phase: 'signed-out' as 'signed-out' | 'signed-in' }))
vi.mock('@renderer/hooks/useCherryCloudPlans', () => ({
  useCherryCloudPlans: () => ({
    session: { status: { phase: plans.phase } },
    plansQuery: {},
    activePaid: undefined,
    upcomingPaid: undefined,
    isPlansReady: plans.phase === 'signed-in'
  })
}))
const availability = vi.hoisted(() => ({
  hidesEveryModel: true,
  amdLocked: [] as { id: string; display_name: string; available_features: ('chat' | 'translate')[] }[]
}))
vi.mock('@renderer/hooks/useCherryCloudModelAvailability', () => ({
  useCherryCloudModelAvailability: () => ({
    isModelHidden: () => availability.hidesEveryModel,
    isModelFree: (model: { providerId: string }) => model.providerId === 'cherryai',
    isModelUnavailable: () => false,
    getModelDescription: () => undefined,
    isAvailabilityReady: true,
    availabilityError: undefined,
    amdActivationRequiredModels: availability.amdLocked,
    signInRequiredModels: []
  })
}))
vi.mock('@renderer/services/cherryCloudSubscription', () => ({
  startCherryCloudSubscription: vi.fn(async () => undefined)
}))

const request = vi.mocked(window.api.ipcApi.request)
beforeEach(() => {
  vi.clearAllMocks()
  MockUseCacheUtils.resetMocks()
  plans.phase = 'signed-out'
  mockUseQuery.mockReturnValue({
    data: [],
    isLoading: false,
    isRefreshing: false,
    refetch: vi.fn(async () => undefined),
    mutate: vi.fn(async () => undefined)
  })
})

describe('Cloud selector subscription entries', () => {
  // Without this a signed-out user facing an empty list has no way forward; Main signs in before the portal.
  it('opens the subscription flow from an empty selector before sign-in', async () => {
    const user = userEvent.setup()
    render(
      <CherryCloudModelSelector
        multiple={false}
        open
        onSelect={vi.fn()}
        trigger={<button type="button">Models</button>}
      />
    )
    const entry = within(screen.getByTestId('model-selector-empty')).getByRole('button', { name: 'Subscribe' })
    await user.click(entry)
    expect(startCherryCloudSubscription).toHaveBeenCalledOnce()
  })

  it('opens the subscription flow from an empty selector for an unsubscribed account', async () => {
    plans.phase = 'signed-in'
    const user = userEvent.setup()
    render(
      <CherryCloudModelSelector
        multiple={false}
        open
        onSelect={vi.fn()}
        trigger={<button type="button">Models</button>}
      />
    )
    const entry = await screen.findByRole('button', { name: 'Subscribe' })
    await user.click(entry)
    expect(startCherryCloudSubscription).toHaveBeenCalledOnce()
  })

  it('keeps empty capability-only pickers free of unrelated marketing', () => {
    render(
      <CherryCloudModelSelector
        multiple={false}
        open
        showSubscriptionOffers={false}
        onSelect={vi.fn()}
        trigger={<button type="button">Models</button>}
      />
    )
    expect(screen.queryByRole('button', { name: 'Subscribe' })).not.toBeInTheDocument()
  })
})

describe('AMD free models', () => {
  const provider = (id: string, name: string) => ({
    id,
    name,
    apiKeys: [],
    authType: 'api-key',
    reportsActualCost: false,
    settings: {},
    isEnabled: true
  })
  const model = (providerId: string, modelId: string) => ({
    id: `${providerId}::${modelId}`,
    providerId,
    name: modelId,
    capabilities: [],
    supportsStreaming: true,
    isEnabled: true,
    isHidden: false
  })

  const general = ['agent', 'chat', 'translate'] as const
  const publicCatalog = {
    measured_at: '2026-11-09T00:00:00Z',
    plans: [
      {
        id: '4ac04749-49f0-4930-9f9b-fbfe62999227',
        display_name: 'Free',
        is_free: true,
        models: [{ id: 'free-model', display_name: 'Free Model', available_features: [...general] }]
      }
    ]
  }

  it('lists the server catalog in the CherryAI group, with AMD rows last, and unlocks each its own way', async () => {
    availability.hidesEveryModel = false
    availability.amdLocked = [{ id: 'amd/qwen', display_name: 'AMD Qwen', available_features: ['chat', 'translate'] }]
    const freeModelId = 'cherryai-subscription::free-model'
    const freeModel = model('cherryai-subscription', 'free-model')
    MockDataApiUtils.setCustomResponse(`/models/${freeModelId}`, 'GET', freeModel)
    const onSelect = vi.fn()
    const providers = [provider('cherryai', 'CherryAI'), provider('openai', 'OpenAI')]
    const models = [model('cherryai', 'qwen'), model('openai', 'gpt-4')]
    mockUseQuery.mockImplementation((path: string) => ({
      data: path === '/models' ? models : path === '/providers' ? providers : [],
      isLoading: false,
      isRefreshing: false,
      refetch: vi.fn(async () => undefined),
      mutate: vi.fn(async () => undefined)
    }))
    const replies: Record<string, unknown> = {
      'cherry_cloud.public_plans.get': publicCatalog,
      'cherry_cloud.login.start': { outcome: 'signed-in', status: {} },
      'cherry_cloud.models.sync': { availableModelIds: { agent: [freeModelId], general: [freeModelId] } }
    }
    request.mockImplementation(async (route: string) => ({ ok: true, data: replies[route] }))
    const selector = () => (
      <SWRConfig value={{ provider: () => new Map() }}>
        <CherryCloudModelSelector
          multiple={false}
          open
          onSelect={onSelect}
          trigger={<button type="button">Models</button>}
        />
      </SWRConfig>
    )
    try {
      const { rerender } = render(selector())
      const amdRow = await screen.findByText('AMD Qwen')
      const text = document.body.textContent ?? ''
      expect(text.indexOf('CherryAI')).toBeLessThan(text.indexOf('Free Model'))
      expect(screen.getByText('Free Model').compareDocumentPosition(amdRow)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
      expect(text.slice(text.indexOf('CherryAI'), text.indexOf('AMD Qwen'))).not.toContain('gpt-4')
      // The Free filter keeps both locked rows: each is free once unlocked.
      await userEvent.click(within(screen.getByTestId('model-selector-filter-tags')).getByText('models.type.free'))
      expect(await screen.findByText('AMD Qwen')).toBeInTheDocument()
      expect(screen.getByText('Free Model')).toBeInTheDocument()
      expect(screen.queryByText('gpt-4')).not.toBeInTheDocument()

      await userEvent.click(screen.getByText('AMD Qwen'))
      expect(request).toHaveBeenCalledWith('cherry_cloud.amd_entry.open', { modelId: 'amd/qwen' })
      rerender(selector())
      await userEvent.click(await screen.findByText('Free Model'))
      expect(request).toHaveBeenCalledWith('cherry_cloud.login.start', undefined)
      // Signing in finishes the click: the model the row stood for becomes the selection.
      await waitFor(() => expect(onSelect).toHaveBeenCalledWith(freeModel))
      expect(startCherryCloudSubscription).not.toHaveBeenCalled()
    } finally {
      availability.hidesEveryModel = true
      availability.amdLocked = []
    }
  })
})

describe('Built-in CherryAI models', () => {
  const qwen = {
    id: 'cherryai::qwen',
    providerId: 'cherryai',
    name: 'Qwen',
    capabilities: [],
    supportsStreaming: true,
    isEnabled: true,
    isHidden: false
  }
  const renderQwen = (
    phase: 'signed-out' | 'signed-in',
    {
      loginOutcome = 'signed-in',
      multiple = false,
      forUtilityTask = false
    }: { loginOutcome?: 'signed-in' | 'cancelled'; multiple?: boolean; forUtilityTask?: boolean } = {}
  ) => {
    plans.phase = phase
    availability.hidesEveryModel = false
    const providers = [
      { id: 'cherryai', name: 'CherryAI', apiKeys: [], authType: 'api-key', settings: {}, isEnabled: true }
    ]
    mockUseQuery.mockImplementation((path: string) => ({
      data: path === '/models' ? [qwen] : path === '/providers' ? providers : [],
      isLoading: false,
      isRefreshing: false,
      refetch: vi.fn(async () => undefined),
      mutate: vi.fn(async () => undefined)
    }))
    request.mockImplementation(async (route: string) => ({
      ok: true,
      data: route === 'cherry_cloud.login.start' ? { outcome: loginOutcome, status: {} } : undefined
    }))
    const onSelect = vi.fn()
    const trigger = <button type="button">Models</button>
    render(
      multiple ? (
        <CherryCloudModelSelector multiple open onSelect={onSelect} trigger={trigger} />
      ) : (
        <CherryCloudModelSelector
          multiple={false}
          open
          onSelect={onSelect}
          trigger={trigger}
          forUtilityTask={forUtilityTask}
        />
      )
    )
    return { onSelect, row: screen.getByTestId('model-selector-item-cherryai::qwen') }
  }
  afterEach(() => {
    availability.hidesEveryModel = true
  })

  // Main refuses Qwen conversations while signed out, so the row must lead to sign-in like the DeepSeek free rows.
  it('marks Qwen as needing sign-in and selects it only once sign-in succeeds', async () => {
    const { onSelect, row } = renderQwen('signed-out')
    expect(within(row).getByText('settings.subscription.sign_in')).toBeInTheDocument()
    expect(row).toHaveAttribute('aria-describedby')
    await userEvent.click(row)
    expect(request).toHaveBeenCalledWith('cherry_cloud.login.start', undefined)
    await waitFor(() => expect(onSelect).toHaveBeenCalledWith(qwen))
  })

  // Signed out, the rows already lead to sign-in; a header Subscribe link would be a second, competing prompt.
  it('keeps the CherryAI group header free of Subscribe before sign-in', () => {
    renderQwen('signed-out')
    expect(screen.queryByRole('button', { name: 'Subscribe' })).not.toBeInTheDocument()
  })

  it('leaves the selection unchanged when sign-in is cancelled', async () => {
    const { onSelect, row } = renderQwen('signed-out', { loginOutcome: 'cancelled' })
    await userEvent.click(row)
    await waitFor(() => expect(request).toHaveBeenCalledWith('cherry_cloud.login.start', undefined))
    expect(onSelect).not.toHaveBeenCalled()
  })

  // The chat composer's picker is a multi-model picker; its plain click must sign in too.
  it('starts sign-in instead of selecting Qwen from a multi-model picker', async () => {
    const { onSelect, row } = renderQwen('signed-out', { multiple: true })
    await userEvent.click(row)
    await waitFor(() => expect(request).toHaveBeenCalledWith('cherry_cloud.login.start', undefined))
    expect(onSelect).not.toHaveBeenCalled()
  })

  // Utility tasks (naming, translation) run Qwen signed out, so their pickers must not demand sign-in.
  it('selects Qwen directly while signed out from a utility-task picker', async () => {
    const { onSelect, row } = renderQwen('signed-out', { forUtilityTask: true })
    expect(within(row).queryByText('settings.subscription.sign_in')).not.toBeInTheDocument()
    await userEvent.click(row)
    expect(onSelect).toHaveBeenCalledWith(qwen)
    expect(request).not.toHaveBeenCalledWith('cherry_cloud.login.start', undefined)
  })

  it('selects Qwen directly, without a sign-in mark, once signed in', async () => {
    const { onSelect, row } = renderQwen('signed-in')
    expect(within(row).queryByText('settings.subscription.sign_in')).not.toBeInTheDocument()
    await userEvent.click(row)
    expect(onSelect).toHaveBeenCalledWith(qwen)
    expect(request).not.toHaveBeenCalledWith('cherry_cloud.login.start', undefined)
  })

  it('hides the CherryAI group via the header hide button and persists the choice', async () => {
    const user = userEvent.setup()
    renderQwen('signed-in')
    expect(screen.getByTestId('model-selector-item-cherryai::qwen')).toBeInTheDocument()

    const hideButton = screen.getByRole('button', { name: 'selector.cherryai.hide' })
    await user.click(hideButton)

    // Mock persist cache does not auto-rerender like the real useSyncExternalStore;
    // persistence is the contract under test here, list filtering is covered below.
    expect(MockUseCacheUtils.getPersistCacheValue('ui.model_selector.cherryai_hidden')).toBe(true)
  })

  it('keeps the CherryAI group hidden from selectors once hidden', () => {
    MockUseCacheUtils.setPersistCacheValue('ui.model_selector.cherryai_hidden', true)
    plans.phase = 'signed-in'
    availability.hidesEveryModel = false
    const providers = [
      { id: 'cherryai', name: 'CherryAI', apiKeys: [], authType: 'api-key', settings: {}, isEnabled: true }
    ]
    mockUseQuery.mockImplementation((path: string) => ({
      data: path === '/models' ? [qwen] : path === '/providers' ? providers : [],
      isLoading: false,
      isRefreshing: false,
      refetch: vi.fn(async () => undefined),
      mutate: vi.fn(async () => undefined)
    }))
    request.mockImplementation(async () => ({ ok: true, data: undefined }))
    const onSelect = vi.fn()
    render(
      <CherryCloudModelSelector
        multiple={false}
        open
        onSelect={onSelect}
        trigger={<button type="button">Models</button>}
      />
    )
    expect(screen.queryByTestId('model-selector-item-cherryai::qwen')).not.toBeInTheDocument()
  })

  // A hidden CherryAI selection must survive adding a visible model: hiding is
  // display-only, so the object-valued emission still resolves the hidden target.
  it('keeps a hidden CherryAI selection when adding a visible model from a multi-model picker', async () => {
    const user = userEvent.setup()
    MockUseCacheUtils.setPersistCacheValue('ui.model_selector.cherryai_hidden', true)
    plans.phase = 'signed-in'
    availability.hidesEveryModel = false
    const gpt4 = {
      id: 'openai::gpt-4',
      providerId: 'openai',
      name: 'GPT-4',
      capabilities: [],
      isEnabled: true,
      isHidden: false
    }
    const providers = [
      { id: 'cherryai', name: 'CherryAI', apiKeys: [], authType: 'api-key', settings: {}, isEnabled: true },
      { id: 'openai', name: 'OpenAI', apiKeys: [], authType: 'api-key', settings: {}, isEnabled: true }
    ]
    mockUseQuery.mockImplementation((path: string) => ({
      data: path === '/models' ? [qwen, gpt4] : path === '/providers' ? providers : [],
      isLoading: false,
      isRefreshing: false,
      refetch: vi.fn(async () => undefined),
      mutate: vi.fn(async () => undefined)
    }))
    request.mockImplementation(async () => ({ ok: true, data: undefined }))
    const onSelect = vi.fn()
    render(
      <CherryCloudModelSelector
        multiple
        multiSelectMode
        open
        value={[qwen as Model]}
        onSelect={onSelect}
        trigger={<button type="button">Models</button>}
      />
    )
    expect(screen.queryByTestId('model-selector-item-cherryai::qwen')).not.toBeInTheDocument()
    await user.click(screen.getByTestId('model-selector-item-openai::gpt-4'))
    await waitFor(() => expect(onSelect).toHaveBeenCalledWith([qwen, gpt4]))
  })
})
