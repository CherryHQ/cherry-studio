import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { DIALOG_UNMOUNT_DELAY_MS } from '@cherrystudio/ui/utils'
import { toast } from '@renderer/services/toast'
import type { MarketplaceTemplate } from '@renderer/types/marketplace'

const mocks = vi.hoisted(() => ({
  createAgent: vi.fn(),
  openRoute: vi.fn(),
  wizardProps: undefined as any
}))

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal())
vi.mock('@renderer/components/resourceCatalog/dialogs/create', () => ({
  ResourceCreateWizard: (props: any) => {
    mocks.wizardProps = props
    return (
      <div data-testid="create-wizard" data-open={String(props.open)}>
        <button type="button" onClick={() => props.onOpenChange(false)}>
          close wizard
        </button>
      </div>
    )
  }
}))
vi.mock('@renderer/hooks/resourceCatalog', () => ({
  useAgentMutations: () => ({ createAgent: mocks.createAgent, isCreatingAgent: false })
}))
vi.mock('@renderer/services/mainWindowNavigation', () => ({ openRoute: mocks.openRoute }))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en-US' } })
}))

import { MarketplaceTemplates } from '../MarketplaceTemplates'

const template: MarketplaceTemplate = {
  id: 'pm',
  name: 'Product manager',
  description: 'Plan products',
  avatar: '👨‍💼',
  prompt: 'You plan products.',
  groups: []
}

function renderCard(item = template) {
  render(<MarketplaceTemplates items={[item]} query="" loading={false} error={null} retry={vi.fn()} active />)
}

function renderTemplates() {
  renderCard()
  fireEvent.click(screen.getByRole('button', { name: 'common.add: Product manager' }))
}

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  vi.useRealTimers()
  mocks.wizardProps = undefined
})

describe('MarketplaceTemplates create', () => {
  it('creates from the template and resolves the new agent id for the result page', async () => {
    mocks.createAgent.mockResolvedValue({ id: 'agent-new' })
    renderTemplates()

    expect(mocks.wizardProps.initialValues).toMatchObject({ name: 'Product manager', prompt: 'You plan products.' })
    await expect(
      mocks.wizardProps.onSubmit({ name: 'Product manager', modelId: 'p::m', agentType: 'pi-durable' })
    ).resolves.toBe('agent-new')
    // The wizard's result page confirms the create, so no toast repeats it.
    expect(toast.success).not.toHaveBeenCalled()
  })

  it("opens the new agent's conversation from the start action", () => {
    renderTemplates()

    mocks.wizardProps.onStartConversation('agent-new')

    expect(mocks.openRoute).toHaveBeenCalledExactlyOnceWith('/app/agents', { agentId: 'agent-new' })
  })

  it('keeps the wizard mounted after it closes so an edit dialog it opened survives', () => {
    vi.useFakeTimers()
    renderTemplates()

    fireEvent.click(screen.getByRole('button', { name: 'close wizard' }))
    act(() => {
      vi.advanceTimersByTime(DIALOG_UNMOUNT_DELAY_MS * 2)
    })

    expect(screen.getByTestId('create-wizard')).toHaveAttribute('data-open', 'false')
  })

  it('keeps the virtualized grid mounted when search query or category changes', () => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    )
    Element.prototype.scrollTo = vi.fn()
    try {
      const items: MarketplaceTemplate[] = [
        { ...template, id: 'pm', name: 'Product manager', groups: ['General'] },
        { ...template, id: 'dev', name: 'Code reviewer', groups: ['Coding'] }
      ]
      const { rerender } = render(
        <MarketplaceTemplates
          items={items}
          query=""
          category=""
          categories={['General', 'Coding']}
          onCategoryChange={vi.fn()}
          loading={false}
          error={null}
          retry={vi.fn()}
          active
        />
      )
      const gridBefore = screen.getByTestId('marketplace-virtual-grid')

      rerender(
        <MarketplaceTemplates
          items={items}
          query="Code"
          category="Coding"
          categories={['General', 'Coding']}
          onCategoryChange={vi.fn()}
          loading={false}
          error={null}
          retry={vi.fn()}
          active
        />
      )
      const gridAfter = screen.getByTestId('marketplace-virtual-grid')
      expect(gridAfter).toBe(gridBefore)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('MarketplaceTemplates description', () => {
  const copyName = 'marketplace.copy_description: Product manager'
  const copyInstructionsName = 'marketplace.copy_instructions: Product manager'

  it('leaves the description selectable outside the details button', async () => {
    const user = userEvent.setup()
    renderCard()
    const description = screen.getByText(template.description)
    expect(description.closest('button')).toBeNull()
    expect(description).toHaveClass('select-text')
    await user.click(description)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('copies the full description with feedback without opening details or creation', async () => {
    const user = userEvent.setup()
    const description = 'Plan products and coordinate releases. '.repeat(12) + '\n  Include the final milestone.'
    renderCard({ ...template, description })
    const copy = screen.getByRole('button', { name: copyName })
    await user.click(copy)
    expect(await navigator.clipboard.readText()).toBe(description)
    expect(toast.success).toHaveBeenCalledWith('message.copy.success')
    expect(copy).toHaveAttribute('title', 'common.copied')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.queryByTestId('create-wizard')).not.toBeInTheDocument()
  })

  it('reports a rejected clipboard write without showing success', async () => {
    const user = userEvent.setup()
    const write = vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValueOnce(new Error('Denied'))
    try {
      renderCard()
      const copy = screen.getByRole('button', { name: copyName })
      await user.click(copy)
      expect(toast.error).toHaveBeenCalledWith('common.copy_failed')
      expect(toast.success).not.toHaveBeenCalled()
      expect(copy).toHaveAttribute('title', 'marketplace.copy_description')
    } finally {
      write.mockRestore()
    }
  })

  it.each(['', '  \t\n'])('preserves prompt whitespace when description is %j', async (description) => {
    const user = userEvent.setup()
    const prompt = 'Plan products.\n\n  Review releases.'
    renderCard({ ...template, description, prompt })
    const copy = screen.getByRole('button', { name: copyInstructionsName })
    expect(copy).toHaveAttribute('title', 'marketplace.copy_instructions')
    expect(screen.queryByRole('button', { name: copyName })).not.toBeInTheDocument()
    await user.click(copy)
    expect(copy).toHaveAttribute('title', 'common.copied')
    expect(await navigator.clipboard.readText()).toBe(prompt)
  })

  it('omits copy when both fields are empty', () => {
    renderCard({ ...template, description: '', prompt: '' })
    expect(screen.getByRole('button', { name: 'common.add: Product manager' })).toBeEnabled()
    expect(screen.queryByRole('button', { name: copyName })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: copyInstructionsName })).not.toBeInTheDocument()
  })

  it.each(['', '  \t\n'])(
    'labels and copies full instructions in details when description is %j',
    async (description) => {
      const user = userEvent.setup()
      const prompt = '  Plan products.\n\n  Review releases.\n'.repeat(40)
      renderCard({ ...template, description, prompt })
      await user.click(screen.getByText(template.name))
      const dialog = within(screen.getByRole('dialog'))
      const copy = dialog.getByRole('button', { name: 'marketplace.copy_instructions' })
      expect(copy).toHaveTextContent('marketplace.copy_instructions')
      expect(dialog.queryByRole('button', { name: 'marketplace.copy_description' })).not.toBeInTheDocument()

      await user.click(copy)
      expect(await navigator.clipboard.readText()).toBe(prompt)
      expect(toast.success).toHaveBeenCalledWith('message.copy.success')
      expect(dialog.getByRole('button', { name: 'common.copied' })).toBeVisible()
    }
  )

  it('allows selection and copying in details and restores focus before adding', async () => {
    const user = userEvent.setup()
    renderCard()
    const opener = screen.getByRole('button', { name: 'Product manager Plan products' })
    await user.click(screen.getByText(template.name))
    const dialog = within(screen.getByRole('dialog'))
    expect(dialog.getByText(template.description, { selector: 'p.select-text' })).toBeVisible()
    expect(dialog.getByText(template.prompt)).toHaveClass('select-text')
    await user.click(dialog.getByRole('button', { name: 'marketplace.copy_description' }))
    expect(await navigator.clipboard.readText()).toBe(template.description)
    expect(toast.success).toHaveBeenCalledWith('message.copy.success')
    await user.keyboard('{Escape}')
    await waitFor(() => expect(opener).toHaveFocus())
    await user.click(screen.getByRole('button', { name: 'common.add: Product manager' }))
    expect(screen.getByTestId('create-wizard')).toHaveAttribute('data-open', 'true')
  })
})
