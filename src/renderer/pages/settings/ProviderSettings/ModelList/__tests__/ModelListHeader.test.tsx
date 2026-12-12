import { fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { MODEL_LIST_CAPABILITY_FILTERS, type ModelListCapabilityCounts } from '../modelListDerivedState'
import ModelListHeader from '../ModelListHeader'

const emptyTypeCounts = MODEL_LIST_CAPABILITY_FILTERS.reduce<ModelListCapabilityCounts>((acc, key) => {
  acc[key] = 0
  return acc
}, {} as ModelListCapabilityCounts)

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<object>()

  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string) => key
    })
  }
})

vi.mock('@cherrystudio/ui', async (importOriginal) => {
  const actual = await importOriginal<object>()

  return {
    ...actual,
    Tooltip: ({ children }: any) => <>{children}</>
  }
})

const baseProps = {
  providerId: 'openai',
  hasNoModels: false,
  searchText: '',
  setSearchText: vi.fn(),
  selectedFilter: 'all' as const,
  setSelectedFilter: vi.fn(),
  typeCounts: emptyTypeCounts,
  succeededModelCount: 0,
  failedModelCount: 0,
  groupsExpanded: true,
  onToggleGroupsExpanded: vi.fn()
}

describe('ModelListHeader', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    ;(window as any).toast = {
      error: vi.fn()
    }
  })

  it('disables billing and filtering together when the provider has no models', () => {
    const { rerender } = render(<ModelListHeader {...baseProps} hasNoModels />)
    expect(screen.getByRole('button', { name: 'settings.models.filter.label' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'settings.provider.billing.title' })).toBeDisabled()

    rerender(<ModelListHeader {...baseProps} />)
    expect(screen.getByRole('button', { name: 'settings.models.filter.label' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'settings.provider.billing.title' })).toBeEnabled()
  })

  it('renders provider documentation links when websites are available', () => {
    render(
      <ModelListHeader
        {...baseProps}
        docsWebsite="https://docs.github.com/en/github-models"
        modelsWebsite="https://github.com/marketplace/models"
      />
    )

    const docsLink = screen.getByRole('link', { name: 'settings.models.docs' })

    expect(docsLink).toHaveAttribute('href', 'https://github.com/marketplace/models')
    expect(screen.queryByText('settings.models.docs')).not.toBeInTheDocument()
    expect(screen.getAllByRole('link')).toHaveLength(1)
    expect(screen.queryByText('settings.provider.docs_check')).not.toBeInTheDocument()
    expect(screen.queryByText('settings.provider.docs_more_details')).not.toBeInTheDocument()
  })

  it('expands, updates, and clears the search input', () => {
    const { rerender } = render(<ModelListHeader {...baseProps} />)

    fireEvent.click(screen.getByRole('button', { name: 'common.search' }))

    fireEvent.change(screen.getByPlaceholderText('models.search.placeholder'), { target: { value: 'Claude' } })
    expect(baseProps.setSearchText).toHaveBeenCalledWith('Claude')

    rerender(<ModelListHeader {...baseProps} searchText="GPT" />)

    fireEvent.click(screen.getByRole('button', { name: 'common.clear' }))
    expect(baseProps.setSearchText).toHaveBeenCalledWith('')
  })

  it('collapses the search input on blur only when there is no search text', () => {
    const { rerender } = render(<ModelListHeader {...baseProps} />)

    fireEvent.click(screen.getByRole('button', { name: 'common.search' }))
    fireEvent.blur(screen.getByPlaceholderText('models.search.placeholder'))

    expect(screen.queryByPlaceholderText('models.search.placeholder')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'common.search' })).toBeInTheDocument()

    rerender(<ModelListHeader {...baseProps} searchText="GPT" />)
    fireEvent.blur(screen.getByPlaceholderText('models.search.placeholder'))

    expect(screen.getByPlaceholderText('models.search.placeholder')).toBeInTheDocument()
  })

  it('toggles the model-type filter row from the filter button', () => {
    render(<ModelListHeader {...baseProps} typeCounts={{ ...emptyTypeCounts, all: 3, text: 2 }} />)

    const filterButton = screen.getByRole('button', { name: 'settings.models.filter.label' })
    expect(filterButton).toBeInTheDocument()
    // The type-filter row is hidden until the button is toggled.
    expect(screen.queryByRole('tab', { name: 'models.type.text' })).not.toBeInTheDocument()

    fireEvent.click(filterButton)

    expect(screen.getByRole('tab', { name: 'models.all' })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'models.type.text' })).toBeInTheDocument()
  })

  it('shows each result filter when it has matches and lists succeeded before failed', async () => {
    const user = userEvent.setup()
    const { rerender } = render(<ModelListHeader {...baseProps} />)

    await user.click(screen.getByRole('button', { name: 'settings.models.filter.label' }))
    const succeededLabel = 'settings.models.check.filter_succeeded'
    const failedLabel = 'settings.models.check.filter_failed'
    expect(screen.queryByRole('tab', { name: succeededLabel })).not.toBeInTheDocument()
    expect(screen.queryByRole('tab', { name: failedLabel })).not.toBeInTheDocument()

    rerender(<ModelListHeader {...baseProps} failedModelCount={2} />)
    expect(within(screen.getByRole('tab', { name: failedLabel })).getByText('2')).toBeInTheDocument()
    expect(screen.queryByRole('tab', { name: succeededLabel })).not.toBeInTheDocument()

    rerender(<ModelListHeader {...baseProps} succeededModelCount={3} />)
    expect(within(screen.getByRole('tab', { name: succeededLabel })).getByText('3')).toBeInTheDocument()
    expect(screen.queryByRole('tab', { name: failedLabel })).not.toBeInTheDocument()

    rerender(<ModelListHeader {...baseProps} succeededModelCount={3} failedModelCount={2} />)
    const tabs = screen.getAllByRole('tab')
    expect(tabs.slice(1, 3)).toEqual([
      screen.getByRole('tab', { name: succeededLabel }),
      screen.getByRole('tab', { name: failedLabel })
    ])

    await user.click(screen.getByRole('tab', { name: succeededLabel }))
    expect(baseProps.setSelectedFilter).toHaveBeenCalledWith('succeeded')
  })
})
