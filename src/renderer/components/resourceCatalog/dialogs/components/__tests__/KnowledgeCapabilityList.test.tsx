import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'

import { KnowledgeCapabilityList } from '../KnowledgeCapabilityList'

const mocks = vi.hoisted(() => ({
  bases: [] as { id: string; name: string; groupId?: string | null; itemCount?: number; createdAt?: string }[],
  groups: [] as { id: string; name: string }[]
}))

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal<typeof CherryStudioUi>())
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => (key === 'models.group.ungrouped' ? 'Ungrouped' : key) })
}))
vi.mock('@renderer/hooks/useKnowledgeBase', () => ({
  useKnowledgeBases: () => ({
    bases: mocks.bases,
    isLoading: false
  }),
  useCreateKnowledgeBase: () => ({ createBase: vi.fn(), isCreating: false })
}))
vi.mock('@renderer/hooks/useGroups', () => ({ useGroups: () => ({ groups: mocks.groups }) }))
vi.mock('@renderer/components/knowledge/CreateKnowledgeBaseDialog', () => ({
  default: ({ open, onCreated }: { open: boolean; onCreated: (base: { id: string }) => void }) =>
    open ? (
      <div role="dialog" aria-label="new knowledge base">
        <button type="button" onClick={() => onCreated({ id: 'kb-new' })}>
          create
        </button>
      </div>
    ) : null
}))

beforeAll(() => {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  HTMLElement.prototype.hasPointerCapture ??= () => false
  HTMLElement.prototype.releasePointerCapture ??= () => {}
  HTMLElement.prototype.scrollIntoView = () => {}
})

function Harness({ initialSelectedIds = ['kb-docs'] }: { initialSelectedIds?: string[] }) {
  const [selectedIds, setSelectedIds] = useState(initialSelectedIds)
  return (
    <>
      <KnowledgeCapabilityList selectedIds={selectedIds} onSelectedIdsChange={setSelectedIds} portalContainer={null} />
      <output data-testid="selected">{selectedIds.join(',')}</output>
    </>
  )
}

describe('KnowledgeCapabilityList', () => {
  beforeEach(() => {
    mocks.bases = [
      { id: 'kb-docs', name: 'Docs', groupId: null, itemCount: 3, createdAt: '2024-01-01' },
      { id: 'kb-alpha', name: 'Alpha', groupId: null, itemCount: 1, createdAt: '2025-01-01' }
    ]
    mocks.groups = []
  })

  it('shows the Ungrouped section even when no named groups exist', () => {
    render(<Harness />)
    expect(screen.getByRole('switch', { name: 'Ungrouped common.select_all' })).toBeInTheDocument()
    expect(screen.getByRole('switch', { name: 'Docs' })).toBeInTheDocument()
  })

  it('keeps group order and interleaves orphaned and ungrouped bases in their original order', () => {
    mocks.groups = [
      { id: 'named-ungrouped', name: 'Ungrouped' },
      { id: 'engineering', name: 'Engineering' },
      { id: 'empty', name: 'Empty' }
    ]
    mocks.bases = [
      { id: 'a', name: 'Orphan', groupId: 'missing' },
      { id: 'b', name: 'Scratchpad', groupId: null },
      { id: 'c', name: 'API', groupId: 'engineering' },
      { id: 'd', name: 'Named group member', groupId: 'named-ungrouped' }
    ]
    render(<Harness />)

    const sections = screen.getAllByRole('region')
    expect(sections[0]).toHaveAccessibleName('Ungrouped')
    expect(sections[1]).toHaveAccessibleName('Engineering')
    expect(sections[2]).toHaveAccessibleName('Ungrouped')
    expect(sections).toHaveLength(3)
    expect(within(sections[0]).getByRole('switch', { name: 'Named group member' })).toBeInTheDocument()
    expect(within(sections[1]).getByRole('switch', { name: 'API' })).toBeInTheDocument()
    expect(
      within(sections[2])
        .getAllByRole('switch')
        .map((item) => item.getAttribute('aria-label'))
    ).toEqual([null, 'Orphan', 'Scratchpad'])
  })

  it('searches by group and member name while toggling every member of the visible group', async () => {
    const user = userEvent.setup()
    mocks.groups = [
      { id: 'engineering', name: 'Engineering' },
      { id: 'support', name: 'Support' }
    ]
    mocks.bases = [
      { id: 'a1', name: 'Architecture', groupId: 'engineering' },
      { id: 'a2', name: 'API', groupId: 'engineering' },
      { id: 'b1', name: 'Runbook', groupId: 'support' }
    ]
    render(<Harness initialSelectedIds={['b1', 'missing']} />)

    const search = screen.getByRole('textbox', { name: 'library.config.knowledge.search' })
    await user.type(search, 'Engineering')
    expect(screen.getByRole('region', { name: 'Engineering' })).toBeInTheDocument()
    expect(screen.getByRole('switch', { name: 'Architecture' })).toBeInTheDocument()
    expect(screen.getByRole('switch', { name: 'API' })).toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'Support' })).not.toBeInTheDocument()

    await user.clear(search)
    await user.type(search, 'Architecture')
    expect(screen.getByRole('switch', { name: 'Architecture' })).toBeInTheDocument()
    expect(screen.queryByRole('switch', { name: 'API' })).not.toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'Support' })).not.toBeInTheDocument()

    const selectAll = screen.getByRole('switch', { name: 'Engineering common.select_all' })
    await user.click(selectAll)
    expect(selectAll).toBeChecked()
    expect(screen.getByTestId('selected')).toHaveTextContent(/^b1,missing,a1,a2$/)
    await user.click(selectAll)
    expect(selectAll).not.toBeChecked()
    expect(screen.getByTestId('selected')).toHaveTextContent(/^b1,missing$/)

    await user.clear(search)
    await user.type(search, 'nothing matches')
    expect(screen.getByText('common.no_results')).toBeInTheDocument()
    expect(screen.queryByRole('region')).not.toBeInTheDocument()
  })

  it('keeps linked order and supports name and newest sorting in the replacement capability list', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    const order = () =>
      screen
        .getAllByRole('switch')
        .map((item) => item.getAttribute('aria-label'))
        .filter((name) => name === 'Docs' || name === 'Alpha')
    expect(order()).toEqual(['Docs', 'Alpha'])
    await user.click(screen.getByRole('combobox', { name: 'library.config.knowledge.sort' }))
    await user.click(screen.getByRole('option', { name: 'library.config.knowledge.sort_name' }))
    expect(order()).toEqual(['Alpha', 'Docs'])
    await user.click(screen.getByRole('combobox', { name: 'library.config.knowledge.sort' }))
    await user.click(screen.getByRole('option', { name: 'library.config.knowledge.sort_created' }))
    expect(order()).toEqual(['Alpha', 'Docs'])
  })

  it('only offers creating a knowledge base, and links the one created from here', async () => {
    const user = userEvent.setup()
    render(<Harness />)

    await user.click(screen.getByRole('button', { name: 'library.config.knowledge.add' }))
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['knowledge.add.title'])
    await user.click(screen.getByRole('menuitem', { name: 'knowledge.add.title' }))
    await user.click(screen.getByRole('button', { name: 'create' }))

    expect(screen.getByTestId('selected')).toHaveTextContent('kb-docs,kb-new')
  })
})
