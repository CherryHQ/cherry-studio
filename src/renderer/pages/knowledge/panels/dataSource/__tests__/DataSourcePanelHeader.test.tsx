import '@testing-library/jest-dom/vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'

import DataSourcePanelHeader from '../DataSourcePanelHeader'

vi.mock('@renderer/utils/time', () => ({
  formatRelativeTime: () => '刚刚'
}))

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal<typeof CherryStudioUi>())

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { language: 'zh-CN' },
    t: (key: string, opts?: Record<string, unknown>) => {
      if (key === 'knowledge.data_source.bulk.selected_count') return `已选 ${opts?.count}`
      if (key === 'knowledge.meta.updated_at') return `更新于 ${opts?.time}`
      if (key === 'knowledge.data_source.bulk.loaded_only_hint') return `仅已加载，共 ${opts?.total} 项`
      return (
        (
          {
            'knowledge.data_source.bulk.cancel': '取消',
            'knowledge.data_source.bulk.reindex': '重新索引',
            'knowledge.data_source.bulk.delete': '删除',
            'knowledge.data_source.toolbar.add': '添加'
          } as Record<string, string>
        )[key] ?? key
      )
    }
  })
}))

const baseProps = {
  total: 5,
  loadedCount: 5,
  selectedCount: 0,
  updatedAt: '2026-06-16T00:00:00.000Z',
  onBulkReindex: vi.fn(),
  onBulkDelete: vi.fn(),
  onAdd: vi.fn()
}

describe('DataSourcePanelHeader', () => {
  it('warns that a selection only covers loaded rows when unloaded pages remain', () => {
    const { rerender } = render(
      <DataSourcePanelHeader {...baseProps} total={200} loadedCount={50} selectedCount={50} />
    )

    expect(screen.getByText('仅已加载，共 200 项')).toBeInTheDocument()

    // Fully loaded (total === loadedCount): no hint.
    rerender(<DataSourcePanelHeader {...baseProps} total={50} loadedCount={50} selectedCount={50} />)

    expect(screen.queryByText('仅已加载，共 50 项')).not.toBeInTheDocument()
  })

  it('invokes bulk callbacks from the selected-state toolbar', () => {
    const onBulkReindex = vi.fn()
    const onBulkDelete = vi.fn()

    render(
      <DataSourcePanelHeader
        {...baseProps}
        selectedCount={1}
        onBulkReindex={onBulkReindex}
        onBulkDelete={onBulkDelete}
      />
    )

    fireEvent.click(screen.getByRole('button', { name: '重新索引' }))
    fireEvent.click(screen.getByRole('button', { name: '删除' }))

    expect(onBulkReindex).toHaveBeenCalledTimes(1)
    expect(onBulkDelete).toHaveBeenCalledTimes(1)
  })

  it('add-source popup announces a menu and drives it with the keyboard', async () => {
    const onAdd = vi.fn()
    const user = userEvent.setup()
    render(<DataSourcePanelHeader {...baseProps} onAdd={onAdd} />)

    const trigger = screen.getByRole('button', { name: '添加' })
    expect(trigger).toHaveAttribute('aria-haspopup', 'menu')
    expect(trigger).toHaveAttribute('aria-expanded', 'false')

    await user.click(trigger)
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    const menu = await screen.findByRole('menu')
    expect(document.getElementById(trigger.getAttribute('aria-controls') as string)).toBe(menu)
    const items = screen.getAllByRole('menuitem')
    expect(items).toHaveLength(4)
    await waitFor(() => expect(items[0]).toHaveFocus())
    expect(menu).toContainElement(document.activeElement as HTMLElement)

    await user.keyboard('{ArrowDown}')
    expect(items[1]).toHaveFocus()
    await user.keyboard('{End}')
    expect(items[3]).toHaveFocus()
    await user.keyboard('{ArrowDown}')
    expect(items[0]).toHaveFocus()

    await user.keyboard('{ArrowDown}{Enter}')
    expect(onAdd).toHaveBeenCalledWith('note')
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument())
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(trigger).toHaveFocus()
  })

  it('closes the add-source menu with Escape and returns focus to the trigger', async () => {
    const onAdd = vi.fn()
    const user = userEvent.setup()
    render(<DataSourcePanelHeader {...baseProps} onAdd={onAdd} />)

    const trigger = screen.getByRole('button', { name: '添加' })
    await user.click(trigger)
    await screen.findByRole('menu')

    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument())
    expect(onAdd).not.toHaveBeenCalled()
    expect(trigger).toHaveFocus()
  })
})
