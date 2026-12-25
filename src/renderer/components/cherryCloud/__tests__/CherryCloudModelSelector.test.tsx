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
import { registerCherryCloudModelPresentation } from '../modelPresentation'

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
const plans = vi.hoisted(() => ({
  phase: 'signed-out' as 'signed-out' | 'signed-in',
  activePaid: undefined as unknown,
  data: undefined as unknown
}))
vi.mock('@renderer/hooks/useCherryCloudPlans', () => ({
  useCherryCloudPlans: () => ({
    session: { status: { phase: plans.phase } },
    plansQuery: { data: plans.data },
    activePaid: plans.activePaid,
    upcomingPaid: undefined,
    isPlansReady: plans.phase === 'signed-in'
  })
}))
const availability = vi.hoisted(() => ({
  hidesEveryModel: true,
  amdLocked: [] as { id: string; display_name: string; available_features: ('chat' | 'translate')[] }[],
  freeModelIds: [] as string[]
}))
const mockIsModelHidden = () => availability.hidesEveryModel
const mockIsModelFree = (model: { id: string; providerId: string }) =>
  model.providerId === 'cherryai' || availability.freeModelIds.includes(model.id)
const mockIsModelUnavailable = () => false
const mockGetModelDescription = () => undefined
const mockSignInRequiredModels: never[] = []
vi.mock('@renderer/hooks/useCherryCloudModelAvailability', () => ({
  useCherryCloudModelAvailability: () => ({
    isModelHidden: mockIsModelHidden,
    isModelFree: mockIsModelFree,
    isModelUnavailable: mockIsModelUnavailable,
    getModelDescription: mockGetModelDescription,
    isAvailabilityReady: true,
    availabilityError: undefined,
    amdActivationRequiredModels: availability.amdLocked,
    signInRequiredModels: mockSignInRequiredModels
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
  plans.activePaid = undefined
  plans.data = undefined
  availability.freeModelIds = []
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
      await userEvent.click(screen.getByTestId('model-selector-filter-toggle'))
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
  it('keeps locked AMD rows out of a picker that disables offers, as the subscription recovery picker does', async () => {
    plans.phase = 'signed-in'
    availability.hidesEveryModel = false
    availability.amdLocked = [{ id: 'amd/qwen', display_name: 'AMD Qwen', available_features: ['chat', 'translate'] }]
    const providers = [provider('cherryai', 'CherryAI')]
    const models = [model('cherryai', 'qwen')]
    mockUseQuery.mockImplementation((path: string) => ({
      data: path === '/models' ? models : path === '/providers' ? providers : [],
      isLoading: false,
      isRefreshing: false,
      refetch: vi.fn(async () => undefined),
      mutate: vi.fn(async () => undefined)
    }))
    try {
      render(
        <SWRConfig value={{ provider: () => new Map() }}>
          <CherryCloudModelSelector
            multiple={false}
            open
            showSubscriptionOffers={false}
            onSelect={vi.fn()}
            trigger={<button type="button">Models</button>}
          />
        </SWRConfig>
      )
      expect(await screen.findByText('qwen')).toBeInTheDocument()
      expect(screen.queryByText('AMD Qwen')).not.toBeInTheDocument()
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

  it('does not rebuild catalog filtering while a lazy-keep cloud selector is closed during unrelated host rerenders', () => {
    plans.phase = 'signed-in'
    availability.hidesEveryModel = false
    const modelsData = [qwen]
    const providersData = [
      { id: 'cherryai', name: 'CherryAI', apiKeys: [], authType: 'api-key', settings: {}, isEnabled: true }
    ]
    const emptyData: never[] = []
    const refetch = vi.fn(async () => undefined)
    const mutate = vi.fn(async () => undefined)
    const queryResults = {
      '/models': { data: modelsData, isLoading: false, isRefreshing: false, refetch, mutate },
      '/providers': { data: providersData, isLoading: false, isRefreshing: false, refetch, mutate },
      default: { data: emptyData, isLoading: false, isRefreshing: false, refetch, mutate }
    }
    mockUseQuery.mockImplementation((path: string) =>
      path === '/models'
        ? queryResults['/models']
        : path === '/providers'
          ? queryResults['/providers']
          : queryResults.default
    )
    const filter = vi.fn(() => true)
    const { rerender } = render(
      <SWRConfig value={{ provider: () => new Map() }}>
        <CherryCloudModelSelector
          multiple={false}
          mountStrategy="lazy-keep"
          filter={filter}
          onSelect={vi.fn()}
          trigger={<button type="button">Draft v1</button>}
        />
      </SWRConfig>
    )

    expect(filter).not.toHaveBeenCalled()

    // Open once to activate lazy-keep, then close it.
    rerender(
      <SWRConfig value={{ provider: () => new Map() }}>
        <CherryCloudModelSelector
          multiple={false}
          open
          mountStrategy="lazy-keep"
          filter={filter}
          onSelect={vi.fn()}
          trigger={<button type="button">Draft v1</button>}
        />
      </SWRConfig>
    )
    const callsAfterOpen = filter.mock.calls.length
    expect(callsAfterOpen).toBeGreaterThan(0)

    rerender(
      <SWRConfig value={{ provider: () => new Map() }}>
        <CherryCloudModelSelector
          multiple={false}
          open={false}
          mountStrategy="lazy-keep"
          filter={filter}
          onSelect={vi.fn()}
          trigger={<button type="button">Draft v1</button>}
        />
      </SWRConfig>
    )
    const callsAfterClose = filter.mock.calls.length

    // Unrelated parent re-renders while closed (e.g. composer keystrokes) must keep catalog references stable.
    rerender(
      <SWRConfig value={{ provider: () => new Map() }}>
        <CherryCloudModelSelector
          multiple={false}
          open={false}
          mountStrategy="lazy-keep"
          filter={filter}
          onSelect={vi.fn()}
          trigger={<button type="button">Draft v2</button>}
        />
      </SWRConfig>
    )

    expect(filter.mock.calls.length).toBe(callsAfterClose)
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

  // A caller-supplied visibilityFilter composes with the CherryAI rule: models it
  // rejects stay hidden even when the Cloud policy would otherwise show them.
  it('hides an otherwise eligible model rejected by a caller visibilityFilter', () => {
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
    render(
      <CherryCloudModelSelector
        multiple={false}
        open
        visibilityFilter={(model) => model.providerId !== 'openai'}
        onSelect={vi.fn()}
        trigger={<button type="button">Models</button>}
      />
    )
    expect(screen.queryByTestId('model-selector-item-openai::gpt-4')).not.toBeInTheDocument()
    expect(screen.getByTestId('model-selector-item-cherryai::qwen')).toBeInTheDocument()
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

describe('Subscribed plan models', () => {
  const model = (providerId: string, modelId: string) => ({
    id: `${providerId}::${modelId}`,
    providerId,
    name: modelId,
    capabilities: [],
    isEnabled: true,
    isHidden: false
  })
  const provider = (id: string, name: string) => ({
    id,
    name,
    apiKeys: [],
    authType: 'api-key',
    settings: {},
    isEnabled: true
  })

  const renderSubscribed = (activePaid: unknown, models: ReturnType<typeof model>[]) => {
    plans.phase = 'signed-in'
    plans.activePaid = activePaid
    availability.hidesEveryModel = false
    const providers = [provider('cherryai-subscription', 'CherryAI'), provider('openai', 'OpenAI')]
    mockUseQuery.mockImplementation((path: string) => ({
      data: path === '/models' ? models : path === '/providers' ? providers : [],
      isLoading: false,
      isRefreshing: false,
      refetch: vi.fn(async () => undefined),
      mutate: vi.fn(async () => undefined)
    }))
    render(
      <CherryCloudModelSelector
        multiple={false}
        open
        onSelect={vi.fn()}
        trigger={<button type="button">Models</button>}
      />
    )
  }
  const row = (id: string) => screen.getByTestId(`model-selector-item-${id}`)
  // The China billing entitlement the account-plans contract accepts: no model lists, only quota pools.
  const billingPlus = (poolModelIds: string[]) => ({
    state: 'active',
    plan: { id: '00000000-0000-4000-8000-000000000011', display_name: 'Plus', is_free: false, model_count: 1 },
    quota_pools: [{ display_name: 'Plus', model_ids: poolModelIds, windows: [] }]
  })

  afterEach(() => {
    availability.hidesEveryModel = true
  })

  // The plan name replaces the locked Subscription tag, so subscribers see which models their plan covers.
  it('labels models the active plan includes with the plan name, and only those', () => {
    renderSubscribed(
      {
        state: 'active',
        plan: {
          id: 'b6a3c1f0-6a0e-4c43-9d5e-2f7f3c1d2a10',
          display_name: 'Flash',
          is_free: false,
          models: [{ id: 'claude', display_name: 'Claude', available_features: ['chat', 'translate'] }]
        },
        quota_pools: []
      },
      [model('cherryai-subscription', 'claude'), model('cherryai-subscription', 'extra'), model('openai', 'gpt-4')]
    )
    expect(within(row('cherryai-subscription::claude')).getByText('Flash')).toBeInTheDocument()
    expect(within(row('cherryai-subscription::extra')).queryByText('Flash')).not.toBeInTheDocument()
    expect(screen.queryByText('models.type.subscription')).not.toBeInTheDocument()
    // The rows carry the plan name, so the group header no longer repeats it.
    expect(screen.getAllByText('Flash')).toHaveLength(1)
    expect(within(row('openai::gpt-4')).queryByText('Flash')).not.toBeInTheDocument()
  })

  // The account-plans schema accepts any string as a plan model id, unlike the model catalog.
  it('still lists and labels the valid models when the active plan names an id no model can have', () => {
    renderSubscribed(
      {
        state: 'active',
        plan: {
          id: 'b6a3c1f0-6a0e-4c43-9d5e-2f7f3c1d2a10',
          display_name: 'Flash',
          is_free: false,
          models: [
            { id: 'model#preview', display_name: 'Preview', available_features: ['chat', 'translate'] },
            { id: 'claude', display_name: 'Claude', available_features: ['chat', 'translate'] }
          ]
        },
        quota_pools: []
      },
      [model('cherryai-subscription', 'claude')]
    )
    expect(within(row('cherryai-subscription::claude')).getByText('Flash')).toBeInTheDocument()
  })

  it('labels the models of an entitlement that lists them only in its quota pools', () => {
    plans.data = { measured_at: '2026-11-09T00:00:00Z', entitlements: [], available_plans: [] }
    renderSubscribed(billingPlus(['cn-model']), [
      model('cherryai-subscription', 'cn-model'),
      model('cherryai-subscription', 'extra')
    ])
    expect(within(row('cherryai-subscription::cn-model')).getByText('Plus')).toBeInTheDocument()
    expect(screen.getAllByText('Plus')).toHaveLength(1)
  })

  // With no way to tell which rows the plan covers, the header is the only place left to name it.
  it('keeps the plan name in the group header when the plan models are unknown', () => {
    renderSubscribed(billingPlus([]), [model('cherryai-subscription', 'cn-model')])
    expect(within(row('cherryai-subscription::cn-model')).queryByText('Plus')).not.toBeInTheDocument()
    expect(screen.getByText('Plus')).toBeInTheDocument()
  })
})

describe('Cherry Cloud Auto', () => {
  const autoId = 'cherryai-subscription::auto'
  const model = (providerId: string, modelId: string, name = modelId) => ({
    id: `${providerId}::${modelId}`,
    providerId,
    name,
    // Auto's row stores the union of its candidates' capabilities.
    capabilities: ['image-recognition', 'reasoning', 'function-call'],
    isEnabled: true,
    isHidden: false
  })
  const provider = (id: string) => ({ id, name: id, apiKeys: [], authType: 'api-key', settings: {}, isEnabled: true })
  const flash = (modelIds: string[]) => ({
    state: 'active',
    plan: {
      id: 'b6a3c1f0-6a0e-4c43-9d5e-2f7f3c1d2a10',
      display_name: 'Flash',
      is_free: false,
      models: modelIds.map((id) => ({ id, display_name: id, available_features: ['chat', 'translate'] }))
    },
    quota_pools: []
  })
  const renderWithAuto = (activePaid: unknown = flash(['claude'])) => {
    registerCherryCloudModelPresentation()
    plans.phase = 'signed-in'
    plans.activePaid = activePaid
    availability.hidesEveryModel = false
    // Auto is synced after the plan models, so only the selector can put it first.
    const models = [
      model('cherryai', 'qwen'),
      model('cherryai-subscription', 'claude'),
      model('cherryai-subscription', 'auto', '默认')
    ]
    const providers = [provider('cherryai'), provider('cherryai-subscription')]
    mockUseQuery.mockImplementation((path: string) => ({
      data: path === '/models' ? models : path === '/providers' ? providers : [],
      isLoading: false,
      isRefreshing: false,
      refetch: vi.fn(async () => undefined),
      mutate: vi.fn(async () => undefined)
    }))
    render(
      <CherryCloudModelSelector
        multiple={false}
        open
        onSelect={vi.fn()}
        trigger={<button type="button">Models</button>}
      />
    )
    return screen.getByTestId(`model-selector-item-${autoId}`)
  }
  afterEach(() => {
    availability.hidesEveryModel = true
  })

  it('lists Auto first among the Cloud models', () => {
    renderWithAuto()
    const ids = screen
      .getAllByTestId(/^model-selector-item-/)
      .map((row) => row.getAttribute('data-testid')?.replace('model-selector-item-', ''))
    expect(ids).toEqual([autoId, 'cherryai-subscription::claude', 'cherryai::qwen'])
  })

  // Each turn runs on a different real model, so the union of their capabilities would promise too much.
  it('shows no capability chips on Auto', () => {
    const autoRow = renderWithAuto()
    const claudeRow = screen.getByTestId('model-selector-item-cherryai-subscription::claude')
    expect(claudeRow.querySelector('.lucide-eye')).not.toBeNull()
    for (const icon of ['.lucide-eye', '.lucide-lightbulb', '.lucide-wrench']) {
      expect(autoRow.querySelector(icon)).toBeNull()
    }
  })

  it('labels a paid Auto with the active plan, whatever the plan is called', () => {
    const autoRow = renderWithAuto({ ...flash(['claude']), plan: { ...flash(['claude']).plan, display_name: 'Max' } })
    expect(within(autoRow).getByText('Max')).toBeInTheDocument()
  })

  it('labels a free Auto as Free instead of with the plan', () => {
    availability.freeModelIds = [autoId]
    const autoRow = renderWithAuto()
    expect(within(autoRow).getByText('models.type.free')).toBeInTheDocument()
    expect(within(autoRow).queryByText('Flash')).not.toBeInTheDocument()
  })

  // The group header names the plan when no row can; Auto must not repeat it there.
  it('leaves the plan to the group header when the plan models are unknown', () => {
    const autoRow = renderWithAuto(flash([]))
    expect(within(autoRow).queryByText('Flash')).not.toBeInTheDocument()
    expect(screen.getAllByText('Flash')).toHaveLength(1)
  })
})
