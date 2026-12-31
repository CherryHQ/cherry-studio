import { MockUseDataApiUtils, mockUseQuery } from '@test-mocks/renderer/useDataApi'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { TFunction } from 'i18next'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { DIALOG_UNMOUNT_DELAY_MS } from '@cherrystudio/ui/utils'
import { toast } from '@renderer/services/toast'
import type { MarketplaceTemplate } from '@renderer/types/marketplace'
import { AGENTS_MAX_LIMIT } from '@shared/data/api/schemas/agents'

const mocks = vi.hoisted(() => ({
  createAgent: vi.fn(),
  ipcRequest: vi.fn(),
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
vi.mock('@renderer/ipc', () => ({ ipcApi: { request: mocks.ipcRequest } }))
vi.mock('@renderer/services/mainWindowNavigation', () => ({ openRoute: mocks.openRoute }))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en-US' } })
}))

import { buildCherryAssistantEntry } from '../marketplaceTemplateCatalog'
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

it('shows loading only for the first read and keeps retry and empty results distinct', () => {
  const retry = vi.fn()
  const props = { active: true, query: '', retry, error: null, loading: true }
  const { rerender } = render(<MarketplaceTemplates {...props} items={[]} />)
  expect(screen.getByRole('status', { name: 'common.loading' })).toBeVisible()
  expect(screen.queryByText('marketplace.no_results')).toBeNull()

  rerender(<MarketplaceTemplates {...props} items={[template]} />)
  expect(screen.getByText('Product manager')).toBeVisible()
  expect(screen.queryByRole('status', { name: 'common.loading' })).toBeNull()

  rerender(<MarketplaceTemplates {...props} items={[]} loading={false} error={new Error('offline')} />)
  fireEvent.click(within(screen.getByRole('alert')).getByRole('button', { name: 'common.retry' }))
  expect(retry).toHaveBeenCalledOnce()
  rerender(<MarketplaceTemplates {...props} items={[]} loading={false} />)
  expect(screen.getByText('marketplace.no_results')).toBeVisible()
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
    await user.click(screen.getByRole('button', { name: 'marketplace.copy_instructions: Product manager' }))
    expect(await navigator.clipboard.readText()).toBe(prompt)
  })

  it('omits copy when both fields are empty', () => {
    renderCard({ ...template, description: '', prompt: '' })
    expect(screen.getByRole('button', { name: 'common.add: Product manager' })).toBeEnabled()
    expect(screen.queryByRole('button', { name: copyName })).not.toBeInTheDocument()
  })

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

describe('MarketplaceTemplates Cherry Assistant', () => {
  const entry = buildCherryAssistantEntry(((key: string) => key) as TFunction)
  const agent = (role: string) => ({ id: role, name: role, type: 'pi-durable', configuration: { builtin_role: role } })
  const addName = `common.add: ${entry.name}`
  const addedName = `marketplace.added: ${entry.name}`

  /** Serves the active Agents like the Data API, by role and page, now and after the next refetch. */
  function setAgents(roles: string[], afterRefetch = roles) {
    const serve = (list: string[]) => {
      mockUseQuery.mockImplementation(((
        _path: string,
        { query }: { query: { builtinRole?: string; limit?: number } }
      ) => {
        const matched = list.filter((role) => !query.builtinRole || role === query.builtinRole)
        const items = matched.slice(0, query.limit ?? AGENTS_MAX_LIMIT).map(agent)
        return { data: { items, total: matched.length, page: 1 }, refetch: async () => serve(afterRefetch) }
      }) as never)
    }
    serve(roles)
  }

  it.each([
    ['no Agent', []],
    ['only Cherry Support', ['support']]
  ])('adds the Assistant with one click and no wizard when there is %s', async (_name, active) => {
    const user = userEvent.setup()
    setAgents(active, [...active, 'assistant'])
    const request = Promise.withResolvers<{ agentId: string; outcome: string }>()
    mocks.ipcRequest.mockReturnValueOnce(request.promise)
    renderCard(entry)

    await user.click(screen.getByRole('button', { name: addName }))

    expect(mocks.ipcRequest.mock.calls).toEqual([['ai.agent.assistant.add_back', { createSession: true }]])
    expect(screen.queryByTestId('create-wizard')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: addName })).toBeDisabled()

    await act(async () => request.resolve({ agentId: 'assistant', outcome: 'restored' }))

    expect(screen.getByRole('button', { name: addedName })).toBeDisabled()
    expect(toast.success).toHaveBeenCalledExactlyOnceWith('common.add_success')
  })

  it.each([
    ['alone', []],
    ['behind a full page of other Agents', Array<string>(AGENTS_MAX_LIMIT).fill('custom')]
  ])('shows Added and offers nothing to add while the Assistant is active %s', async (_name, others) => {
    const user = userEvent.setup()
    setAgents([...others, 'assistant'])
    renderCard(entry)
    expect(screen.getByRole('button', { name: addedName })).toBeDisabled()
    expect(screen.queryByRole('button', { name: addName })).not.toBeInTheDocument()

    await user.click(screen.getByText(entry.name))
    expect(within(screen.getByRole('dialog')).getByRole('button', { name: 'marketplace.added' })).toBeDisabled()
  })

  it('does not offer Add before it knows which Agents are active', () => {
    MockUseDataApiUtils.mockQueryLoading('/agents')
    renderCard(entry)
    expect(screen.getByRole('button', { name: addName })).toBeDisabled()
  })

  it('reports a failed add and lets the user try again', async () => {
    const user = userEvent.setup()
    setAgents([])
    mocks.ipcRequest.mockRejectedValueOnce(new Error('restore failed'))
    renderCard(entry)

    await user.click(screen.getByRole('button', { name: addName }))

    expect(toast.error).toHaveBeenCalledExactlyOnceWith('agent.add.error.failed')
    expect(toast.success).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: addName })).toBeEnabled()
  })

  it('adds from the detail view, which stays open and shows the result', async () => {
    const user = userEvent.setup()
    setAgents([], ['assistant'])
    mocks.ipcRequest.mockResolvedValueOnce({ agentId: 'assistant', outcome: 'created' })
    renderCard(entry)

    await user.click(screen.getByText(entry.name))
    const dialog = within(screen.getByRole('dialog'))
    await user.click(dialog.getByRole('button', { name: 'common.add' }))

    expect(mocks.ipcRequest).toHaveBeenCalledOnce()
    expect(await dialog.findByRole('button', { name: 'marketplace.added' })).toBeDisabled()
    expect(screen.queryByTestId('create-wizard')).not.toBeInTheDocument()
  })

  it.each([
    ['a Cherry avatar', entry, 0],
    ['an emoji', template, 1]
  ])('draws %s in the card and in the detail view', async (_name, item, emojiIcons) => {
    const user = userEvent.setup()
    setAgents([])
    renderCard(item)
    // A Cherry avatar is an SVG with no text. An emoji stays in EmojiIcon, which fills its rounded box.
    const expectAvatar = (scope: HTMLElement) => {
      expect(scope).not.toHaveTextContent('cherry-ip:')
      expect(scope.querySelectorAll('[data-cherry-ip-outfit="cloud"]')).toHaveLength(1 - emojiIcons)
      const icons = scope.querySelectorAll<HTMLElement>('[data-slot="emoji-icon"]')
      expect(icons).toHaveLength(emojiIcons)
      icons.forEach((icon) => {
        expect(icon).toHaveTextContent(item.avatar)
        expect(icon.style.width).toBe('')
        expect(icon.style.borderRadius).toBe('')
      })
    }

    expectAvatar(screen.getByTestId('marketplace-card'))
    await user.click(screen.getByText(item.name))
    expectAvatar(screen.getByRole('dialog'))
  })
})
