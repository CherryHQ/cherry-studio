// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { installDndDomStubs } from '@test-mocks/dndDomStubs'
import { act, fireEvent, render, screen } from '@testing-library/react'
import type * as ReactI18next from 'react-i18next'
import { beforeAll, describe, expect, it, vi } from 'vitest'

vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: (options: { count: number; estimateSize: (index: number) => number }) => ({
    getVirtualItems: () =>
      Array.from({ length: options.count }, (_, index) => ({
        index,
        key: `row-${index}`,
        start: index * 40,
        size: 40
      })),
    getTotalSize: () => options.count * 40,
    measure: vi.fn(),
    measureElement: vi.fn(),
    scrollElement: null,
    scrollToIndex: vi.fn()
  }),
  defaultRangeExtractor: (range: { startIndex: number; endIndex: number }) =>
    Array.from({ length: range.endIndex - range.startIndex + 1 }, (_, i) => range.startIndex + i)
}))

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof ReactI18next>()
  return { ...actual, useTranslation: () => ({ t: (key: string) => key }) }
})

import { ResourceList, useResourceListActions, useResourceListRowState } from '../ResourceList'
import type { ResourceListItemBase } from '../ResourceListContext'

beforeAll(installDndDomStubs)

type TestItem = ResourceListItemBase & { kind: string }

const ITEMS: TestItem[] = [
  { id: 'alpha', name: 'Alpha', kind: 'session' },
  { id: 'beta', name: 'Beta', kind: 'session' }
]

function RenameProbe() {
  const actions = useResourceListActions()
  return (
    <button type="button" onClick={() => actions.startRename('alpha')}>
      Rename alpha
    </button>
  )
}

function Row({ item }: { item: TestItem }) {
  const rowState = useResourceListRowState(item.id)
  return (
    <ResourceList.Item item={item}>
      <ResourceList.RenameField item={item} aria-label={`Rename ${item.name}`} />
      {!rowState.renaming && <span>{item.name}</span>}
    </ResourceList.Item>
  )
}

describe('ResourceList rename focus return (fix/26145)', () => {
  it('returns focus to the listbox on Escape', async () => {
    const Provider = ResourceList.Provider<TestItem>
    render(
      <Provider items={ITEMS}>
        <ResourceList.Frame>
          <RenameProbe />
          <ResourceList.VirtualItems<TestItem> renderItem={(item) => <Row item={item} />} />
        </ResourceList.Frame>
      </Provider>
    )

    fireEvent.click(screen.getByRole('button', { name: 'Rename alpha' }))
    const input = screen.getByLabelText<HTMLInputElement>('Rename Alpha')
    expect(input).toBeInTheDocument()

    // Focus the input as the real rename flow does, then Escape.
    input.focus()
    fireEvent.keyDown(input, { key: 'Escape' })

    expect(screen.queryByLabelText('Rename Alpha')).not.toBeInTheDocument()

    await act(async () => {
      await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()))
    })

    expect(screen.getByRole('listbox')).toHaveFocus()
    expect(document.activeElement).not.toBe(document.body)
  })

  it('returns focus to the listbox on Enter commit', async () => {
    const Provider = ResourceList.Provider<TestItem>
    render(
      <Provider items={ITEMS}>
        <ResourceList.Frame>
          <RenameProbe />
          <ResourceList.VirtualItems<TestItem> renderItem={(item) => <Row item={item} />} />
        </ResourceList.Frame>
      </Provider>
    )

    fireEvent.click(screen.getByRole('button', { name: 'Rename alpha' }))
    const input = screen.getByLabelText<HTMLInputElement>('Rename Alpha')
    input.focus()
    fireEvent.change(input, { target: { value: 'Alpha renamed' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    await act(async () => {
      await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()))
    })

    expect(screen.getByRole('listbox')).toHaveFocus()
  })

  it('returns focus to the listbox when blur commits and focus would land on <body>', async () => {
    const Provider = ResourceList.Provider<TestItem>
    render(
      <Provider items={ITEMS}>
        <ResourceList.Frame>
          <RenameProbe />
          <ResourceList.VirtualItems<TestItem> renderItem={(item) => <Row item={item} />} />
        </ResourceList.Frame>
      </Provider>
    )

    fireEvent.click(screen.getByRole('button', { name: 'Rename alpha' }))
    const input = screen.getByLabelText<HTMLInputElement>('Rename Alpha')
    input.focus()
    expect(input).toHaveFocus()

    // Blur with no deliberate focus target: the input unmounts on commit.
    fireEvent.blur(input)

    expect(screen.queryByLabelText('Rename Alpha')).not.toBeInTheDocument()

    await act(async () => {
      await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()))
    })

    expect(screen.getByRole('listbox')).toHaveFocus()
    expect(document.activeElement).not.toBe(document.body)
  })

  it('does not steal focus the user moved elsewhere before the restore frame', async () => {
    const Provider = ResourceList.Provider<TestItem>
    render(
      <Provider items={ITEMS}>
        <ResourceList.Frame>
          <RenameProbe />
          <ResourceList.VirtualItems<TestItem> renderItem={(item) => <Row item={item} />} />
        </ResourceList.Frame>
      </Provider>
    )

    fireEvent.click(screen.getByRole('button', { name: 'Rename alpha' }))
    const input = screen.getByLabelText<HTMLInputElement>('Rename Alpha')
    input.focus()
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(screen.queryByLabelText('Rename Alpha')).not.toBeInTheDocument()

    // The user deliberately moves focus before the restoration frame runs.
    const elsewhere = screen.getByRole('button', { name: 'Rename alpha' })
    elsewhere.focus()
    expect(elsewhere).toHaveFocus()

    await act(async () => {
      await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()))
    })

    expect(elsewhere).toHaveFocus()
    expect(screen.getByRole('listbox')).not.toHaveFocus()
  })
})
