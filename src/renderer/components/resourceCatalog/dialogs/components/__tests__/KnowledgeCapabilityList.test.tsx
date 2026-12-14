import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { beforeAll, describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'

import { KnowledgeCapabilityList } from '../KnowledgeCapabilityList'

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal<typeof CherryStudioUi>())
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}))
const knowledgeHook = vi.hoisted(() => ({
  bases: [
    { id: 'kb-docs', name: 'Docs', itemCount: 3, createdAt: '2024-01-01' },
    { id: 'kb-alpha', name: 'Alpha', itemCount: 1, createdAt: '2025-01-01' }
  ]
}))

vi.mock('@renderer/hooks/useKnowledgeBase', () => ({
  useKnowledgeBases: () => ({
    bases: knowledgeHook.bases,
    isLoading: false
  }),
  useCreateKnowledgeBase: () => ({ createBase: vi.fn(), isCreating: false })
}))
vi.mock('@renderer/hooks/useGroups', () => ({ useGroups: () => ({ groups: [] }) }))
vi.mock('@renderer/components/knowledge/CreateKnowledgeBaseDialog', () => ({
  default: ({
    open,
    showEmbeddingModel,
    onCreated
  }: {
    open: boolean
    showEmbeddingModel?: boolean
    onCreated: (base: { id: string }) => void
  }) =>
    open ? (
      <div role="dialog" aria-label="new knowledge base" data-show-embedding={String(showEmbeddingModel)}>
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

function Harness() {
  const [selectedIds, setSelectedIds] = useState<string[]>(['kb-docs'])
  return (
    <>
      <KnowledgeCapabilityList selectedIds={selectedIds} onSelectedIdsChange={setSelectedIds} portalContainer={null} />
      <output data-testid="selected">{selectedIds.join(',')}</output>
    </>
  )
}

describe('KnowledgeCapabilityList', () => {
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

  it('opens create knowledge base directly without embedding model, and links the created base', async () => {
    const user = userEvent.setup()
    render(<Harness />)

    await user.click(screen.getByRole('button', { name: 'knowledge.add.title' }))
    expect(screen.getByRole('dialog', { name: 'new knowledge base' })).toHaveAttribute('data-show-embedding', 'false')
    await user.click(screen.getByRole('button', { name: 'create' }))

    expect(screen.getByTestId('selected')).toHaveTextContent('kb-docs,kb-new')
  })

  it('hides sort, search, and Enable all when there are no knowledge bases', () => {
    const previous = knowledgeHook.bases
    knowledgeHook.bases = []
    try {
      render(<Harness />)
      expect(screen.queryByRole('combobox', { name: 'library.config.knowledge.sort' })).not.toBeInTheDocument()
      expect(screen.queryByRole('textbox', { name: 'library.config.knowledge.search' })).not.toBeInTheDocument()
      expect(
        screen.queryByRole('switch', { name: 'library.config.agent.section.tools.skills_enable_all' })
      ).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'knowledge.add.title' })).toBeEnabled()
    } finally {
      knowledgeHook.bases = previous
    }
  })
})
