import '@testing-library/jest-dom/vitest'
import { MockCherrystudioUI } from '@test-mocks/renderer/CherrystudioUI'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createInstance } from 'i18next'
import { type ReactNode, type UIEvent, useState, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import csCz from '@renderer/i18n/locales/cs-cz.json'
import deDe from '@renderer/i18n/locales/de-de.json'
import elGr from '@renderer/i18n/locales/el-gr.json'
import enUs from '@renderer/i18n/locales/en-us.json'
import ptPt from '@renderer/i18n/locales/pt-pt.json'
import zhCn from '@renderer/i18n/locales/zh-cn.json'
import { toast } from '@renderer/services/toast'
import { formatRelativeTime } from '@renderer/utils/time'
import { KNOWLEDGE_ITEM_ERROR_DIRECTORY_NOT_MIGRATED, KnowledgeRelativePathSchema } from '@shared/data/types/knowledge'

import KnowledgeItemList from '../KnowledgeItemList'
import KnowledgeItemRow from '../KnowledgeItemRow'
import { createDirectoryItem, createFileItem, createNoteItem, createUrlItem } from './testUtils'

const mockUseQuery = vi.fn()
const mockUseSharedCacheValue = vi.fn()

vi.mock('@data/hooks/useDataApi', () => ({
  useQuery: (...args: unknown[]) => mockUseQuery(...args)
}))

vi.mock('@renderer/data/hooks/useCache', () => ({
  useSharedCacheValue: (...args: unknown[]) => mockUseSharedCacheValue(...args)
}))

vi.mock('@renderer/components/VirtualList', () => ({
  DynamicVirtualList: <T,>({
    list,
    children,
    keepMountedIndexes = [],
    onScroll
  }: {
    list: T[]
    children: (item: T) => ReactNode
    keepMountedIndexes?: readonly number[]
    onScroll?: (event: UIEvent<HTMLDivElement>) => void
  }) => {
    const [scrolled, setScrolled] = useState(false)
    return (
      <div
        role="rowgroup"
        onScroll={(event) => {
          setScrolled(true)
          onScroll?.(event)
        }}>
        {list.map((item, index) =>
          !scrolled || index === 0 || keepMountedIndexes.includes(index) ? (
            <div key={index}>{children(item)}</div>
          ) : null
        )}
      </div>
    )
  }
}))

vi.mock('@renderer/utils/time', () => ({
  formatRelativeTime: vi.fn(() => '刚刚')
}))

vi.mock('@renderer/utils/error', () => ({
  formatErrorMessageWithPrefix: (error: unknown, prefix: string) =>
    `${prefix}: ${error instanceof Error ? error.message : String(error)}`
}))

vi.mock('@cherrystudio/ui', async () => {
  const { NormalTooltip, Tooltip } = await import('@cherrystudio/ui/components/primitives/tooltip')

  return {
    Button: ({
      children,
      type = 'button',
      ...props
    }: {
      children: ReactNode
      type?: 'button' | 'submit' | 'reset'
      [key: string]: unknown
    }) => (
      <button type={type} {...props}>
        {children}
      </button>
    ),
    Checkbox: ({
      checked,
      onCheckedChange,
      'aria-label': ariaLabel
    }: {
      checked?: boolean | 'indeterminate'
      onCheckedChange?: (checked: boolean | 'indeterminate') => void
      'aria-label'?: string
    }) => (
      <input
        type="checkbox"
        aria-label={ariaLabel}
        checked={checked === true}
        onChange={(event) => onCheckedChange?.(event.target.checked)}
      />
    ),
    NormalTooltip,
    ScrollArea: MockCherrystudioUI.ScrollArea,
    Tooltip
  }
})

// The row's actions live behind a whole-row right-click menu (CommandContextMenu). Stub it as a
// wrapper that opens on contextMenu and renders the `contributions` as plain buttons so tests can
// open the menu with a right-click and click an action.
type StubMenuAction = {
  type: 'command' | 'submenu' | 'separator'
  id?: string
  label?: string
  destructive?: boolean
  run?: () => void
}

vi.mock('@renderer/components/command', async () => {
  const React = await import('react')

  return {
    CommandContextMenu: ({
      children,
      contributions = [],
      onOpenChange
    }: {
      children: ReactNode
      contributions?: StubMenuAction[]
      onOpenChange?: (open: boolean) => void
    }) => {
      const [open, setOpen] = React.useState(false)

      return (
        <>
          <div
            onContextMenu={(event) => {
              event.preventDefault()
              setOpen(true)
              onOpenChange?.(true)
            }}>
            {children}
          </div>
          {open ? (
            <div role="menu">
              {contributions
                .filter((item) => item.type === 'command')
                .map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      item.run?.()
                      setOpen(false)
                      onOpenChange?.(false)
                    }}>
                    {item.label}
                  </button>
                ))}
            </div>
          ) : null}
        </>
      )
    },
    // The hover "more" button opens the same item model on click. Stub it as a toggle on the
    // trigger (mirroring the real asChild) so tests can open the menu and click an action.
    CommandPopupMenu: ({ children, contributions = [] }: { children: ReactNode; contributions?: StubMenuAction[] }) => {
      const [open, setOpen] = React.useState(false)
      const trigger = React.isValidElement(children)
        ? // eslint-disable-next-line @eslint-react/no-clone-element -- Mirrors CommandPopupMenu's asChild trigger path.
          React.cloneElement(children as React.ReactElement<{ onClick?: (event: unknown) => void }>, {
            onClick: (event: unknown) => {
              ;(children.props as { onClick?: (event: unknown) => void }).onClick?.(event)
              setOpen((value) => !value)
            }
          })
        : children

      return (
        <>
          {trigger}
          {open ? (
            <div role="menu">
              {contributions
                .filter((item) => item.type === 'command')
                .map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      item.run?.()
                      setOpen(false)
                    }}>
                    {item.label}
                  </button>
                ))}
            </div>
          ) : null}
        </>
      )
    }
  }
})

vi.mock('react-i18next', () => ({
  useTranslation: vi.fn(() => ({
    i18n: {
      language: 'zh-CN'
    },
    t: (key: string, options?: Record<string, number>) => {
      if (key === 'knowledge.data_source.status.copying') {
        return `复制中 ${options?.percent}%`
      }
      const translations: Record<string, string> = {
        'knowledge.reindex.directory_blocked': '此文件夹包含单独添加的文档。',
        'knowledge.data_source.status.ready': '就绪',
        'knowledge.data_source.status.error': '失败',
        'knowledge.error.directory_not_migrated': '该文件夹内容迁移失败，请删除后重新上传。',
        'knowledge.data_source.status.embedding': '向量化中',
        'knowledge.data_source.status.chunking': '分块中',
        'knowledge.data_source.status.pending': '等待中',
        'knowledge.data_source.status.reading': '读取文档中',
        'knowledge.status.processing': '处理中',
        'knowledge.data_source.actions.preview_source': '预览原文',
        'knowledge.data_source.actions.view_chunks': '查看 Chunks',
        'knowledge.data_source.actions.reindex': '重新索引',
        'knowledge.data_source.actions.force_reindex': '强制重新索引',
        'knowledge.data_source.actions.delete': '删除',
        'knowledge.data_source.actions.cancel': '取消',
        'knowledge.data_source.status.queued': '排队中',
        'knowledge.data_source.status.cancelling': '取消中',
        'knowledge.data_source.delete_failed': '删除数据源失败',
        'knowledge.data_source.preview.failed': '预览原文失败',
        'knowledge.data_source.reindex_failed': '数据源重新索引失败',
        'knowledge.data_source.filters.file': '文件',
        'knowledge.data_source.filters.note': '笔记',
        'knowledge.data_source.filters.directory': '目录',
        'knowledge.data_source.filters.url': '链接',
        'knowledge.data_source.table.select_row': '选择行',
        'knowledge.data_source.table.open_row': '打开行',
        'common.more': '更多'
      }
      return translations[key] ?? key
    }
  }))
}))

const defaultHandlers = {
  selected: false,
  onToggleSelect: () => undefined,
  onClick: vi.fn(),
  onDelete: () => undefined,
  onPreviewSource: () => undefined,
  onReindex: () => undefined,
  onViewChunks: () => undefined
}

describe('KnowledgeItemRow', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(useTranslation).mockReset()
    vi.mocked(formatRelativeTime).mockReset()
    mockUseQuery.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: undefined
    })
    mockUseSharedCacheValue.mockReturnValue(undefined)
  })

  it('keeps focus on a real row outside the visible range until focus moves to another row', () => {
    const items = Array.from({ length: 6 }, (_, index) =>
      createNoteItem({ id: `note-${index}`, content: `Note ${index}` })
    )
    render(
      <KnowledgeItemList
        items={items}
        isLoading={false}
        hasMore={false}
        isLoadingMore={false}
        onLoadMore={() => undefined}
        selectedIds={new Set()}
        onToggleOne={() => undefined}
        onToggleAll={() => undefined}
        onActivate={() => undefined}
        onDelete={() => undefined}
        onPreviewSource={() => undefined}
        onReindex={() => undefined}
        onViewChunks={() => undefined}
      />
    )
    const row = screen.getByText('Note 5').closest<HTMLElement>('[role="row"]')!
    const checkbox = within(row).getByRole('checkbox')
    act(() => checkbox.focus())

    fireEvent.scroll(screen.getByRole('rowgroup'))

    expect(checkbox).toHaveFocus()
    expect(screen.getByText('Note 5')).toBeInTheDocument()
    const firstRow = screen.getByText('Note 0').closest<HTMLElement>('[role="row"]')!
    act(() => firstRow.focus())
    expect(firstRow).toHaveFocus()
    expect(screen.queryByText('Note 5')).not.toBeInTheDocument()
  })

  it.each([
    {
      language: 'de-DE',
      translation: deDe,
      item: createNoteItem({ id: 'note' }),
      type: 'Notizen',
      time: 'vor 2 Minuten'
    },
    {
      language: 'el-GR',
      translation: elGr,
      item: createUrlItem({ id: 'url' }),
      type: 'Διευθύνσεις URL',
      time: 'πριν από 2 λεπτά'
    }
  ])(
    'shows full $language values on hover in narrow cells without blocking row clicks',
    async ({ language, translation, item, type, time }) => {
      const i18n = createInstance()
      await i18n.init({ lng: language, keySeparator: false, resources: { [language]: { translation } } })
      const { useTranslation: useRealTranslation } = await vi.importActual<{ useTranslation: typeof useTranslation }>(
        'react-i18next'
      )
      vi.mocked(useTranslation).mockImplementation(() => useRealTranslation(undefined, { i18n }))
      const realTime = await vi.importActual<{ formatRelativeTime: typeof formatRelativeTime }>('@renderer/utils/time')
      vi.mocked(formatRelativeTime).mockImplementation(realTime.formatRelativeTime)

      using rect = vi.spyOn(Element.prototype, 'getBoundingClientRect')
      rect.mockImplementation(function (this: Element) {
        const isCell = this.getAttribute('role') === 'gridcell'
        const width = this.textContent === type ? (isCell ? 41 : 43) : isCell ? 62 : 75
        return new DOMRect(0, 0, width, 16)
      })

      const user = userEvent.setup()
      const onClick = vi.fn()
      render(
        <KnowledgeItemRow
          {...defaultHandlers}
          item={{ ...item, updatedAt: new Date(Date.now() - 120_000).toISOString() }}
          onClick={onClick}
        />
      )

      for (const value of [type, time]) {
        const cell = screen.getByRole('gridcell', { name: value })
        await user.hover(cell)
        expect((await screen.findByRole('tooltip')).textContent).toBe(value)
        await user.click(cell)
        await user.unhover(cell)
        await waitFor(() => expect(screen.queryByRole('tooltip')).not.toBeInTheDocument())
      }
      expect(onClick).toHaveBeenCalledTimes(2)
    }
  )

  it.each([89.613, 90.5])('keeps fitting cells silent and reveals overflow after resize to %s px', async (width) => {
    const observers = new Map<Element, () => void>()
    using observer = vi.spyOn(window, 'ResizeObserver')
    observer.mockImplementation(
      class {
        constructor(private callback: ResizeObserverCallback) {}
        observe(target: Element) {
          observers.set(target, () => this.callback([], this))
        }
        unobserve(target: Element) {
          observers.delete(target)
        }
        disconnect() {}
      }
    )
    using client = vi.spyOn(Element.prototype, 'clientWidth', 'get')
    using scroll = vi.spyOn(Element.prototype, 'scrollWidth', 'get')
    using rect = vi.spyOn(Element.prototype, 'getBoundingClientRect')
    const textWidth = 90.613
    let cellWidth = textWidth
    client.mockReturnValue(91)
    scroll.mockReturnValue(91)
    rect.mockImplementation(function (this: Element) {
      return new DOMRect(0, 0, this.getAttribute('role') === 'gridcell' ? cellWidth : textWidth, 16)
    })
    const user = userEvent.setup()
    render(<KnowledgeItemRow {...defaultHandlers} item={createNoteItem({ id: 'note' })} />)

    for (const name of ['笔记', '刚刚']) {
      const cell = screen.getByRole('gridcell', { name })
      await user.hover(cell)
      await new Promise((resolve) => setTimeout(resolve, 400))
      expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
      await user.unhover(cell)
    }

    await user.tab()
    expect(screen.getByRole('row')).toHaveFocus()
    await user.tab()
    expect(screen.getByRole('checkbox')).toHaveFocus()
    await user.tab()
    expect(screen.getByRole('button', { name: '更多' })).toHaveFocus()
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()

    cellWidth = width
    client.mockReturnValue(Math.round(width))
    act(() => observers.forEach((resize) => resize()))
    await user.hover(screen.getByRole('gridcell', { name: '笔记' }))
    expect(await screen.findByRole('tooltip')).toHaveTextContent('笔记')
  })

  it('updates the time tooltip when font metrics change in a fixed-width cell', async () => {
    const time = '39 minutes ago'
    vi.mocked(formatRelativeTime).mockReturnValue(time)
    const observers = new Map<Element, () => void>()
    using observer = vi.spyOn(window, 'ResizeObserver')
    observer.mockImplementation(
      class {
        constructor(private callback: ResizeObserverCallback) {}
        observe(target: Element) {
          observers.set(target, () => this.callback([], this))
        }
        unobserve() {}
        disconnect() {}
      }
    )
    let textWidth = 82.05
    using rect = vi.spyOn(Element.prototype, 'getBoundingClientRect')
    rect.mockImplementation(function (this: Element) {
      return new DOMRect(0, 0, this.getAttribute('role') === 'gridcell' ? 86.25 : textWidth, 16)
    })
    const user = userEvent.setup()
    render(<KnowledgeItemRow {...defaultHandlers} item={createNoteItem({ id: 'note' })} />)
    let cell = screen.getByRole('gridcell', { name: time })
    expect(cell).not.toHaveAttribute('tabindex')
    const label = cell.querySelector('span')!
    textWidth = 101.14
    act(() => observers.get(label)?.())
    cell = screen.getByRole('gridcell', { name: time })
    expect(cell).toHaveAttribute('tabindex', '0')
    await user.hover(cell)
    expect(await screen.findByRole('tooltip')).toHaveTextContent(time)
    await user.unhover(cell)
    await user.tab()
    await user.tab()
    await user.tab()
    expect(cell).toHaveFocus()
    expect(await screen.findByRole('tooltip')).toHaveTextContent(time)

    textWidth = 82.05
    act(() => observers.get(cell.querySelector('span')!)?.())
    expect(cell).toHaveFocus()
    expect(cell).toHaveAttribute('tabindex', '-1')
    await waitFor(() => expect(screen.queryByRole('tooltip')).not.toBeInTheDocument())
    await user.tab()
    expect(screen.getByRole('gridcell', { name: time })).not.toHaveAttribute('tabindex')
  })

  it('reveals the truncated type and update time on keyboard focus', async () => {
    using rect = vi.spyOn(Element.prototype, 'getBoundingClientRect')
    rect.mockImplementation(function (this: Element) {
      return new DOMRect(0, 0, this.getAttribute('role') === 'gridcell' ? 64 : 75, 16)
    })
    const user = userEvent.setup()
    const onClick = vi.fn()
    render(<KnowledgeItemRow {...defaultHandlers} item={createUrlItem({ id: 'url' })} onClick={onClick} />)

    await user.tab()
    expect(screen.getByRole('row')).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(onClick).toHaveBeenCalledTimes(1)
    await user.tab()
    expect(screen.getByRole('checkbox')).toHaveFocus()
    for (const value of ['链接', '刚刚']) {
      await user.tab()
      expect(screen.getByRole('gridcell', { name: value })).toHaveFocus()
      await waitFor(() => expect(screen.getByRole('tooltip')).toHaveTextContent(value))
      await user.keyboard('{Enter}')
    }
    expect(onClick).toHaveBeenCalledTimes(1)
    await user.tab()
    expect(screen.getByRole('button', { name: '更多' })).toHaveFocus()
    await waitFor(() => expect(screen.queryByRole('tooltip')).not.toBeInTheDocument())
  })

  it('keeps keyboard focus and restores the updated time tooltip across a resize round trip', async () => {
    const time = '6 minutes ago'
    vi.mocked(formatRelativeTime).mockReturnValue(time)
    const resize = new Map<Element, () => void>()
    using observer = vi.spyOn(window, 'ResizeObserver')
    observer.mockImplementation(
      class {
        constructor(private callback: ResizeObserverCallback) {}
        observe(target: Element) {
          resize.set(target, () => this.callback([], this))
        }
        unobserve() {}
        disconnect() {}
      }
    )
    let cellWidth = 68.72
    using rect = vi.spyOn(Element.prototype, 'getBoundingClientRect')
    rect.mockImplementation(function (this: Element) {
      const width = this.getAttribute('role') === 'gridcell' && this.textContent === time ? cellWidth : 76.48
      return new DOMRect(0, 0, width, 16)
    })
    const user = userEvent.setup()
    render(<KnowledgeItemRow {...defaultHandlers} item={createNoteItem({ id: 'note' })} />)

    const cell = screen.getByRole('gridcell', { name: time })
    const resizeCell = resize.get(cell)
    if (!resizeCell) throw new Error('The updated time cell is not observed for resizes')
    await user.tab()
    await user.tab()
    await user.tab()
    expect(cell).toHaveFocus()
    expect(await screen.findByRole('tooltip')).toHaveTextContent(time)

    cellWidth = 79.97
    act(resizeCell)
    expect(screen.getByRole('gridcell', { name: time })).toHaveFocus()
    await waitFor(() => expect(screen.queryByRole('tooltip')).not.toBeInTheDocument())

    cellWidth = 68.82
    act(resizeCell)
    expect(screen.getByRole('gridcell', { name: time })).toHaveFocus()
    expect(await screen.findByRole('tooltip')).toHaveTextContent(time)
    await user.tab()
    expect(screen.getByRole('button', { name: '更多' })).toHaveFocus()

    cellWidth = 79.97
    act(resizeCell)
    await user.tab({ shift: true })
    expect(screen.getByRole('checkbox', { name: '选择行' })).toHaveFocus()
  })

  it('renders the file title from the knowledge item path', () => {
    render(<KnowledgeItemRow item={createFileItem({ id: 'file-1', originName: 'old-name.md' })} {...defaultHandlers} />)

    expect(screen.getByText('old-name.md')).toBeInTheDocument()
    expect(screen.getByText('文件')).toBeInTheDocument()
    expect(screen.getByText('刚刚')).toBeInTheDocument()
    expect(mockUseQuery).not.toHaveBeenCalledWith('/files/entries/:id', expect.anything())
  })

  it('falls back to the file source when the file entry is not loaded', () => {
    render(
      <KnowledgeItemRow item={createFileItem({ id: 'file-1', source: '/tmp/fallback.md' })} {...defaultHandlers} />
    )

    expect(screen.getByText('fallback.md')).toBeInTheDocument()
    expect(screen.getByText('文件')).toBeInTheDocument()
  })

  it('distinguishes retained directory names with edge spaces while preserving their source paths', () => {
    const names = ['Docs', 'Docs ', '   ', ' My Notes', 'A\\ ', 'B\\ ']
    render(
      <>
        {names.map((name, index) => (
          <KnowledgeItemRow
            key={name}
            item={{
              ...createDirectoryItem({ id: String(index) }),
              data: { source: `/tmp/${name}`, relativePath: KnowledgeRelativePathSchema.parse(name) }
            }}
            {...defaultHandlers}
          />
        ))}
      </>
    )

    expect(screen.getByText('Docs')).toBeVisible()
    expect(screen.getByText('Docs␣')).toHaveAttribute('title', '/tmp/Docs ')
    expect(screen.getByText('␣␣␣')).toHaveAttribute('title', '/tmp/   ')
    expect(screen.getByText('␣My Notes')).toBeVisible()
    expect(screen.getByText('A\\␣')).toHaveAttribute('title', '/tmp/A\\ ')
    expect(screen.getByText('B\\␣')).toHaveAttribute('title', '/tmp/B\\ ')
  })

  it('distinguishes retained Unicode edge spaces and exposes the original directory paths', () => {
    const names = ['Unicode', 'Unicode\u00A0', 'Unicode\u2002', '\u00A0']
    render(
      <>
        {names.map((name, index) => (
          <KnowledgeItemRow
            key={name}
            item={{
              ...createDirectoryItem({ id: String(index) }),
              data: { source: `/tmp/${name}`, relativePath: KnowledgeRelativePathSchema.parse(name) }
            }}
            {...defaultHandlers}
          />
        ))}
      </>
    )

    const labels = names.map((name) => {
      const source = `/tmp/${name}`
      const label = screen.getByTitle(source, { normalizer: (text) => text })
      expect(label).toBeVisible()
      expect(label).toHaveAttribute('title', source)
      return label.textContent
    })
    expect(labels).toEqual(['Unicode', 'Unicode[U+00A0]', 'Unicode[U+2002]', '[U+00A0]'])
    expect(new Set(labels).size).toBe(4)
  })

  it.each([
    [' Hard', '␣Hard'],
    ['\u00A0Hard', '[U+00A0]Hard'],
    ['\u2002Hard', '[U+2002]Hard'],
    [' \u00A0Mixed\u2002\t', '␣[U+00A0]Mixed[U+2002]␉'],
    ['Notes\u3000', 'Notes[U+3000]'],
    ['\u202F\u3000', '[U+202F][U+3000]'],
    ['中文\u3000目录', '中文\u3000目录'],
    ['\uFEFFNotes\u0085', '[U+FEFF]Notes[U+0085]']
  ])('marks only edge whitespace in retained directory names (%s)', (name, expected) => {
    const source = `/tmp/${name}`
    const item = {
      ...createDirectoryItem({ id: 'directory' }),
      data: { source, relativePath: KnowledgeRelativePathSchema.parse(name) }
    }
    render(<KnowledgeItemRow item={item} {...defaultHandlers} />)

    expect(screen.getByTitle(source, { normalizer: (text) => text }).textContent).toBe(expected)
  })

  it.each([
    ['/tmp/parent/Unicode\u00A0', 'Unicode[U+00A0]'],
    ['C:\\parent\\Unicode\u2002', 'Unicode[U+2002]'],
    ['/tmp/parent/A\\ ', 'A\\␣'],
    ['/tmp/parent/\t', '␉'],
    ['C:\\parent\\Notes\\', 'Notes'],
    ['\\\\server\\share\\My Notes', 'My Notes']
  ])('renders nested directory basenames from source alone (%s)', (source, title) => {
    render(
      <KnowledgeItemRow item={{ ...createDirectoryItem({ id: 'nested' }), data: { source } }} {...defaultHandlers} />
    )
    expect(screen.getByText(title)).toHaveAttribute('title', source)
  })

  it('renders the completed status label for ready items', () => {
    render(<KnowledgeItemRow item={createFileItem({ id: 'file-1', status: 'completed' })} {...defaultHandlers} />)

    expect(screen.getByText('就绪')).toBeInTheDocument()
  })

  it('reveals the full Czech ready status on hover when clipped', async () => {
    const i18n = createInstance()
    await i18n.init({ lng: 'cs-CZ', keySeparator: false, resources: { 'cs-CZ': { translation: csCz } } })
    const { useTranslation: useRealTranslation } = await vi.importActual<{ useTranslation: typeof useTranslation }>(
      'react-i18next'
    )
    vi.mocked(useTranslation).mockImplementation(() => useRealTranslation(undefined, { i18n }))

    const status = 'Připraveno'
    using client = vi.spyOn(Element.prototype, 'clientWidth', 'get')
    using scroll = vi.spyOn(Element.prototype, 'scrollWidth', 'get')
    client.mockReturnValue(48)
    scroll.mockImplementation(function (this: Element) {
      return this.textContent === status ? 61 : 48
    })

    const user = userEvent.setup()
    render(<KnowledgeItemRow item={createNoteItem({ id: 'note-1', status: 'completed' })} {...defaultHandlers} />)

    await user.hover(screen.getByText(status))

    expect(await screen.findByRole('tooltip')).toHaveTextContent(status)
  })

  describe('status tooltip', () => {
    const row = (status: 'reading' | 'embedding' | 'completed') => (
      <KnowledgeItemRow item={createUrlItem({ id: 'url', status })} {...defaultHandlers} />
    )

    let availableWidth: number

    beforeEach(async () => {
      const i18n = createInstance()
      await i18n.init({ lng: 'en-US', keySeparator: false, resources: { 'en-US': { translation: enUs } } })
      const { useTranslation: useRealTranslation } = await vi.importActual<{ useTranslation: typeof useTranslation }>(
        'react-i18next'
      )
      vi.mocked(useTranslation).mockImplementation(() => useRealTranslation(undefined, { i18n }))

      availableWidth = 40
      const widths = new Map([
        ['Reading', 44],
        ['Ready', 34],
        ['Embedding', 65],
        ['Embedding 42%', 92]
      ])
      const scroll = vi.spyOn(Element.prototype, 'scrollWidth', 'get').mockImplementation(function (this: Element) {
        return widths.get(this.textContent) ?? 0
      })
      const client = vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(function (this: Element) {
        return Math.min(this.scrollWidth, availableWidth)
      })
      return () => {
        client.mockRestore()
        scroll.mockRestore()
      }
    })

    it('keeps keyboard focus when a focused status shortens to fit and resets across failure', async () => {
      const user = userEvent.setup()
      const { rerender } = render(row('reading'))
      const badge = screen.getByText('Reading').parentElement!
      await user.tab()
      await user.tab()
      await user.tab()
      expect(badge).toHaveFocus()
      expect(await screen.findByRole('tooltip')).toHaveTextContent('Reading')

      rerender(row('completed'))
      expect(badge).toHaveFocus()
      expect(badge).toHaveTextContent('Ready')
      await waitFor(() => expect(screen.queryByRole('tooltip')).not.toBeInTheDocument())

      rerender(row('reading'))
      expect(badge).toHaveFocus()
      expect(await screen.findByRole('tooltip')).toHaveTextContent('Reading')

      const failed = { ...createUrlItem({ id: 'url' }), status: 'failed' as const, error: 'Parser error' }
      rerender(<KnowledgeItemRow {...defaultHandlers} item={failed} />)
      expect(screen.getByLabelText('Parser error')).toHaveAttribute('tabindex', '0')
      rerender(row('completed'))
      expect(screen.getByText('Ready').parentElement).not.toHaveAttribute('tabindex')
      expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
    })

    it('keeps status observers stable across unchanged row rerenders', () => {
      using resize = vi.spyOn(window, 'ResizeObserver')
      using mutation = vi.spyOn(window, 'MutationObserver')
      using disconnectResize = vi.spyOn(ResizeObserver.prototype, 'disconnect')
      using disconnectMutation = vi.spyOn(MutationObserver.prototype, 'disconnect')
      const item = createUrlItem({ id: 'url', status: 'completed' })
      const { rerender } = render(<KnowledgeItemRow {...defaultHandlers} item={item} />)
      const label = screen.getByText('Ready')
      using measure = vi.spyOn(label, 'scrollWidth', 'get')
      const spies = [resize, mutation, disconnectResize, disconnectMutation, measure]
      for (const spy of spies) spy.mockClear()

      rerender(<KnowledgeItemRow {...defaultHandlers} item={item} selected />)
      rerender(<KnowledgeItemRow {...defaultHandlers} item={item} />)
      for (const spy of spies) expect.soft(spy).not.toHaveBeenCalled()
    })

    it('updates an open tooltip while clipped and closes it immediately when Ready fits', async () => {
      const user = userEvent.setup()
      const { rerender } = render(row('reading'))
      await user.hover(screen.getByText('Reading'))
      expect(await screen.findByRole('tooltip')).toHaveTextContent(/^Reading$/)

      rerender(row('embedding'))
      expect(screen.getByRole('tooltip')).toHaveTextContent(/^Embedding$/)

      rerender(row('completed'))
      expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
      expect(screen.getByText('Ready')).toBeVisible()
    })

    it('stays closed when hovering a fitting status past the delay', async () => {
      const user = userEvent.setup()
      render(row('completed'))
      await user.hover(screen.getByText('Ready'))
      await new Promise((resolve) => setTimeout(resolve, 400))
      expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
    })

    it('closes when a cache update removes the clipped progress suffix without rerendering the row', async () => {
      availableWidth = 70
      const cache = new EventTarget()
      let progress: number | undefined = 42
      const subscribe = (notify: () => void) => {
        cache.addEventListener('change', notify)
        return () => cache.removeEventListener('change', notify)
      }
      mockUseSharedCacheValue.mockImplementation(function useProgress() {
        return useSyncExternalStore(subscribe, () => progress)
      })
      const user = userEvent.setup()
      render(row('embedding'))
      await user.hover(screen.getByText('Embedding 42%'))
      expect(await screen.findByRole('tooltip')).toHaveTextContent('Embedding 42%')

      await act(async () => {
        progress = undefined
        cache.dispatchEvent(new Event('change'))
      })
      expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
      expect(screen.getByText('Embedding')).toBeVisible()
    })

    it('closes when resizing makes the hovered status fit', async () => {
      const observers = new Set<() => void>()
      const BaseObserver = window.ResizeObserver
      using observer = vi.spyOn(window, 'ResizeObserver')
      observer.mockImplementation(
        class extends BaseObserver {
          constructor(callback: ResizeObserverCallback) {
            super(callback)
            this.resize = () => callback([], this)
          }
          private resize: () => void
          observe(target: Element) {
            if (target.textContent === 'Reading') observers.add(this.resize)
          }
          disconnect() {
            observers.delete(this.resize)
          }
        }
      )
      const user = userEvent.setup()
      render(row('reading'))
      const label = screen.getByText('Reading')
      await user.hover(label)
      expect(await screen.findByRole('tooltip')).toHaveTextContent('Reading')

      availableWidth = 60
      act(() => observers.forEach((resize) => resize()))
      expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
    })

    it('waits for hover when a fitting status becomes clipped again', async () => {
      const user = userEvent.setup()
      const { rerender } = render(row('completed'))
      rerender(row('reading'))
      expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
      await user.hover(screen.getByText('Reading'))
      expect(await screen.findByRole('tooltip')).toHaveTextContent('Reading')
    })
  })

  async function setupCzechStatus() {
    const i18n = createInstance()
    await i18n.init({ lng: 'cs-CZ', keySeparator: false, resources: { 'cs-CZ': { translation: csCz } } })
    const { useTranslation: useRealTranslation } = await vi.importActual<{ useTranslation: typeof useTranslation }>(
      'react-i18next'
    )
    vi.mocked(useTranslation).mockImplementation(() => useRealTranslation(undefined, { i18n }))

    const status = 'Připraveno'
    const observers = new Map<Element, () => void>()
    const observer = vi.spyOn(window, 'ResizeObserver')
    observer.mockImplementation(
      class {
        constructor(private callback: ResizeObserverCallback) {}
        observe(target: Element) {
          observers.set(target, () => this.callback([], this))
        }
        unobserve(target: Element) {
          observers.delete(target)
        }
        disconnect() {}
      }
    )
    const client = vi.spyOn(Element.prototype, 'clientWidth', 'get')
    const scroll = vi.spyOn(Element.prototype, 'scrollWidth', 'get')
    client.mockReturnValue(0)
    scroll.mockImplementation(function (this: Element) {
      return this.textContent === status ? 61 : 0
    })

    const user = userEvent.setup()
    const onClick = vi.fn()
    render(
      <KnowledgeItemRow
        {...defaultHandlers}
        item={createUrlItem({ id: 'url', status: 'completed' })}
        onClick={onClick}
      />
    )
    const cell = screen.getByRole('gridcell', { name: status })
    const checkmark = () => cell.querySelector('svg')!
    const resize = (width: number) => {
      client.mockReturnValue(width)
      act(() => observers.get(within(cell).getByText(status))?.())
    }

    onTestFinished(() => {
      observer.mockRestore()
      client.mockRestore()
      scroll.mockRestore()
    })
    return { status, user, onClick, checkmark, resize }
  }

  it('keeps keyboard focus and restores the status tooltip across a resize round trip', async () => {
    const { user, checkmark, resize, status } = await setupCzechStatus()
    const badge = checkmark().parentElement!
    await user.tab()
    await user.tab()
    await user.tab()
    expect(badge).toHaveFocus()
    expect(await screen.findByRole('tooltip')).toHaveTextContent(status)

    resize(61)
    expect(badge).toHaveFocus()
    expect(badge).toHaveAttribute('tabindex', '-1')
    await waitFor(() => expect(screen.queryByRole('tooltip')).not.toBeInTheDocument())
    await user.hover(checkmark())
    await new Promise((resolve) => setTimeout(resolve, 400))
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
    await user.unhover(checkmark())

    resize(0)
    expect(badge).toHaveFocus()
    expect(badge).toHaveAttribute('tabindex', '0')
    expect(await screen.findByRole('tooltip')).toHaveTextContent(status)
    await user.tab()
    expect(screen.getByRole('button', { name: 'Více' })).toHaveFocus()
    resize(61)
    await user.tab({ shift: true })
    expect(screen.getByRole('checkbox')).toHaveFocus()
  })

  it('reveals the Czech ready status from the checkmark across zero-width and fitting labels', async () => {
    const { user, onClick, checkmark, resize, status } = await setupCzechStatus()
    await user.hover(checkmark())
    expect(await screen.findByRole('tooltip')).toHaveTextContent(status)
    resize(8)
    expect(screen.getByRole('tooltip')).toHaveTextContent(status)
    await user.click(checkmark())
    expect(onClick).toHaveBeenCalledTimes(1)
    await user.unhover(checkmark())
    await waitFor(() => expect(screen.queryByRole('tooltip')).not.toBeInTheDocument())
    resize(0)
    await user.hover(checkmark())
    expect(await screen.findByRole('tooltip')).toHaveTextContent(status)

    resize(61)
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
    expect(checkmark().parentElement).not.toHaveAttribute('tabindex')
    await user.hover(checkmark())
    await new Promise((resolve) => setTimeout(resolve, 400))
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
    await user.unhover(checkmark())

    resize(0)
    await user.hover(checkmark())
    expect(await screen.findByRole('tooltip')).toHaveTextContent(status)
  })

  it('reveals an icon-only status on Tab without activating the row', async () => {
    using scroll = vi.spyOn(Element.prototype, 'scrollWidth', 'get')
    scroll.mockImplementation(function (this: Element) {
      return this.textContent === '就绪' ? 24 : 0
    })
    const user = userEvent.setup()
    const onClick = vi.fn()
    render(
      <KnowledgeItemRow
        {...defaultHandlers}
        item={createUrlItem({ id: 'url', status: 'completed' })}
        onClick={onClick}
      />
    )
    const badge = screen.getByText('就绪').parentElement
    await user.tab()
    await user.tab()
    await user.tab()
    expect(badge).toHaveFocus()
    expect(await screen.findByRole('tooltip')).toHaveTextContent('就绪')
    await user.keyboard('{Enter} ')
    expect(onClick).not.toHaveBeenCalled()
  })

  it('shows the failure reason in the name cell before hover or focus', () => {
    const failureReason = 'Embedding request failed: provider quota exceeded (request kb-22396).'
    const item = { ...createFileItem({ id: 'file-1' }), status: 'failed' as const, error: failureReason }

    render(<KnowledgeItemRow item={item} {...defaultHandlers} />)

    expect(screen.getByText('失败')).toBeInTheDocument()
    const nameCell = within(screen.getByRole('row')).getAllByRole('gridcell')[1]
    expect(within(nameCell).getByText(failureReason)).toBeVisible()
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
  })

  it.each([
    ['error code', 'local_ocr_model_not_downloaded'],
    [
      'Portuguese reindex failure',
      'Não foi possível agendar a reindexação após a reposição: O modelo de OCR local ainda não foi transferido. Transfira-o em Configurações → Modelos Locais → OCR Local e, em seguida, selecione «Reindexar». As definições de idioma do OCR do sistema não afetam a análise local de documentos, que utiliza o modelo PaddleOCR.'
    ]
  ])('updates the same failed OCR row and tooltip when switching languages both ways (%s)', async (_, error) => {
    const { useTranslation: useRealTranslation } = await vi.importActual<{ useTranslation: typeof useTranslation }>(
      'react-i18next'
    )
    const i18n = createInstance()
    await i18n.init({
      lng: 'en-US',
      keySeparator: false,
      resources: { 'en-US': { translation: enUs }, 'zh-CN': { translation: zhCn }, 'pt-PT': { translation: ptPt } }
    })
    const user = userEvent.setup()
    const item = {
      ...createFileItem({ id: 'file-1' }),
      status: 'failed' as const,
      error
    }
    await vi.mocked(useTranslation).withImplementation(
      () => useRealTranslation(undefined, { i18n }),
      async () => {
        render(<KnowledgeItemRow item={item} {...defaultHandlers} />)
        const row = within(screen.getByRole('row'))
        const key = 'knowledge.error.local_ocr_model_not_downloaded'
        expect(row.getByText(enUs[key])).toBeVisible()
        await user.hover(row.getByLabelText(enUs[key]))
        expect(await screen.findByRole('tooltip')).toHaveTextContent(enUs[key])
        for (const [language, expected] of [
          ['zh-CN', zhCn[key]],
          ['pt-PT', ptPt[key]],
          ['en-US', enUs[key]]
        ]) {
          await act(async () => {
            await i18n.changeLanguage(language)
          })
          expect(row.getByText(expected)).toBeVisible()
          expect(screen.getByRole('tooltip').textContent).toBe(expected)
        }
        expect(row.getByText(enUs[key])).toHaveTextContent(
          `Local Models → ${enUs['settings.dependencies.localModels.ocr.name']}`
        )
      }
    )
  })

  it('keeps the complete failure reason accessible from the status badge', async () => {
    const user = userEvent.setup()
    const failureReason =
      'Local OCR produced no readable text for 3 pages (rendered 3/3, recognized 0/3). ' +
      'The scan may be blank, too low-contrast, handwritten, or in an unsupported language. ' +
      'If the pages contain readable text, re-download the local OCR model (Settings → Local Models → OCR) and reindex. ' +
      'Note: System OCR language settings do not affect local document parsing, which uses the PaddleOCR model.'
    const item = { ...createFileItem({ id: 'file-1' }), status: 'failed' as const, error: failureReason }

    render(<KnowledgeItemRow item={item} {...defaultHandlers} />)

    const nameCell = within(screen.getByRole('row')).getAllByRole('gridcell')[1]
    expect(within(nameCell).getByText(failureReason)).toBeVisible()
    const badge = screen.getByLabelText(failureReason)
    expect(badge).toHaveAttribute('aria-label', failureReason)
    expect(badge).toHaveAttribute('tabindex', '0')
    const originalMatches = badge.matches.bind(badge)
    const matchesSpy = vi
      .spyOn(badge, 'matches')
      .mockImplementation((selector) => selector === ':focus-visible' || originalMatches(selector))

    try {
      await user.tab()
      await user.tab()
      await user.tab()

      expect(badge).toHaveFocus()
      const tooltip = await screen.findByRole('tooltip')
      expect(tooltip).toHaveTextContent(failureReason)
      const panel = tooltip.closest('[data-slot="tooltip-content"]') as HTMLElement
      const body = within(panel).getByText(failureReason, {
        ignore: '[role="tooltip"], [data-slot="tooltip-content"]'
      })
      const scrollArea = body.closest('[data-slot="scroll-area"]') as HTMLElement
      const viewport = scrollArea.querySelector('[data-slot="scroll-area-viewport"]') as HTMLElement

      // #27337 requires viewport-based height and internal scrolling. jsdom cannot verify geometry.
      expect(scrollArea).toHaveClass('max-h-(--radix-tooltip-content-available-height)')
      expect(viewport).toHaveClass('overscroll-contain')
      expect(body).toHaveClass('rounded-md', 'px-3', 'py-1.5')

      await user.click(body)
      expect(defaultHandlers.onClick).not.toHaveBeenCalled()
    } finally {
      matchesSpy.mockRestore()
    }
  })

  it('removes the inline failure reason when a retry starts', () => {
    const failureReason = 'Embedding request failed: provider quota exceeded.'
    const item = { ...createFileItem({ id: 'file-1' }), status: 'failed' as const, error: failureReason }
    const { rerender } = render(<KnowledgeItemRow item={item} {...defaultHandlers} />)
    const nameCell = within(screen.getByRole('row')).getAllByRole('gridcell')[1]
    const reasonText = within(nameCell).getByText(failureReason)
    expect(reasonText).toBeVisible()

    for (const [status, label] of [
      ['processing', '处理中'],
      ['completed', '就绪']
    ] as const) {
      rerender(<KnowledgeItemRow item={createFileItem({ id: 'file-1', status })} {...defaultHandlers} />)

      expect(reasonText).not.toBeInTheDocument()
      expect(within(nameCell).queryByText(failureReason)).not.toBeInTheDocument()
      expect(screen.queryByLabelText(failureReason)).not.toBeInTheDocument()
      expect(screen.getByText(label)).toBeVisible()
    }
  })

  it('keeps failed-row activation separate from retry and selection', async () => {
    const user = userEvent.setup()
    const handleClick = vi.fn()
    const handleReindex = vi.fn()
    const handleToggleSelect = vi.fn()
    const failureReason = 'Parser error: document conversion failed (request kb-22396).'
    const item = { ...createFileItem({ id: 'file-1' }), status: 'failed' as const, error: failureReason }

    render(
      <KnowledgeItemRow
        item={item}
        {...defaultHandlers}
        onClick={handleClick}
        onReindex={handleReindex}
        onToggleSelect={handleToggleSelect}
      />
    )

    const nameCell = within(screen.getByRole('row')).getAllByRole('gridcell')[1]
    await user.click(within(nameCell).getByText(failureReason))

    expect(handleClick).toHaveBeenCalledTimes(1)
    expect(handleReindex).not.toHaveBeenCalled()
    expect(handleToggleSelect).not.toHaveBeenCalled()

    await user.click(screen.getByRole('checkbox', { name: '选择行' }))
    expect(handleToggleSelect).toHaveBeenCalledWith(true)
    expect(handleClick).toHaveBeenCalledTimes(1)
    expect(handleReindex).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: '更多' }))
    await user.click(screen.getByRole('button', { name: '重新索引' }))
    expect(handleReindex).toHaveBeenCalledTimes(1)
    expect(handleClick).toHaveBeenCalledTimes(1)
    expect(handleToggleSelect).toHaveBeenCalledTimes(1)
  })

  it('renders a not-migrated directory as a red failure, reindexable but not chunk-viewable', () => {
    render(
      <KnowledgeItemRow
        item={createDirectoryItem({
          id: 'directory-1',
          status: 'failed',
          error: KNOWLEDGE_ITEM_ERROR_DIRECTORY_NOT_MIGRATED
        })}
        {...defaultHandlers}
      />
    )

    // The failure reason is localized in the name cell before opening its tooltip.
    expect(screen.getByText('失败')).toBeInTheDocument()
    const nameCell = within(screen.getByRole('row')).getAllByRole('gridcell')[1]
    expect(within(nameCell).getByText('该文件夹内容迁移失败，请删除后重新上传。')).toBeVisible()
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()

    // Re-indexing restores the index, but there are no chunks to view yet.
    fireEvent.contextMenu(screen.getByRole('row'))
    expect(screen.getByRole('button', { name: '重新索引' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '查看 Chunks' })).not.toBeInTheDocument()
  })

  it('omits the preview-original action for notes while keeping chunk viewing when completed', () => {
    render(<KnowledgeItemRow item={createNoteItem({ id: 'note-1' })} {...defaultHandlers} />)

    fireEvent.contextMenu(screen.getByRole('row'))

    // Notes have no external source to preview — their text opens via the row's primary click.
    expect(screen.queryByRole('button', { name: '预览原文' })).not.toBeInTheDocument()
    // Chunks remain reachable as a separate advanced action once the note is indexed.
    expect(screen.getByRole('button', { name: '查看 Chunks' })).toBeInTheDocument()
  })

  it.each([
    {
      language: 'cs-CZ',
      translation: csCz,
      status: 'Připraveno',
      item: createDirectoryItem({ id: 'folder-1', status: 'completed' })
    },
    {
      language: 'en-US',
      translation: enUs,
      status: 'Processing',
      item: createFileItem({ id: 'file-1', status: 'processing' })
    }
  ])('keeps $status inside the compact status column', async ({ language, translation, status, item }) => {
    const { useTranslation: useRealTranslation } = await vi.importActual<{ useTranslation: typeof useTranslation }>(
      'react-i18next'
    )
    const i18n = createInstance()
    await i18n.init({ lng: language, keySeparator: false, resources: { [language]: { translation } } })

    vi.mocked(useTranslation).withImplementation(
      () => useRealTranslation(undefined, { i18n }),
      () => {
        render(<KnowledgeItemRow item={item} {...defaultHandlers} />)
        const row = screen.getByRole('row')
        const statusCell = within(row).getByRole('gridcell', { name: status })
        const label = within(statusCell).getByText(status)

        // A capped badge and ellipsized label keep long status text out of the updated-time column.
        expect(row).toHaveClass('@max-2xl:grid-cols-[2rem_minmax(0,1fr)_minmax(0,1.5fr)_minmax(0,1.5fr)_2rem]')
        expect(label.parentElement).toHaveClass('@max-2xl:max-w-full')
        expect(label).toHaveClass('@max-2xl:truncate')
      }
    )
  })

  it('renders the reading status label for in-flight items', () => {
    render(<KnowledgeItemRow item={createFileItem({ id: 'file-1', status: 'reading' })} {...defaultHandlers} />)

    expect(screen.getByText('读取文档中')).toBeInTheDocument()
  })

  it('shows the embedding percentage next to the status label while embedding', () => {
    mockUseSharedCacheValue.mockReturnValue(42)

    render(<KnowledgeItemRow item={createFileItem({ id: 'file-1', status: 'embedding' })} {...defaultHandlers} />)

    expect(mockUseSharedCacheValue).toHaveBeenCalledWith('knowledge.item.embedding_progress.file-1')
    expect(screen.getByText('向量化中 42%')).toBeInTheDocument()
  })

  it('shows the mirrored file-processing percentage while processing', () => {
    mockUseSharedCacheValue.mockReturnValue(42)

    render(<KnowledgeItemRow item={createFileItem({ id: 'file-1', status: 'processing' })} {...defaultHandlers} />)

    expect(mockUseSharedCacheValue).toHaveBeenCalledWith('knowledge.item.file_processing_progress.file-1')
    expect(screen.getByText('处理中 42%')).toBeInTheDocument()
  })

  it('shows the bare processing label while the document processor reports no progress', () => {
    mockUseSharedCacheValue.mockReturnValue(undefined)

    render(<KnowledgeItemRow item={createFileItem({ id: 'file-1', status: 'processing' })} {...defaultHandlers} />)

    expect(screen.getByText('处理中')).toBeInTheDocument()
    expect(screen.queryByText(/%/)).not.toBeInTheDocument()
  })

  it('shows the bare embedding label while the job has not published a percentage yet', () => {
    // Read-only subscription: an absent key reads as undefined (e.g. before the
    // first batch lands, or for a run that reuses every stored vector).
    mockUseSharedCacheValue.mockReturnValue(undefined)

    render(<KnowledgeItemRow item={createFileItem({ id: 'file-1', status: 'embedding' })} {...defaultHandlers} />)

    expect(screen.getByText('向量化中')).toBeInTheDocument()
    expect(screen.queryByText(/%/)).not.toBeInTheDocument()
  })

  it('shows the copy percentage while preparing a directory', () => {
    mockUseSharedCacheValue.mockImplementation((key) =>
      key === 'knowledge.item.directory_copy_progress.directory-1' ? 38 : undefined
    )

    render(
      <KnowledgeItemRow item={createDirectoryItem({ id: 'directory-1', status: 'preparing' })} {...defaultHandlers} />
    )

    expect(mockUseSharedCacheValue).toHaveBeenCalledWith('knowledge.item.directory_copy_progress.directory-1')
    expect(screen.getByText('复制中 38%')).toBeInTheDocument()
  })

  it('shows the pending label before directory copy progress is available', () => {
    render(
      <KnowledgeItemRow item={createDirectoryItem({ id: 'directory-1', status: 'preparing' })} {...defaultHandlers} />
    )

    expect(screen.getByText('等待中')).toBeInTheDocument()
  })

  it('tells a file still waiting for its copy apart from one already processing', () => {
    mockUseSharedCacheValue.mockReturnValue(42)

    render(<KnowledgeItemRow item={createFileItem({ id: 'file-1', status: 'preparing' })} {...defaultHandlers} />)

    expect(screen.getByText('等待中')).toBeInTheDocument()
    expect(screen.queryByText('处理中')).not.toBeInTheDocument()
    // A file has no directory copy progress to show.
    expect(screen.queryByText(/42%/)).not.toBeInTheDocument()
  })

  it('does not subscribe to any progress key for rows outside the progress phases', () => {
    // The subscriptions live in children only mounted while processing/embedding/preparing,
    // so ordinary completed/failed rows never touch (or create) the shared-cache keys.
    mockUseSharedCacheValue.mockReturnValue(42)

    render(<KnowledgeItemRow item={createFileItem({ id: 'file-1', status: 'completed' })} {...defaultHandlers} />)

    expect(screen.getByText('就绪')).toBeInTheDocument()
    expect(screen.queryByText(/42%/)).not.toBeInTheDocument()
    expect(mockUseSharedCacheValue).not.toHaveBeenCalled()
  })

  it('calls onClick when the row is clicked', () => {
    const handleClick = vi.fn()

    render(
      <KnowledgeItemRow
        item={createUrlItem({ id: 'url-1', source: 'https://example.com/product-docs' })}
        {...defaultHandlers}
        onClick={handleClick}
      />
    )

    fireEvent.click(screen.getByText('https://example.com/product-docs'))

    expect(handleClick).toHaveBeenCalledTimes(1)
  })

  it('activates a non-completed note so its original content can be viewed regardless of index state', () => {
    const handleClick = vi.fn()

    render(
      <KnowledgeItemRow
        item={createNoteItem({ id: 'note-1', status: 'processing' })}
        {...defaultHandlers}
        onClick={handleClick}
      />
    )

    fireEvent.click(screen.getByRole('row'))

    expect(handleClick).toHaveBeenCalledTimes(1)
  })

  it.each(['processing', 'failed'] as const)(
    'activates a non-completed url row (%s) so its source can be opened regardless of index state',
    (status) => {
      const handleClick = vi.fn()

      render(
        <KnowledgeItemRow
          item={createUrlItem({ id: 'url-1', source: 'https://example.com/product-docs', status })}
          {...defaultHandlers}
          onClick={handleClick}
        />
      )

      fireEvent.click(screen.getByText('https://example.com/product-docs'))

      expect(handleClick).toHaveBeenCalledTimes(1)
    }
  )

  it('exposes a completed row as a focusable element with an accessible name', () => {
    render(
      <KnowledgeItemRow
        item={createUrlItem({ id: 'url-1', source: 'https://example.com/product-docs' })}
        {...defaultHandlers}
      />
    )

    const row = screen.getByRole('row', { name: '打开行' })

    expect(row).toHaveAttribute('tabindex', '0')
  })

  it.each(['Enter', ' '])('calls onClick when %s is pressed on a completed row', (key) => {
    const handleClick = vi.fn()

    render(
      <KnowledgeItemRow
        item={createUrlItem({ id: 'url-1', source: 'https://example.com/product-docs' })}
        {...defaultHandlers}
        onClick={handleClick}
      />
    )

    fireEvent.keyDown(screen.getByRole('row'), { key })

    expect(handleClick).toHaveBeenCalledTimes(1)
  })

  it('does not call onClick when a key bubbles up from a control inside the row', () => {
    const handleClick = vi.fn()

    render(
      <KnowledgeItemRow
        item={createUrlItem({ id: 'url-1', source: 'https://example.com/product-docs' })}
        {...defaultHandlers}
        onClick={handleClick}
      />
    )

    fireEvent.keyDown(screen.getByRole('checkbox', { name: '选择行' }), { key: 'Enter' })

    expect(handleClick).not.toHaveBeenCalled()
  })

  it('toggles selection without opening the row when the checkbox column is clicked', () => {
    const handleClick = vi.fn()
    const handleToggle = vi.fn()

    render(
      <KnowledgeItemRow
        item={createUrlItem({ id: 'url-1', source: 'https://example.com/product-docs' })}
        {...defaultHandlers}
        onClick={handleClick}
        onToggleSelect={handleToggle}
      />
    )

    fireEvent.click(screen.getByRole('checkbox', { name: '选择行' }))

    expect(handleToggle).toHaveBeenCalledWith(true)
    expect(handleClick).not.toHaveBeenCalled()
  })

  it('is keyboard-activatable for a non-completed note', () => {
    const handleClick = vi.fn()

    render(
      <KnowledgeItemRow
        item={createNoteItem({ id: 'note-1', status: 'processing' })}
        {...defaultHandlers}
        onClick={handleClick}
      />
    )

    const row = screen.getByRole('row')

    expect(row).toHaveAttribute('tabindex', '0')

    fireEvent.keyDown(row, { key: 'Enter' })

    expect(handleClick).toHaveBeenCalledTimes(1)
  })

  it('reveals the same actions via the more button and right-click', () => {
    render(
      <KnowledgeItemRow
        item={createUrlItem({ id: 'url-1', source: 'https://example.com/product-docs' })}
        {...defaultHandlers}
      />
    )

    // The more button is always mounted (revealed on hover via CSS); its menu is closed at rest.
    expect(screen.getByRole('button', { name: '更多' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '删除' })).not.toBeInTheDocument()

    // Clicking the more button opens the same actions as a right-click on the row.
    fireEvent.click(screen.getByRole('button', { name: '更多' }))
    expect(screen.getByRole('button', { name: '删除' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '删除' }))
    fireEvent.contextMenu(screen.getByRole('row'))
    expect(screen.getByRole('button', { name: '删除' })).toBeInTheDocument()
  })

  it('does not activate the row when a more-menu action is clicked', () => {
    const handleClick = vi.fn()
    const handlePreviewSource = vi.fn()

    render(
      <KnowledgeItemRow
        item={createUrlItem({ id: 'url-1', source: 'https://example.com/product-docs' })}
        {...defaultHandlers}
        onClick={handleClick}
        onPreviewSource={handlePreviewSource}
      />
    )

    fireEvent.click(screen.getByRole('button', { name: '更多' }))
    fireEvent.click(screen.getByRole('button', { name: '预览原文' }))

    expect(handlePreviewSource).toHaveBeenCalledTimes(1)
    expect(handleClick).not.toHaveBeenCalled()
  })

  it('does not open the row when it is right-clicked', () => {
    const handleClick = vi.fn()

    render(
      <KnowledgeItemRow
        item={createUrlItem({ id: 'url-1', source: 'https://example.com/product-docs' })}
        {...defaultHandlers}
        onClick={handleClick}
      />
    )

    fireEvent.contextMenu(screen.getByRole('row'))

    expect(handleClick).not.toHaveBeenCalled()
  })

  it('calls onPreviewSource without calling onClick when the preview source action is clicked', async () => {
    const handleClick = vi.fn()
    const handlePreviewSource = vi.fn()

    render(
      <KnowledgeItemRow
        item={createUrlItem({ id: 'url-1', source: 'https://example.com/product-docs' })}
        {...defaultHandlers}
        onClick={handleClick}
        onPreviewSource={handlePreviewSource}
      />
    )

    fireEvent.contextMenu(screen.getByRole('row'))
    fireEvent.click(screen.getByRole('button', { name: '预览原文' }))

    await waitFor(() => {
      expect(handlePreviewSource).toHaveBeenCalledTimes(1)
    })
    expect(handleClick).not.toHaveBeenCalled()
  })

  it('shows a failure toast when preview source rejects', async () => {
    const handlePreviewSource = vi.fn().mockRejectedValue(new Error('preview failed'))

    render(
      <KnowledgeItemRow
        item={createUrlItem({ id: 'url-1', source: 'https://example.com/product-docs' })}
        {...defaultHandlers}
        onPreviewSource={handlePreviewSource}
      />
    )

    fireEvent.contextMenu(screen.getByRole('row'))
    fireEvent.click(screen.getByRole('button', { name: '预览原文' }))

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith('预览原文失败: preview failed')
    })
  })

  it('calls onViewChunks without calling onClick when the view chunks action is clicked', () => {
    const handleClick = vi.fn()
    const handleViewChunks = vi.fn()

    render(
      <KnowledgeItemRow
        item={createUrlItem({ id: 'url-1', source: 'https://example.com/product-docs' })}
        {...defaultHandlers}
        onClick={handleClick}
        onViewChunks={handleViewChunks}
      />
    )

    fireEvent.contextMenu(screen.getByRole('row'))
    fireEvent.click(screen.getByRole('button', { name: '查看 Chunks' }))

    expect(handleViewChunks).toHaveBeenCalledTimes(1)
    expect(handleClick).not.toHaveBeenCalled()
  })

  it.each(['idle', 'processing', 'reading', 'embedding', 'failed', 'deleting'] as const)(
    'hides view chunks for %s leaf items',
    (status) => {
      render(<KnowledgeItemRow item={createUrlItem({ id: `url-${status}`, status })} {...defaultHandlers} />)

      fireEvent.contextMenu(screen.getByRole('row'))

      expect(screen.queryByRole('button', { name: '查看 Chunks' })).not.toBeInTheDocument()
      // Non-terminal rows offer Cancel (deletion cancels the jobs); terminal or
      // already-cancelling rows offer Delete.
      if (status === 'idle' || status === 'processing' || status === 'reading' || status === 'embedding') {
        expect(screen.getByRole('button', { name: '取消' })).toBeInTheDocument()
      } else {
        expect(screen.getByRole('button', { name: '删除' })).toBeInTheDocument()
      }
    }
  )

  it('calls onDelete without calling onClick when the delete action is clicked', async () => {
    const handleClick = vi.fn()
    const handleDelete = vi.fn()

    render(
      <KnowledgeItemRow
        item={createUrlItem({ id: 'url-1', source: 'https://example.com/product-docs' })}
        {...defaultHandlers}
        onClick={handleClick}
        onDelete={handleDelete}
      />
    )

    fireEvent.contextMenu(screen.getByRole('row'))
    fireEvent.click(screen.getByRole('button', { name: '删除' }))

    await waitFor(() => {
      expect(handleDelete).toHaveBeenCalledTimes(1)
    })
    expect(handleClick).not.toHaveBeenCalled()
  })

  it('shows a failure toast when delete rejects', async () => {
    const handleDelete = vi.fn().mockRejectedValue(new Error('delete failed'))

    render(
      <KnowledgeItemRow
        item={createUrlItem({ id: 'url-1', source: 'https://example.com/product-docs' })}
        {...defaultHandlers}
        onDelete={handleDelete}
      />
    )

    fireEvent.contextMenu(screen.getByRole('row'))
    fireEvent.click(screen.getByRole('button', { name: '删除' }))

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith('删除数据源失败: delete failed')
    })
  })

  it('calls onReindex without calling onClick when the reindex action is clicked', async () => {
    const handleClick = vi.fn()
    const handleReindex = vi.fn()

    render(
      <KnowledgeItemRow
        item={createUrlItem({ id: 'url-1', source: 'https://example.com/product-docs' })}
        {...defaultHandlers}
        onClick={handleClick}
        onReindex={handleReindex}
      />
    )

    fireEvent.contextMenu(screen.getByRole('row'))
    fireEvent.click(screen.getByRole('button', { name: '重新索引' }))

    await waitFor(() => {
      expect(handleReindex).toHaveBeenCalledTimes(1)
    })
    expect(handleClick).not.toHaveBeenCalled()
  })

  it('forces a reindex only from the force reindex action', async () => {
    const handleReindex = vi.fn()
    render(
      <KnowledgeItemRow
        item={createUrlItem({ id: 'url-1', source: 'https://example.com/product-docs' })}
        {...defaultHandlers}
        onReindex={handleReindex}
      />
    )

    fireEvent.contextMenu(screen.getByRole('row'))
    fireEvent.click(screen.getByRole('button', { name: '重新索引' }))
    expect(handleReindex).toHaveBeenLastCalledWith(undefined)

    fireEvent.contextMenu(screen.getByRole('row'))
    fireEvent.click(screen.getByRole('button', { name: '强制重新索引' }))
    expect(handleReindex).toHaveBeenLastCalledWith({ force: true })
  })

  it('offers no force reindex for a folder, whose reindex already embeds everything again', () => {
    render(<KnowledgeItemRow item={createDirectoryItem({ id: 'directory-1' })} {...defaultHandlers} />)

    fireEvent.contextMenu(screen.getByRole('row'))
    expect(screen.getByRole('button', { name: '重新索引' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '强制重新索引' })).not.toBeInTheDocument()
  })

  it('offers no force reindex when canForceReindex is false (BM25-only base)', () => {
    render(
      <KnowledgeItemRow
        item={createUrlItem({ id: 'url-1', source: 'https://example.com/product-docs' })}
        canForceReindex={false}
        {...defaultHandlers}
      />
    )

    fireEvent.contextMenu(screen.getByRole('row'))
    expect(screen.getByRole('button', { name: '重新索引' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '强制重新索引' })).not.toBeInTheDocument()
  })

  it('shows a failure toast when reindex rejects', async () => {
    const handleReindex = vi.fn().mockRejectedValue(new Error('reindex failed'))

    render(
      <KnowledgeItemRow
        item={createUrlItem({ id: 'url-1', source: 'https://example.com/product-docs' })}
        {...defaultHandlers}
        onReindex={handleReindex}
      />
    )

    fireEvent.contextMenu(screen.getByRole('row'))
    fireEvent.click(screen.getByRole('button', { name: '重新索引' }))

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith('数据源重新索引失败: reindex failed')
    })
  })

  it('shows the current language for a rebuild blocked in English after remount', () => {
    const cachedReason = 'This folder contains individually added documents.'
    const reason = '此文件夹包含单独添加的文档。'
    const row = (
      <KnowledgeItemRow item={createDirectoryItem({ id: 'folder-1', status: 'completed' })} {...defaultHandlers} />
    )
    const initial = render(row)
    expect(screen.getByText('就绪')).toBeVisible()
    initial.unmount()

    mockUseSharedCacheValue.mockImplementation((key) =>
      key === 'knowledge.item.reindex_blocked.folder-1' ? cachedReason : undefined
    )
    const blocked = render(row)
    expect(screen.getByText(reason)).toBeVisible()
    expect(screen.getByLabelText(reason)).toBeVisible()
    expect(screen.getByText('失败')).toBeVisible()
    expect(screen.queryByText('就绪')).not.toBeInTheDocument()
    blocked.unmount()

    mockUseSharedCacheValue.mockReturnValue(undefined)
    render(row)
    expect(screen.getByText('就绪')).toBeVisible()
    expect(screen.queryByText(reason)).not.toBeInTheDocument()
  })

  it('shows Cancelling instead of a cached rebuild warning for a deleting directory', () => {
    mockUseSharedCacheValue.mockImplementation((key) =>
      key === 'knowledge.item.reindex_blocked.folder-1'
        ? 'This folder contains individually added documents.'
        : undefined
    )

    render(<KnowledgeItemRow item={createDirectoryItem({ id: 'folder-1', status: 'deleting' })} {...defaultHandlers} />)

    expect(screen.getByText('取消中')).toBeVisible()
    expect(screen.queryByText('失败')).not.toBeInTheDocument()
    expect(screen.queryByText('此文件夹包含单独添加的文档。')).not.toBeInTheDocument()
  })

  it.each(['completed', 'failed'] as const)('shows reindex for %s items', (status) => {
    render(<KnowledgeItemRow item={createUrlItem({ id: `url-${status}`, status })} {...defaultHandlers} />)

    fireEvent.contextMenu(screen.getByRole('row'))

    expect(screen.getByRole('button', { name: '重新索引' })).toBeInTheDocument()
  })

  it.each(['idle', 'processing', 'reading', 'embedding', 'deleting'] as const)(
    'hides reindex for %s leaf items',
    (status) => {
      render(<KnowledgeItemRow item={createUrlItem({ id: `url-${status}`, status })} {...defaultHandlers} />)

      fireEvent.contextMenu(screen.getByRole('row'))

      expect(screen.queryByRole('button', { name: '重新索引' })).not.toBeInTheDocument()
      if (status === 'deleting') {
        expect(screen.getByRole('button', { name: '删除' })).toBeInTheDocument()
      } else {
        expect(screen.getByRole('button', { name: '取消' })).toBeInTheDocument()
      }
    }
  )
})
