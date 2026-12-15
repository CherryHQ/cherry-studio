import { MockCacheUtils } from '@test-mocks/renderer/CacheService'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18n from 'i18next'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { UniqueModelId } from '@shared/data/types/model'

import type { ModelSelectorActionItem, ModelSelectorModelItem } from '../types'

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal())
vi.mock('@data/hooks/useCache', async (importOriginal) => importOriginal())
vi.mock('../useModelSelectorData', () => ({
  useModelSelectorData: () => ({
    availableTags: ['reasoning'],
    getModelPresentation: () => ({ tags: [] }),
    isLoading: false,
    isPinActionDisabled: false,
    listItems: items,
    modelItems: models,
    navigableItems: items,
    pinnedIds: [],
    resetTags: () => {},
    resolvedSelectedModelIds: [],
    selectableModelsById: new Map(models.map(({ modelId, model }) => [modelId, model])),
    selectedTags: [],
    sortedProviders: [],
    tagSelection: {},
    togglePin: async () => {},
    toggleTag: () => {},
    visibleSelectedModelIdSet: new Set()
  })
}))

import { ModelSelector } from '../ModelSelector'

const models: ModelSelectorModelItem[] = ['Plain', 'Reasoning'].map((name) => {
  const id = `openai::${name}` as UniqueModelId
  const reasoning = name === 'Reasoning'
  return {
    key: id,
    type: 'model',
    groupKind: 'provider',
    provider: {
      id: 'openai',
      name: 'OpenAI',
      apiKeys: [],
      authType: 'api-key',
      reportsActualCost: false,
      settings: {},
      isEnabled: true
    },
    modelId: id,
    modelIdentifier: name,
    isPinned: false,
    showIdentifier: false,
    model: {
      id,
      name: `Model ${name}`,
      providerId: 'openai',
      capabilities: reasoning ? ['reasoning'] : [],
      reasoning: reasoning ? { selectableEfforts: ['low', 'high', 'max'] } : undefined,
      supportsStreaming: true,
      isEnabled: true,
      isHidden: false
    }
  }
})
const onAction = vi.fn()
const action: ModelSelectorActionItem = {
  key: 'setup',
  type: 'action',
  providerId: 'openai',
  label: 'Model setup',
  searchId: 'setup',
  tags: [],
  detail: (
    <button type="button" onClick={onAction}>
      Configure
    </button>
  ),
  onAction
}
const items = [...models, action]

describe('ModelSelector presentation', () => {
  beforeEach(async () => {
    MockCacheUtils.resetMocks()
    await i18n.changeLanguage('zh-cn')
  })

  // Container changes must preserve the search and saved mode, while dismissal restores trigger focus.
  it('keeps search and focus through both modes, and remembers dialog mode after remount', async () => {
    const user = userEvent.setup()
    const onSelect = vi.fn()
    const selector = (
      <ModelSelector
        allowPresentationSwitch
        multiple={false}
        trigger={<button type="button">Choose model</button>}
        onSelect={onSelect}
        noneOptionLabel="No model"
      />
    )
    const view = render(selector)
    await user.click(screen.getByRole('button', { name: 'Choose model' }))
    expect(screen.queryByTestId('model-selector-filter-tags')).not.toBeInTheDocument()
    expect(screen.getByTestId('model-selector-filter-toggle')).toHaveAttribute('aria-expanded', 'false')
    await user.type(screen.getByRole('textbox'), 'Gemini')
    await user.click(screen.getByRole('button', { name: '切换为弹窗' }))
    expect(await screen.findByRole('dialog', { name: '选择模型' })).toBeVisible()
    expect(screen.getByTestId('model-selector-filter-tags')).toBeInTheDocument()
    expect(screen.getByTestId('model-selector-filter-toggle')).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByRole('textbox')).toHaveValue('Gemini')
    await waitFor(() => expect(screen.getByRole('textbox')).toHaveFocus())
    await user.click(screen.getByRole('button', { name: '切换为下拉' }))
    expect(screen.queryByTestId('model-selector-filter-tags')).not.toBeInTheDocument()
    expect(screen.getByTestId('model-selector-filter-toggle')).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getByRole('textbox')).toHaveValue('Gemini')
    await waitFor(() => expect(screen.getByRole('textbox')).toHaveFocus())
    await user.click(screen.getByRole('button', { name: '切换为弹窗' }))
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(screen.getByRole('button', { name: 'Choose model' })).toHaveFocus()
    view.unmount()
    render(selector)
    await user.click(screen.getByRole('button', { name: 'Choose model' }))
    expect(await screen.findByRole('dialog', { name: '选择模型' })).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'No model' }))
    expect(onSelect).toHaveBeenCalledWith(undefined)
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  })
  // A saved dialog preference from a main entry must not leak into forms or be overwritten by them.
  it('keeps form selectors in dropdown mode without controls and preserves the main-entry preference', async () => {
    MockCacheUtils.setInitialState({ persist: [['ui.model_selector.presentation', 'dialog']] })
    const user = userEvent.setup()
    const onSelect = vi.fn()
    const view = render(
      <ModelSelector
        multiple={false}
        trigger={<button type="button">Form model</button>}
        onSelect={onSelect}
        noneOptionLabel="No model"
      />
    )
    await user.click(screen.getByRole('button', { name: 'Form model' }))
    expect(screen.getByRole('textbox')).toBeVisible()
    expect(screen.queryByRole('dialog', { name: '选择模型' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /切换为弹窗|切换为下拉/ })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'No model' }))
    expect(onSelect).toHaveBeenCalledWith(undefined)
    view.unmount()
    render(
      <ModelSelector
        allowPresentationSwitch
        multiple={false}
        trigger={<button type="button">Main model</button>}
        onSelect={onSelect}
      />
    )
    await user.click(screen.getByRole('button', { name: 'Main model' }))
    expect(await screen.findByRole('dialog', { name: '选择模型' })).toBeVisible()
    expect(screen.getByRole('button', { name: '切换为下拉' })).toBeVisible()
  })

  describe.each(['popover', 'dialog'] as const)('%s Escape', (presentation) => {
    afterEach(() => vi.restoreAllMocks())

    async function openSelector() {
      // Give the real virtual list a viewport in jsdom.
      vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
        return this.hasAttribute('data-index') ? 36 : 200
      })
      const getRect = HTMLElement.prototype.getBoundingClientRect
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
        return this.classList.contains('dynamic-virtual-list') ? new DOMRect(0, 0, 400, 200) : getRect.call(this)
      })
      vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(200)
      MockCacheUtils.setInitialState({ persist: [['ui.model_selector.presentation', presentation]] })
      const user = userEvent.setup()
      const onOpenChange = vi.fn()
      const onSelect = vi.fn()
      const onReasoningSelect = vi.fn()
      render(
        <ModelSelector
          allowPresentationSwitch
          mountStrategy="lazy-keep"
          multiple={false}
          trigger={<button type="button">Choose model</button>}
          reasoning={{ value: 'default', onSelect: onReasoningSelect }}
          onSelect={onSelect}
          onOpenChange={onOpenChange}
        />
      )
      await user.click(screen.getByRole('button', { name: 'Choose model' }))
      const search = screen.getByRole('textbox')
      await waitFor(() => expect(search).toHaveFocus())
      if (presentation === 'dialog') expect(screen.getByRole('dialog', { name: '选择模型' })).toBeVisible()
      return { user, search, onOpenChange, onSelect, onReasoningSelect }
    }

    it('dismisses only reasoning details and preserves the search and active row until the next Escape', async () => {
      const { user, search, onOpenChange, onSelect, onReasoningSelect } = await openSelector()
      await user.type(search, 'Model')
      await user.keyboard('{ArrowDown}')
      const option = screen.getByRole('option', { name: /Model Reasoning/ })
      expect(search).toHaveAttribute('aria-activedescendant', option.id)
      await user.keyboard('{ArrowRight}{End}')
      expect(screen.getByTestId('model-selector-detail-reasoning-option-max')).toHaveFocus()
      await user.keyboard('{Escape}')
      expect(onOpenChange).not.toHaveBeenCalledWith(false)
      expect(screen.queryByTestId('model-selector-detail-panel')).not.toBeInTheDocument()
      expect(search).toHaveFocus()

      // A closing lazy-kept popover can still be visible during its exit transition.
      await new Promise((resolve) => setTimeout(resolve, 300))
      expect(search).toBeVisible()
      expect(search).toHaveFocus()
      expect(search).toHaveValue('Model')
      expect(search).toHaveAttribute('aria-activedescendant', option.id)
      expect(option).toBeVisible()
      expect(onSelect).not.toHaveBeenCalled()
      expect(onReasoningSelect).not.toHaveBeenCalled()
      await user.keyboard('{Escape}')
      await waitFor(() => expect(search).not.toBeVisible())
    })

    it('returns from a detail button without activating the action or selecting a model', async () => {
      const { user, search, onOpenChange, onSelect } = await openSelector()
      await user.keyboard('{ArrowUp}{ArrowRight}')
      expect(screen.getByRole('button', { name: 'Configure' })).toHaveFocus()
      await user.keyboard('{Escape}')
      expect(onOpenChange).not.toHaveBeenCalledWith(false)
      expect(screen.queryByRole('button', { name: 'Configure' })).not.toBeInTheDocument()
      expect(search).toHaveFocus()
      expect(onAction).not.toHaveBeenCalled()
      expect(onSelect).not.toHaveBeenCalled()
    })

    it.each(['hover', 'read-only details', 'no details'])(
      'closes on one Escape from search with %s',
      async (preview) => {
        const { user, search } = await openSelector()
        if (preview === 'hover') await user.hover(screen.getByRole('option', { name: /Model Reasoning/ }))
        if (preview === 'read-only details') await user.keyboard('{ArrowRight}')
        if (preview !== 'no details') expect(await screen.findByTestId('model-selector-detail-panel')).toBeVisible()
        expect(search).toHaveFocus()
        await user.keyboard('{Escape}')
        await waitFor(() => expect(search).not.toBeVisible())
      }
    )
  })
})
