import { fireEvent, render, screen } from '@testing-library/react'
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
  freeOnly: false,
  setFreeOnly: vi.fn(),
  freeModelCount: 2,
  typeCounts: emptyTypeCounts,
  failedModelCount: 0,
  totalFailedModelCount: 0,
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

  it('shows a counted Free toggle independent of the type tabs', () => {
    const { rerender } = render(<ModelListHeader {...baseProps} />)
    fireEvent.click(screen.getByRole('button', { name: 'settings.models.filter.label' }))
    const toggle = screen.getByRole('button', { name: 'settings.models.filter.free', pressed: false })
    expect(toggle).toHaveTextContent('2')
    fireEvent.click(toggle)
    expect(baseProps.setFreeOnly).toHaveBeenCalledWith(true)
    rerender(<ModelListHeader {...baseProps} freeOnly />)
    fireEvent.click(screen.getByRole('button', { name: 'settings.models.filter.free', pressed: true }))
    expect(baseProps.setFreeOnly).toHaveBeenLastCalledWith(false)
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

  it('shows the failed-model filter only when the latest check found failures', () => {
    const { rerender } = render(<ModelListHeader {...baseProps} />)

    fireEvent.click(screen.getByRole('button', { name: 'settings.models.filter.label' }))
    expect(screen.queryByRole('tab', { name: 'settings.models.check.filter_failed' })).not.toBeInTheDocument()

    rerender(<ModelListHeader {...baseProps} failedModelCount={2} totalFailedModelCount={2} />)
    expect(screen.getByRole('tab', { name: 'settings.models.check.filter_failed' })).toBeInTheDocument()
    rerender(<ModelListHeader {...baseProps} freeOnly totalFailedModelCount={2} />)
    expect(screen.getByRole('tab', { name: 'settings.models.check.filter_failed' })).toHaveTextContent('0')
  })
})
