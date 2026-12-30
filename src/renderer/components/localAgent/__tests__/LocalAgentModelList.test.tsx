import { MockUseCacheUtils } from '@test-mocks/renderer/useCache'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { type ComponentProps, useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ScrollArea } from '@cherrystudio/ui'

import { LocalAgentModelSelector } from '../../LocalAgentModelSelector'
import { LocalAgentModelList } from '../LocalAgentModelList'

vi.unmock('@cherrystudio/ui')

function TestModelList(props: Omit<ComponentProps<typeof LocalAgentModelList>, 'scrollElement'>) {
  const [scrollElement, setScrollElement] = useState<HTMLDivElement | null>(null)
  return (
    <ScrollArea viewportProps={{ ref: setScrollElement, 'aria-label': 'Model settings', role: 'region' }}>
      <LocalAgentModelList {...props} scrollElement={scrollElement} />
    </ScrollArea>
  )
}

describe('local agent model search', () => {
  beforeEach(() => {
    MockUseCacheUtils.resetMocks()
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute('data-index') ? 42 : 320
    })
    const getRect = HTMLElement.prototype.getBoundingClientRect
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return this.matches('[data-slot="scroll-area-viewport"], .dynamic-virtual-list')
        ? new DOMRect(0, 0, 400, 320)
        : getRect.call(this)
    })
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('mounts a window of gateway models and reaches later models by scrolling the settings pane', () => {
    render(
      <TestModelList
        models={Array.from({ length: 100 }, (_, index) => ({
          id: `model-${index}`,
          name: `Gateway model ${index}`,
          group: 'Gateway provider',
          source: 'gateway'
        }))}
        loaded
        loading={false}
        disabled={false}
        loadDisabled={false}
        onLoad={async () => {}}
        onSelect={async () => true}
      />
    )
    expect(screen.getByText('Gateway model 0')).toBeVisible()
    expect(screen.queryByText('Gateway model 40')).not.toBeInTheDocument()

    const viewport = screen.getByRole('region', { name: 'Model settings' })
    fireEvent.scroll(viewport, { target: { scrollTop: 1680 } })

    expect(screen.getByText('Gateway model 40')).toBeVisible()
    expect(screen.queryByText('Gateway model 0')).not.toBeInTheDocument()
  })

  it('combines the official catalog and provider groups, applying restrictions per row', async () => {
    const user = userEvent.setup()
    const onSelect = vi.fn(async () => true)
    render(
      <TestModelList
        models={[
          {
            id: 'openai/native',
            name: 'Native model',
            description: 'Official model description',
            source: 'native',
            group: 'OpenAI'
          },
          { id: 'anthropic/native', name: 'Other native model', source: 'native' },
          { id: 'gateway', name: 'Gateway model', description: 'Gateway details', source: 'gateway', group: 'OpenAI' }
        ]}
        sourceRestrictions={{ native: 'Default switching unavailable' }}
        followCliLabel="默认模型"
        loaded
        loading={false}
        disabled={false}
        loadDisabled={false}
        onLoad={async () => {}}
        onSelect={onSelect}
      />
    )
    expect(screen.getByRole('button', { name: '默认模型' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'Native model' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Other native model' })).toBeDisabled()
    const gateway = screen.getByRole('button', { name: 'Gateway model' })
    expect(gateway).toBeEnabled()
    await user.hover(gateway)
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
    fireEvent.pointerMove(screen.getByRole('button', { name: 'Native model' }))
    expect(await screen.findByRole('tooltip')).toHaveTextContent(/^Default switching unavailable$/)

    await user.click(screen.getByRole('button', { name: '官方订阅' }))
    expect(screen.queryByRole('button', { name: 'Native model' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Other native model' })).not.toBeInTheDocument()
    expect(gateway).toBeVisible()
    await user.click(gateway)
    expect(onSelect).toHaveBeenCalledWith('gateway')
  })

  it('keeps providers with identical display names independently collapsible', async () => {
    const user = userEvent.setup()
    render(
      <TestModelList
        models={[
          { id: 'alpha', name: 'Alpha', source: 'gateway', group: 'Provider', providerId: 'provider-a' },
          { id: 'beta', name: 'Beta', source: 'gateway', group: 'Provider', providerId: 'provider-b' }
        ]}
        loaded
        loading={false}
        disabled={false}
        loadDisabled={false}
        onLoad={async () => {}}
        onSelect={async () => true}
      />
    )
    const [first] = screen.getAllByRole('button', { name: 'Provider' })
    await user.click(first)
    expect(screen.queryByRole('button', { name: 'Alpha' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Beta' })).toBeVisible()
  })

  it('replaces the empty state when provider models load', () => {
    const props = {
      loaded: true,
      loading: false,
      disabled: false,
      loadDisabled: false,
      onLoad: async () => {},
      onSelect: async () => true
    }
    const { rerender } = render(<TestModelList {...props} models={[]} />)
    expect(screen.getByText('此 CLI 未返回可选模型，请沿用其原生配置。')).toBeVisible()
    rerender(
      <TestModelList
        {...props}
        models={[{ id: 'gateway', name: 'Gateway model', source: 'gateway', group: 'OpenAI' }]}
      />
    )
    expect(screen.queryByText('此 CLI 未返回可选模型，请沿用其原生配置。')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'OpenAI' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Gateway model' })).toBeVisible()
  })

  it('shows refresh progress only after a manual click, not during background loading', async () => {
    const user = userEvent.setup()
    const pending = Promise.withResolvers<void>()
    const props = {
      models: [{ id: 'alpha', name: 'Alpha' }],
      loaded: true,
      disabled: false,
      loadDisabled: false,
      onLoad: vi.fn(() => pending.promise),
      onSelect: async () => true
    }
    const { rerender } = render(<TestModelList {...props} loading />)
    const button = screen.getByRole('button', { name: '同步模型' })
    expect(button).toHaveAttribute('aria-busy', 'false')
    expect(button).toBeEnabled()
    await user.click(button)
    expect(props.onLoad).not.toHaveBeenCalled()
    expect(button).toHaveAttribute('aria-busy', 'false')
    expect(screen.getByRole('button', { name: /Alpha$/ })).toBeVisible()
    rerender(<TestModelList {...props} loading={false} />)
    await user.click(button)
    expect(button).toHaveAttribute('aria-busy', 'true')
    expect(button).toBeEnabled()
    await user.click(button)
    expect(props.onLoad).toHaveBeenCalledTimes(1)
    await act(async () => pending.resolve())
    expect(button).toHaveAttribute('aria-busy', 'false')
    expect(button).toBeEnabled()
  })

  it('finds models in a collapsed group without changing the default', () => {
    const onSelect = vi.fn(async () => true)
    render(
      <TestModelList
        models={[
          { id: 'openai/gpt-5', name: 'GPT 5' },
          { id: 'openai/gpt-4', name: 'GPT 4' },
          { id: 'gateway', name: 'Gateway GPT 5', source: 'gateway', group: 'OpenAI' }
        ]}
        loaded
        loading={false}
        disabled={false}
        loadDisabled={false}
        onLoad={async () => {}}
        onSelect={onSelect}
      />
    )
    fireEvent.click(screen.getByRole('button', { name: '官方订阅' }))
    expect(screen.queryByRole('button', { name: 'GPT 5' })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '搜索' }))
    const search = screen.getByRole('textbox')
    expect(search).toHaveFocus()
    fireEvent.change(search, { target: { value: 'GPT 5' } })
    expect(screen.getByRole('button', { name: 'GPT 5' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Gateway GPT 5' })).toBeVisible()
    expect(screen.queryByRole('button', { name: /GPT 4$/ })).not.toBeInTheDocument()

    fireEvent.keyDown(search, { key: 'Escape' })
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('can select a provider model by keyboard when official subscription models are read-only', async () => {
    const user = userEvent.setup()
    const onSelect = vi.fn(async () => true)
    render(
      <LocalAgentModelSelector
        trigger={<button type="button">Models</button>}
        models={[
          { id: 'gateway', name: 'Gateway model', source: 'gateway', group: 'Provider A' },
          { id: 'native', name: 'Native model', source: 'native' }
        ]}
        value="native"
        sourceRestrictions={{ native: 'Default switching unavailable' }}
        loaded
        onLoad={async () => {}}
        onSelect={onSelect}
      />
    )
    await user.click(screen.getByRole('button', { name: 'Models' }))
    const native = screen.getByRole('option', { name: 'Native model', selected: true })
    expect(native).toHaveAttribute('aria-disabled', 'true')
    expect(native).toHaveAccessibleDescription('Default switching unavailable')
    expect(screen.getByRole('option', { name: 'Gateway model' })).toBeVisible()
    await user.click(native)
    expect(onSelect).not.toHaveBeenCalled()
    await user.keyboard('{ArrowDown}{Enter}')
    expect(onSelect).toHaveBeenCalledWith('gateway')
  })

  it('closes the picker only after selecting the current model succeeds', async () => {
    const user = userEvent.setup()
    let finishSelection!: (success: boolean) => void
    const onSelect = vi
      .fn()
      .mockResolvedValueOnce(false)
      .mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve) => {
            finishSelection = resolve
          })
      )
    render(
      <LocalAgentModelSelector
        trigger={<button type="button">Models</button>}
        models={[{ id: 'native', name: 'Native model' }]}
        value="native"
        loaded
        onLoad={async () => {}}
        onSelect={onSelect}
      />
    )
    await user.click(screen.getByRole('button', { name: 'Models' }))
    const selected = screen.getByRole('option', { name: 'Native model', selected: true })
    await user.click(selected)
    expect(onSelect).toHaveBeenCalledWith('native')
    expect(screen.getByRole('listbox')).toBeVisible()
    await user.click(selected)
    expect(onSelect).toHaveBeenCalledTimes(2)
    expect(screen.getByRole('listbox')).toBeVisible()
    finishSelection(true)
    await waitFor(() => expect(screen.queryByRole('listbox')).not.toBeInTheDocument())
  })

  it('keeps the active gateway option available to the search field during keyboard navigation', async () => {
    const user = userEvent.setup()
    const onSelect = vi.fn(async () => true)
    render(
      <LocalAgentModelSelector
        trigger={<button type="button">Models</button>}
        models={Array.from({ length: 100 }, (_, index) => ({
          id: `model-${index}`,
          name: `Gateway model ${index}`,
          group: 'Gateway provider',
          source: 'gateway'
        }))}
        value="model-70"
        loaded
        onLoad={async () => {}}
        onSelect={onSelect}
      />
    )
    await user.click(screen.getByRole('button', { name: 'Models' }))
    const search = screen.getByRole('textbox')
    const selected = screen.getByRole('option', { name: 'Gateway model 70', selected: true })
    expect(search).toHaveAttribute('aria-activedescendant', selected.id)
    expect(screen.queryByRole('option', { name: 'Gateway model 99' })).not.toBeInTheDocument()

    await user.keyboard('{PageDown}')
    const next = screen.getByRole('option', { name: 'Gateway model 82' })
    expect(search).toHaveAttribute('aria-activedescendant', next.id)
    await user.keyboard('{Enter}')
    expect(onSelect).toHaveBeenCalledWith('model-82')
  })

  it('searches official and provider groups together and selects the visible model with the keyboard', async () => {
    const user = userEvent.setup()
    const onSelect = vi.fn(async () => true)
    render(
      <LocalAgentModelSelector
        trigger={<button type="button">Models</button>}
        models={[
          { id: 'native', name: 'Beta Native', source: 'native' },
          { id: 'alpha', name: 'Alpha', source: 'gateway', group: 'Provider A' },
          { id: 'beta', name: 'Beta', source: 'gateway', group: 'Provider B' }
        ]}
        value="alpha"
        loaded
        onLoad={async () => {}}
        onSelect={onSelect}
      />
    )
    await user.click(screen.getByRole('button', { name: 'Models' }))
    const search = screen.getByRole('textbox')
    expect(search).toHaveFocus()
    await user.type(search, 'Beta')
    expect(screen.getByRole('option', { name: 'Beta Native' })).toBeVisible()
    expect(screen.getByRole('option', { name: 'Beta' })).toBeVisible()
    await user.clear(search)
    await user.type(search, 'Provider B')
    expect(screen.getByRole('option', { name: 'Beta' })).toBeVisible()
    expect(screen.queryByRole('option', { name: 'Alpha' })).not.toBeInTheDocument()
    expect(screen.queryByRole('option', { name: 'Beta Native' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '清除' }))
    expect(search).toHaveFocus()
    expect(screen.getByRole('option', { name: 'Alpha', selected: true })).toBeVisible()
    await user.keyboard('{ArrowDown}{Enter}')
    expect(onSelect).toHaveBeenCalledWith('beta')
    await waitFor(() => expect(screen.queryByRole('listbox')).not.toBeInTheDocument())
  })

  it('filters official and provider models by the same capability using the keyboard', async () => {
    const user = userEvent.setup()
    render(
      <LocalAgentModelSelector
        trigger={<button type="button">Models</button>}
        models={[
          { id: 'native', name: 'Native model', source: 'native', tags: ['image-recognition'] },
          {
            id: 'gw-reasoning',
            name: 'DeepSeek R1',
            source: 'gateway',
            group: 'CherryIN',
            tags: ['reasoning', 'function-call']
          },
          {
            id: 'gw-vision',
            name: 'Kimi VL',
            source: 'gateway',
            group: 'CherryAI',
            tags: ['image-recognition', 'free']
          }
        ]}
        value="gw-reasoning"
        loaded
        onLoad={async () => {}}
        onSelect={async () => true}
      />
    )
    await user.click(screen.getByRole('button', { name: 'Models' }))
    expect(screen.queryByTestId('model-selector-filter-tags')).not.toBeInTheDocument()
    const filterToggle = screen.getByTestId('model-selector-filter-toggle')
    expect(filterToggle).toHaveAttribute('aria-expanded', 'false')
    await user.click(filterToggle)
    expect(filterToggle).toHaveAttribute('aria-expanded', 'true')
    const filterBar = screen.getByTestId('model-selector-filter-tags')
    const vision = within(filterBar).getByRole('button', { name: '视觉', pressed: false })
    await user.tab()
    expect(vision).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(vision).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('option', { name: 'Native model' })).toBeVisible()
    expect(screen.getByRole('option', { name: 'Kimi VL' })).toBeVisible()
    expect(screen.queryByRole('option', { name: 'DeepSeek R1' })).not.toBeInTheDocument()
    await user.click(filterToggle)
    expect(screen.queryByTestId('model-selector-filter-tags')).not.toBeInTheDocument()
    expect(within(filterToggle).getByText('1')).toBeInTheDocument()
    await user.click(filterToggle)
    const expandedVision = within(screen.getByTestId('model-selector-filter-tags')).getByRole('button', {
      name: '视觉',
      pressed: true
    })
    expandedVision.focus()
    await user.keyboard(' ')
    expect(expandedVision).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByRole('option', { name: 'DeepSeek R1' })).toBeVisible()
  })
  it('shows native and gateway models together and searches across providers', async () => {
    const user = userEvent.setup()
    render(
      <LocalAgentModelSelector
        trigger={<button type="button">Models</button>}
        models={[
          { id: 'native', name: 'Native Alpha', source: 'native' },
          { id: 'gw-a', name: 'Gateway A', source: 'gateway', group: 'Provider A' },
          { id: 'gw-b', name: 'Gateway B', source: 'gateway', group: 'Provider B' }
        ]}
        loaded
        onLoad={async () => {}}
        onSelect={async () => true}
      />
    )

    await user.click(screen.getByRole('button', { name: 'Models' }))
    expect(screen.getByRole('option', { name: 'Native Alpha' })).toBeVisible()
    expect(screen.getByRole('option', { name: 'Gateway A' })).toBeVisible()
    expect(screen.getByRole('option', { name: 'Gateway B' })).toBeVisible()

    await user.type(screen.getByRole('textbox'), 'Alpha')
    expect(screen.getByRole('option', { name: 'Native Alpha' })).toBeVisible()
    expect(screen.queryByRole('option', { name: 'Gateway A' })).not.toBeInTheDocument()
  })

  it('keeps keyboard navigation in view for large catalogs', async () => {
    const user = userEvent.setup()
    render(
      <LocalAgentModelSelector
        trigger={<button type="button">Models</button>}
        models={Array.from({ length: 100 }, (_, index) => ({
          id: `native-${index}`,
          name: `Native model ${index}`,
          source: 'native'
        }))}
        value="native-0"
        loaded
        onLoad={async () => {}}
        onSelect={async () => true}
      />
    )

    await user.click(screen.getByRole('button', { name: 'Models' }))
    await user.keyboard('{PageDown}{ArrowDown}')
    const search = screen.getByRole('textbox')
    expect(search).toHaveAttribute('aria-activedescendant', screen.getByRole('option', { name: 'Native model 13' }).id)
  })

  it('hides built-in CherryAI rows from the conversation picker when hidden', async () => {
    const user = userEvent.setup()
    const onSelect = vi.fn(async () => true)
    MockUseCacheUtils.setPersistCacheValue('ui.model_selector.cherryai_hidden', true)
    render(
      <LocalAgentModelSelector
        trigger={<button type="button">Models</button>}
        models={[
          {
            id: 'gateway-model:cherryai-subscription::deepseek-chat',
            name: 'Subscription DeepSeek',
            providerId: 'cherryai-subscription',
            source: 'gateway',
            group: 'Cherry Cloud'
          },
          { id: 'cherryai-subscription:qwen3-max', name: 'Cloud Qwen', source: 'native' },
          { id: 'openai:gpt-5', name: 'GPT 5', source: 'native' }
        ]}
        value="gateway-model:cherryai-subscription::deepseek-chat"
        loaded
        onLoad={async () => {}}
        onSelect={onSelect}
      />
    )
    await user.click(screen.getByRole('button', { name: 'Models' }))
    expect(screen.queryByRole('option', { name: 'Subscription DeepSeek' })).not.toBeInTheDocument()
    expect(screen.queryByRole('option', { name: 'Cloud Qwen' })).not.toBeInTheDocument()
    expect(screen.queryByText('gateway-model:cherryai-subscription::deepseek-chat')).not.toBeInTheDocument()
    await user.click(screen.getByRole('option', { name: 'GPT 5' }))
    expect(onSelect).toHaveBeenCalledWith('openai:gpt-5')
  })

  it('hides Pi ACP session CherryAI rows when hidden while keeping other gateway models', async () => {
    const user = userEvent.setup()
    const onSelect = vi.fn(async () => true)
    MockUseCacheUtils.setPersistCacheValue('ui.model_selector.cherryai_hidden', true)
    render(
      <LocalAgentModelSelector
        trigger={<button type="button">Models</button>}
        models={[
          {
            id: 'cherry-gateway/cherryai-subscription:deepseek-chat',
            name: 'Pi Subscription DeepSeek',
            source: 'native'
          },
          { id: 'cherry-gateway/openai:gpt-5', name: 'Pi GPT 5', source: 'native' },
          { id: 'anthropic/claude-sonnet', name: 'Claude Sonnet', source: 'native' }
        ]}
        value="cherry-gateway/cherryai-subscription:deepseek-chat"
        loaded
        onLoad={async () => {}}
        onSelect={onSelect}
      />
    )
    await user.click(screen.getByRole('button', { name: 'Models' }))
    expect(screen.queryByRole('option', { name: 'Pi Subscription DeepSeek' })).not.toBeInTheDocument()
    expect(screen.queryByText('cherry-gateway/cherryai-subscription:deepseek-chat')).not.toBeInTheDocument()
    expect(screen.getByRole('option', { name: 'Pi GPT 5' })).toBeVisible()
    await user.click(screen.getByRole('option', { name: 'Pi GPT 5' }))
    expect(onSelect).toHaveBeenCalledWith('cherry-gateway/openai:gpt-5')
  })

  it('hides the Grok gateway profile alias row when hidden', async () => {
    const user = userEvent.setup()
    const onSelect = vi.fn(async () => true)
    MockUseCacheUtils.setPersistCacheValue('ui.model_selector.cherryai_hidden', true)
    render(
      <LocalAgentModelSelector
        trigger={<button type="button">Models</button>}
        models={[
          { id: 'cherry-gateway', name: 'Bound Subscription DeepSeek', source: 'native' },
          { id: 'grok-4.6', name: 'Grok 4.6', source: 'native' }
        ]}
        value="cherry-gateway"
        loaded
        onLoad={async () => {}}
        onSelect={onSelect}
      />
    )
    await user.click(screen.getByRole('button', { name: 'Models' }))
    expect(screen.queryByRole('option', { name: 'Bound Subscription DeepSeek' })).not.toBeInTheDocument()
    expect(screen.getByRole('option', { name: 'Grok 4.6' })).toBeVisible()
    await user.click(screen.getByRole('option', { name: 'Grok 4.6' }))
    expect(onSelect).toHaveBeenCalledWith('grok-4.6')
  })

  it('does not offer capability tags carried only by hidden CherryAI models', async () => {
    const user = userEvent.setup()
    MockUseCacheUtils.setPersistCacheValue('ui.model_selector.cherryai_hidden', true)
    render(
      <LocalAgentModelSelector
        trigger={<button type="button">Models</button>}
        models={[
          {
            id: 'gateway-model:cherryai-subscription::deepseek-chat',
            name: 'Subscription DeepSeek',
            providerId: 'cherryai-subscription',
            source: 'gateway',
            group: 'Cherry Cloud',
            tags: ['image-recognition', 'free']
          },
          { id: 'native', name: 'Native model', source: 'native' }
        ]}
        loaded
        onLoad={async () => {}}
        onSelect={async () => true}
      />
    )
    await user.click(screen.getByRole('button', { name: 'Models' }))
    expect(screen.queryByRole('option', { name: 'Subscription DeepSeek' })).not.toBeInTheDocument()
    expect(screen.getByRole('option', { name: 'Native model' })).toBeVisible()
    expect(screen.queryByTestId('model-selector-filter-toggle')).not.toBeInTheDocument()
  })

  it('hides built-in CherryAI rows from the settings model list when hidden', () => {
    MockUseCacheUtils.setPersistCacheValue('ui.model_selector.cherryai_hidden', true)
    render(
      <TestModelList
        models={[
          {
            id: 'gateway-model:cherryai::qwen',
            name: 'Built-in Qwen',
            providerId: 'cherryai',
            source: 'gateway',
            group: 'CherryAI'
          },
          { id: 'native', name: 'Native model', source: 'native' }
        ]}
        loaded
        loading={false}
        disabled={false}
        loadDisabled={false}
        onLoad={async () => {}}
        onSelect={async () => true}
      />
    )
    expect(screen.queryByRole('button', { name: 'Built-in Qwen' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Native model' })).toBeVisible()
  })
})
