import { MockCherrystudioUI } from '@test-mocks/renderer/CherrystudioUI'
import { mockUseMutation, mockUseQuery, MockUseDataApiUtils } from '@test-mocks/renderer/useDataApi'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type * as ReactModule from 'react'
import type { ComponentProps, ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryUiModule from '@cherrystudio/ui'
import { AssistantPresetPreviewDialog } from '@renderer/components/resourceCatalog/dialogs/detail/AssistantPresetPreviewDialog'
import { toast } from '@renderer/services/toast'
import type { ResourceItem } from '@renderer/types/resourceCatalog'

import { ResourceCardMenu } from '../ResourceCardMenu'
import { ResourceCard } from '../ResourceCards'
import { ResourceGrid } from '../ResourceGrid'

function createExtensionsContext() {
  return {
    pluginsCatalog: [] as { id: string; installState: string; display: { displayName: string } }[],
    pluginsCatalogStatus: 'ready' as 'ready' | 'loading' | 'error',
    truePluginIds: new Set(['skill-system-mcv-plugin-deadbeef']),
    localStandaloneSkillWrapperIds: new Set([
      'qa-skill-1215',
      'skill-mcv-origin-deadbeef',
      'skill-system-mcv-origin-deadbeef'
    ]),
    standaloneSkillWrapperIds: new Set([
      'cherryin-writer-1a2b3c4d',
      'qa-skill-1215',
      'skill-mcv-origin-deadbeef',
      'skill-system-mcv-origin-deadbeef'
    ])
  }
}

const { deleteGroupMock, updateGroupMock, updateAssistantMock, updateSkillGlobalEnabledMock, extensionsContextMock } =
  vi.hoisted(() => ({
    deleteGroupMock: vi.fn(),
    updateGroupMock: vi.fn(),
    updateAssistantMock: vi.fn(),
    updateSkillGlobalEnabledMock: vi.fn(),
    extensionsContextMock: {
      value: createExtensionsContext()
    }
  }))
const defaultQuery = mockUseQuery.getMockImplementation()!
const defaultMutation = mockUseMutation.getMockImplementation()!

beforeEach(() => {
  extensionsContextMock.value = createExtensionsContext()
  updateSkillGlobalEnabledMock.mockReset()
})

vi.mock('@renderer/components/extensions/ExtensionsContext', () => ({
  useOptionalExtensionsContext: () => extensionsContextMock.value
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) =>
      (
        ({
          'assistants.groups.delete': '删除分组',
          'assistants.groups.deleteConfirm': '确定要删除这个分组吗？',
          'assistants.groups.recovery.title': '已删除分组',
          'assistants.groups.recovery.pending': '等待同步',
          'assistants.groups.recovery.changed': '删除版本已变更，请重新查看。',
          'settings.data.trash.restore.label': '恢复',
          'common.delete': '删除',
          'common.group.create': '新建分组',
          'common.group.create_failed': '创建分组失败',
          'common.group.name_placeholder': '请输入分组名称...',
          'common.group.name_required': '请输入分组名称',
          'common.name': '名称',
          'common.rename': '重命名',
          'common.save': '保存',
          'chat.add.assistant.title': '添加助手',
          'assistants.presets.import.action': '导入助手',
          'assistants.presets.export.action': '导出',
          'library.assistant_catalog.add': '添加',
          'library.assistant_catalog.title': '助手库',
          'library.assistant_catalog.go_to_chat': '去对话',
          'library.create_menu.create': '新建助手',
          'library.skill_add.add': '添加技能',
          'library.skill_add.create_with_agent': '通过 Agent 创建',
          'library.skill_add.local_import': '本地导入',
          'library.skill_add.online_search': '在线搜索',
          'library.skill_add.system_search': '系统搜索',
          'library.toolbar.all_groups': '全部分组',
          'library.toolbar.group_button': '分组',
          'library.type.assistant': '助手',
          'library.type.skill': '技能',
          'settings.skills.globalEnabled': '全局启用',
          'settings.skills.globalToggle': '全局启用技能',
          'settings.skills.source.plugin': 'Plugin',
          'settings.skills.source.system': 'System import',
          'settings.skills.source.local': '本地',
          'settings.skills.tryNow': '立即试用',
          'settings.skills.toggleFailed': '更新技能全局状态失败'
        }) satisfies Record<string, string>
      )[key] ?? key
  })
}))

vi.mock('@cherrystudio/ui', async (importOriginal) => {
  const actual = await importOriginal<typeof CherryUiModule>()
  const React = await vi.importActual<typeof ReactModule>('react')
  const DialogContext = React.createContext<{ open: boolean; onOpenChange: (open: boolean) => void }>({
    open: true,
    onOpenChange: () => {}
  })
  const PopoverContext = React.createContext<{
    open: boolean
    setOpen: (open: boolean) => void
  }>({
    open: false,
    setOpen: () => {}
  })
  const ContextMenuContext = React.createContext<{
    open: boolean
    setOpen: (open: boolean) => void
  }>({
    open: false,
    setOpen: () => {}
  })
  const DropdownMenuContext = React.createContext<{
    open: boolean
    setOpen: (open: boolean) => void
  }>({
    open: false,
    setOpen: () => {}
  })
  const DropdownMenuSubContext = React.createContext<{
    open: boolean
    setOpen: (open: boolean) => void
  }>({
    open: false,
    setOpen: () => {}
  })

  return {
    Badge: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
    Button: ({
      children,
      loading,
      size,
      variant,
      ...props
    }: ComponentProps<'button'> & { loading?: boolean; size?: string; variant?: string }) => {
      return (
        <button type="button" {...props}>
          {children}
        </button>
      )
    },
    ConfirmDialog: ({
      cancelText,
      confirmText,
      confirmLoading,
      description,
      onConfirm,
      open,
      title
    }: {
      cancelText?: string
      confirmText?: string
      confirmLoading?: boolean
      description?: ReactNode
      onConfirm?: () => void | Promise<void>
      open?: boolean
      title?: ReactNode
    }) =>
      open ? (
        <div role="dialog">
          {title && <h2>{title}</h2>}
          {description && <div>{description}</div>}
          {cancelText && <button type="button">{cancelText}</button>}
          {confirmText && (
            <button type="button" disabled={confirmLoading} onClick={() => void onConfirm?.()}>
              {confirmText}
            </button>
          )}
        </div>
      ) : null,
    ContextMenu: ({ children }: { children?: ReactNode }) => {
      const [open, setOpen] = React.useState(false)
      return <ContextMenuContext value={{ open, setOpen }}>{children}</ContextMenuContext>
    },
    ContextMenuContent: ({ children }: { children?: ReactNode }) => {
      const { open } = React.use(ContextMenuContext)
      return open ? <div role="menu">{children}</div> : null
    },
    ContextMenuItem: ({
      children,
      onSelect,
      variant,
      ...props
    }: ComponentProps<'button'> & {
      onSelect?: (event: React.MouseEvent<HTMLButtonElement>) => void
      variant?: string
    }) => {
      return (
        <button type="button" onClick={(event) => onSelect?.(event)} {...props}>
          {children}
        </button>
      )
    },
    ContextMenuItemContent: ({ children, icon }: { children?: ReactNode; icon?: ReactNode }) => (
      <>
        {icon}
        <span>{children}</span>
      </>
    ),
    ContextMenuTrigger: ({ children }: { asChild?: boolean; children?: ReactNode }) => {
      const { setOpen } = React.use(ContextMenuContext)
      return (
        <span
          onContextMenu={(event) => {
            event.preventDefault()
            setOpen(true)
          }}>
          {children}
        </span>
      )
    },
    EmptyState: ({ description, title }: { description?: string; title?: string }) => (
      <div data-testid="empty-state">
        {title && <div>{title}</div>}
        {description && <div>{description}</div>}
      </div>
    ),
    PageHeader: ({ title }: { title?: ReactNode }) => <h2>{title}</h2>,
    FieldError: ({ children }: { children?: ReactNode }) => <div role="alert">{children}</div>,
    Dialog: ({
      children,
      open = false,
      onOpenChange = () => {}
    }: {
      children?: ReactNode
      open?: boolean
      onOpenChange?: (open: boolean) => void
    }) => <DialogContext value={{ open, onOpenChange }}>{children}</DialogContext>,
    DialogTrigger: ({ children }: { children: ReactNode }) => {
      const { onOpenChange } = React.use(DialogContext)
      return <span onClick={() => onOpenChange(true)}>{children}</span>
    },
    DialogContent: ({ children }: { children?: ReactNode }) =>
      React.use(DialogContext).open ? <div role="dialog">{children}</div> : null,
    DialogDescription: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    DialogFooter: ({ children }: { children?: ReactNode }) => <footer>{children}</footer>,
    DialogHeader: ({ children }: { children?: ReactNode }) => <header>{children}</header>,
    DialogTitle: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
    DropdownMenu: ({
      children,
      open,
      onOpenChange
    }: {
      children?: ReactNode
      open?: boolean
      onOpenChange?: (open: boolean) => void
    }) => {
      const [internalOpen, setInternalOpen] = React.useState(open ?? false)
      const actualOpen = open ?? internalOpen
      const setOpen = (nextOpen: boolean) => {
        if (open === undefined) setInternalOpen(nextOpen)
        onOpenChange?.(nextOpen)
      }

      return <DropdownMenuContext value={{ open: actualOpen, setOpen }}>{children}</DropdownMenuContext>
    },
    DropdownMenuCheckboxItem: ({
      children,
      checked,
      disabled,
      onCheckedChange
    }: {
      children?: ReactNode
      checked?: boolean
      disabled?: boolean
      onCheckedChange?: (checked: boolean) => void
    }) => (
      <button
        type="button"
        role="menuitemcheckbox"
        aria-checked={checked}
        aria-disabled={disabled || undefined}
        disabled={disabled}
        onClick={() => onCheckedChange?.(!checked)}>
        {children}
      </button>
    ),
    DropdownMenuContent: ({ children }: { children?: ReactNode }) => {
      const { open } = React.use(DropdownMenuContext)
      return open ? <div role="menu">{children}</div> : null
    },
    DropdownMenuItem: ({
      children,
      disabled,
      onSelect,
      variant,
      ...props
    }: ComponentProps<'button'> & {
      disabled?: boolean
      onSelect?: (event: React.MouseEvent<HTMLButtonElement>) => void
      variant?: string
    }) => {
      return (
        <button
          type="button"
          role="menuitem"
          disabled={disabled}
          aria-disabled={disabled || undefined}
          onClick={(event) => onSelect?.(event)}
          {...props}>
          {children}
        </button>
      )
    },
    DropdownMenuSeparator: () => <div data-testid="menu-divider" />,
    DropdownMenuSub: ({ children }: { children?: ReactNode }) => {
      const [open, setOpen] = React.useState(false)
      return <DropdownMenuSubContext value={{ open, setOpen }}>{children}</DropdownMenuSubContext>
    },
    DropdownMenuSubContent: ({ children }: { children?: ReactNode }) => {
      const { open } = React.use(DropdownMenuSubContext)
      return open ? <div role="menu">{children}</div> : null
    },
    DropdownMenuSubTrigger: ({ children, disabled }: { children?: ReactNode; disabled?: boolean }) => {
      const { setOpen } = React.use(DropdownMenuSubContext)
      return (
        <button type="button" aria-disabled={disabled || undefined} disabled={disabled} onClick={() => setOpen(true)}>
          {children}
        </button>
      )
    },
    DropdownMenuTrigger: ({ asChild, children }: { asChild?: boolean; children?: ReactNode }) => {
      const { open, setOpen } = React.use(DropdownMenuContext)
      if (asChild) return <span onClickCapture={() => setOpen(!open)}>{children}</span>

      return (
        <button type="button" onClick={() => setOpen(!open)}>
          {children}
        </button>
      )
    },
    Input: (props: ComponentProps<'input'> & { className?: string }) => <input {...props} />,
    Label: ({ children, ...props }: ComponentProps<'label'>) => <label {...props}>{children}</label>,
    MenuDivider: () => <div data-testid="menu-divider" />,
    MenuList: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    MenuItem: ({
      icon,
      label,
      onClick,
      suffix,
      ...props
    }: {
      icon?: ReactNode
      label: ReactNode
      onClick?: (event: React.MouseEvent<HTMLButtonElement>) => void
      suffix?: ReactNode
    }) => (
      <button type="button" onClick={onClick} {...props}>
        {icon}
        <span>{label}</span>
        {suffix}
      </button>
    ),
    Popover: ({
      children,
      open,
      onOpenChange
    }: {
      children?: ReactNode
      open?: boolean
      onOpenChange?: (open: boolean) => void
    }) => {
      const [internalOpen, setInternalOpen] = React.useState(open ?? false)
      const actualOpen = open ?? internalOpen
      const setOpen = (nextOpen: boolean) => {
        if (open === undefined) setInternalOpen(nextOpen)
        onOpenChange?.(nextOpen)
      }

      return <PopoverContext value={{ open: actualOpen, setOpen }}>{children}</PopoverContext>
    },
    PopoverContent: ({ children }: { children?: ReactNode }) => {
      const { open } = React.use(PopoverContext)
      return open ? <div>{children}</div> : null
    },
    PopoverTrigger: ({ children }: { children?: ReactNode; asChild?: boolean }) => {
      const { open, setOpen } = React.use(PopoverContext)

      return <span onPointerDownCapture={() => setOpen(!open)}>{children}</span>
    },
    Tooltip: actual.Tooltip,
    Separator: () => <div />,
    ScrollArea: (props: ComponentProps<typeof MockCherrystudioUI.ScrollArea>) => (
      <MockCherrystudioUI.ScrollArea {...props} data-testid="catalog-scroll" data-scroll-type={props.type} />
    ),
    Skeleton: (props: ComponentProps<'div'>) => <div data-testid="skeleton" {...props} />,
    Switch: actual.Switch,
    Tabs: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    TabsList: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    TabsTrigger: ({ children }: { children?: ReactNode }) => <div>{children}</div>
  }
})

vi.mock('@renderer/hooks/resourceCatalog', () => ({
  useAssistantMutationsById: () => ({
    updateAssistant: updateAssistantMock
  }),
  useSkillMutationsById: () => ({
    updateGlobalEnabled: updateSkillGlobalEnabledMock,
    isUpdating: false
  })
}))

vi.mock('@renderer/hooks/useGroups', () => ({
  useGroupMutations: () => ({
    deleteGroup: deleteGroupMock,
    updateGroup: updateGroupMock
  })
}))

function createDeferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

const assistantGroups = [
  {
    id: 'group-alpha',
    entityType: 'assistant' as const,
    name: 'alpha',
    orderKey: 'a0',
    createdAt: '2024-01-01T00:00:00.000Z',
    updatedAt: '2024-01-01T00:00:00.000Z'
  },
  {
    id: 'group-beta',
    entityType: 'assistant' as const,
    name: 'beta',
    orderKey: 'a1',
    createdAt: '2024-01-01T00:00:00.000Z',
    updatedAt: '2024-01-01T00:00:00.000Z'
  }
]

function createAssistantResource(overrides: Partial<Extract<ResourceItem, { type: 'assistant' }>> = {}): ResourceItem {
  return {
    id: 'assistant-1',
    type: 'assistant',
    name: 'Assistant',
    description: '',
    avatar: 'A',
    createdAt: '2026-05-06T00:00:00.000Z',
    updatedAt: '2026-05-06T00:00:00.000Z',
    raw: {} as Extract<ResourceItem, { type: 'assistant' }>['raw'],
    ...overrides
  }
}

function createAgentResource(): ResourceItem {
  return {
    id: 'agent-1',
    type: 'agent',
    name: 'Agent',
    description: '',
    avatar: 'A',
    createdAt: '2026-05-06T00:00:00.000Z',
    updatedAt: '2026-05-06T00:00:00.000Z',
    raw: {} as Extract<ResourceItem, { type: 'agent' }>['raw']
  }
}

it('renders assistant card images with an emoji fallback for missing or broken images', () => {
  const { rerender } = render(
    <ResourceCard
      resource={createAssistantResource({ avatar: '🎓', avatarSrc: 'file:///avatar.webp' })}
      {...getResourceCardProps()}
    />
  )
  const image = screen.getByRole('img', { name: 'Assistant' })
  expect(image).toHaveAttribute('src', 'file:///avatar.webp')
  fireEvent.error(image)
  expect(screen.getByText('🎓')).toBeVisible()
  expect(screen.queryByRole('img')).not.toBeInTheDocument()
  rerender(<ResourceCard resource={createAssistantResource({ avatar: '🤖' })} {...getResourceCardProps()} />)
  expect(screen.getByText('🤖')).toBeVisible()
})

function createSkillResource(version: string | null = null, isGlobalEnabled = true): ResourceItem {
  return {
    id: 'skill-1',
    type: 'skill',
    name: 'Skill',
    description: '',
    avatar: 'S',
    createdAt: '2026-05-06T00:00:00.000Z',
    updatedAt: '2026-05-06T00:00:00.000Z',
    raw: { version, isGlobalEnabled, source: 'local' } as Extract<ResourceItem, { type: 'skill' }>['raw']
  }
}

function createPromptResource(): ResourceItem {
  return {
    id: 'prompt-1',
    type: 'prompt',
    name: 'Prompt',
    description: '',
    avatar: 'Aa',
    createdAt: '2026-05-06T00:00:00.000Z',
    updatedAt: '2026-05-06T00:00:00.000Z',
    raw: {} as Extract<ResourceItem, { type: 'prompt' }>['raw']
  }
}

function renderResourceGrid(props: Partial<ComponentProps<typeof ResourceGrid>> = {}) {
  return render(resourceGrid(props))
}

function resourceGrid(props: Partial<ComponentProps<typeof ResourceGrid>> = {}) {
  return (
    <ResourceGrid
      resources={[]}
      isLoading={false}
      activeResourceType="assistant"
      search=""
      onSearchChange={vi.fn()}
      onEdit={vi.fn()}
      onDuplicate={vi.fn()}
      onDelete={vi.fn()}
      onExport={vi.fn()}
      onCreate={vi.fn()}
      onImportAssistant={vi.fn()}
      onExportAssistants={vi.fn()}
      onOpenSkillMarketplace={vi.fn()}
      groups={[]}
      activeGroupId={null}
      onGroupFilter={vi.fn()}
      onAddGroup={vi.fn()}
      allGroups={[]}
      {...props}
    />
  )
}

function getResourceCardProps(overrides: Partial<ComponentProps<typeof ResourceCard>> = {}) {
  return {
    allGroups: [],
    onDelete: vi.fn(),
    onDuplicate: vi.fn(),
    onEdit: vi.fn(),
    onExport: vi.fn(),
    ...overrides
  }
}

describe('ResourceGrid scrollbar visibility', () => {
  it('offers a scrollbar before wheel input when installed skills overflow', () => {
    renderResourceGrid({ activeResourceType: 'skill', variant: 'settings' })

    expect(screen.getByTestId('catalog-scroll')).toHaveAttribute('data-scroll-type', 'auto')
  })

  it('keeps scroll-triggered visibility for other settings catalogs', () => {
    renderResourceGrid({ activeResourceType: 'assistant', variant: 'settings' })

    expect(screen.getByTestId('catalog-scroll')).toHaveAttribute('data-scroll-type', 'scroll')
  })
})

describe('ResourceGrid empty state copy', () => {
  it('searches resources from both the library and settings toolbars', async () => {
    const { unmount } = renderResourceGrid()

    expect(screen.getByPlaceholderText('library.toolbar.search_placeholder')).toBeInTheDocument()

    unmount()
    const onSearchChange = vi.fn()
    renderResourceGrid({ activeResourceType: 'skill', onSearchChange, variant: 'settings', title: '技能' })
    await userEvent.setup().click(screen.getByRole('button', { name: 'common.search' }))

    fireEvent.change(screen.getByRole('searchbox', { name: 'common.search' }), {
      target: { value: 'creator' }
    })
    expect(onSearchChange).toHaveBeenCalledWith('creator')
  })

  it('shows loading placeholders before the empty state while data is loading', () => {
    renderResourceGrid({ isLoading: true })

    expect(screen.getByTestId('resource-grid-loading')).toBeInTheDocument()
    expect(screen.queryByTestId('empty-state')).not.toBeInTheDocument()
  })

  it('uses the card content width rather than the wider scroll viewport for columns', async () => {
    const width = vi
      .spyOn(HTMLElement.prototype, 'clientWidth', 'get')
      .mockImplementation(function (this: HTMLElement) {
        return this.querySelector('[data-testid="resource-grid-loading"]') && !this.hasAttribute('data-slot')
          ? 618
          : 658
      })
    try {
      renderResourceGrid({ activeResourceType: 'skill', isLoading: true })
      await waitFor(() =>
        expect(screen.getByTestId('resource-grid-loading')).toHaveStyle({
          gridTemplateColumns: 'repeat(1, minmax(0, 1fr))'
        })
      )
    } finally {
      width.mockRestore()
    }
  })

  it('uses the generic resource empty copy when there is no search', () => {
    renderResourceGrid()

    expect(screen.getByTestId('empty-state')).toBeInTheDocument()
    expect(screen.getByText('library.empty_state.title')).toBeInTheDocument()
    expect(screen.getByText('library.empty_state.description')).toBeInTheDocument()
    expect(screen.queryByText('library.empty_state.empty_title')).not.toBeInTheDocument()
    expect(screen.queryByText('library.empty_state.empty_description')).not.toBeInTheDocument()
  })

  it('uses the no-match copy when search has no results', () => {
    renderResourceGrid({ search: 'missing' })

    expect(screen.getByText('library.empty_state.no_match_title')).toBeInTheDocument()
    expect(screen.getByText('library.empty_state.no_match_description')).toBeInTheDocument()
  })

  it('uses the no-match copy when an external filter hides installed resources', () => {
    renderResourceGrid({ hasHiddenResources: true })

    expect(screen.getByText('library.empty_state.no_match_title')).toBeInTheDocument()
    expect(screen.getByText('library.empty_state.no_match_description')).toBeInTheDocument()
  })

  it('partitions secondary plugin skills under the splitSecondarySection heading in settings layout', () => {
    const primary = {
      ...(createSkillResource() as Extract<ResourceItem, { type: 'skill' }>),
      id: 'direct-skill',
      name: 'Direct Skill'
    }
    const baseBundled = createSkillResource() as Extract<ResourceItem, { type: 'skill' }>
    const bundled = {
      ...baseBundled,
      id: 'bundled-skill',
      name: 'Bundled Skill',
      raw: { ...baseBundled.raw, source: 'plugin' as const, sourcePluginId: 'acme-tools' }
    }

    renderResourceGrid({
      activeResourceType: 'skill',
      variant: 'settings',
      resources: [primary, bundled],
      splitSecondarySection: {
        title: 'From Plugins',
        predicate: (r) => r.type === 'skill' && r.raw.sourcePluginId === 'acme-tools'
      }
    })

    expect(screen.getByText('From Plugins')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Bundled Skill' })).toBeInTheDocument()
  })
})

describe('ResourceGrid assistant add actions', () => {
  it('offers batch Export only for assistants and keeps it distinct from per-card export', async () => {
    const user = userEvent.setup()
    const onExportAssistants = vi.fn()
    const onExport = vi.fn()
    const view = renderResourceGrid({ onExportAssistants, onExport })
    await user.click(screen.getByRole('button', { name: '导出' }))
    expect(onExportAssistants).toHaveBeenCalledExactlyOnceWith(expect.anything())
    expect(onExport).not.toHaveBeenCalled()
    view.unmount()
    const agent = renderResourceGrid({ activeResourceType: 'agent' })
    expect(screen.queryByRole('button', { name: '导出' })).not.toBeInTheDocument()
    agent.unmount()
    renderResourceGrid({ activeResourceType: 'skill' })
    expect(screen.queryByRole('button', { name: '导出' })).not.toBeInTheDocument()
  })

  it('renders assistant actions inline and dispatches the selected action', async () => {
    const user = userEvent.setup()
    const onCreate = vi.fn()
    const onImportAssistant = vi.fn()
    const onOpenAssistantLibrary = vi.fn()

    renderResourceGrid({
      onCreate,
      onImportAssistant,
      onOpenAssistantLibrary
    })

    expect(screen.getByRole('button', { name: '新建助手' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '助手库' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '导入助手' })).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '助手库' }))

    expect(onOpenAssistantLibrary).toHaveBeenCalledTimes(1)
    expect(onCreate).not.toHaveBeenCalled()
    expect(onImportAssistant).not.toHaveBeenCalled()
  })

  it('hides the assistant library action when the handler is unavailable', () => {
    renderResourceGrid()

    expect(screen.getByRole('button', { name: '新建助手' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '助手库' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '导入助手' })).toBeInTheDocument()
  })
})

describe('ResourceGrid skill add actions', () => {
  it('renders skill actions inline and dispatches online, system, or local actions', async () => {
    const user = userEvent.setup()
    const onCreate = vi.fn()
    const onOpenSkillMarketplace = vi.fn()
    const onOpenSystemSkills = vi.fn()

    renderResourceGrid({
      activeResourceType: 'skill',
      onCreate,
      onOpenSkillMarketplace,
      onOpenSystemSkills
    })

    expect(screen.getByRole('button', { name: '添加技能' })).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '添加技能' }))

    expect(screen.getByRole('menuitem', { name: '在线搜索' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: '本地导入' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: '系统搜索' })).toBeInTheDocument()

    await user.click(screen.getByRole('menuitem', { name: '在线搜索' }))

    expect(onOpenSkillMarketplace).toHaveBeenCalledTimes(1)
    expect(onCreate).not.toHaveBeenCalled()

    await user.click(screen.getByRole('menuitem', { name: '本地导入' }))

    expect(onCreate).toHaveBeenCalledWith('skill')

    await user.click(screen.getByRole('menuitem', { name: '系统搜索' }))

    expect(onOpenSystemSkills).toHaveBeenCalledTimes(1)
  })

  it('hides system search when no current agent is available', () => {
    renderResourceGrid({ activeResourceType: 'skill' })

    fireEvent.click(screen.getByRole('button', { name: '添加技能' }))

    expect(screen.queryByRole('menuitem', { name: '系统搜索' })).not.toBeInTheDocument()
  })

  it('offers Agent creation when the builtin creator is available', async () => {
    const user = userEvent.setup()
    const onCreateSkillWithAgent = vi.fn()

    renderResourceGrid({ activeResourceType: 'skill', onCreateSkillWithAgent })
    await user.click(screen.getByRole('button', { name: '添加技能' }))
    await user.click(screen.getByRole('menuitem', { name: '通过 Agent 创建' }))

    expect(onCreateSkillWithAgent).toHaveBeenCalledOnce()
  })
})

describe('ResourceGrid group toolbar management', () => {
  beforeEach(() => {
    deleteGroupMock.mockReset()
    updateGroupMock.mockReset()
  })
  afterEach(() => {
    mockUseQuery.mockImplementation(defaultQuery)
    mockUseMutation.mockImplementation(defaultMutation)
  })

  it('confirms the reviewed name and shows the recovery as pending until sync confirms it', async () => {
    const user = userEvent.setup()
    const group = {
      id: 'group-alpha',
      name: 'Research',
      alternateName: 'Offline research',
      deletedRevision: 2,
      pending: false
    }
    const restore = vi.fn().mockResolvedValue(undefined)
    MockUseDataApiUtils.mockQueryData('/groups/recovery', [group])
    MockUseDataApiUtils.mockMutationWithTrigger('POST', '/groups/:id/recovery', restore)
    const { rerender } = renderResourceGrid()

    await user.click(screen.getByRole('button', { name: '已删除分组' }))
    await user.click(screen.getByRole('button', { name: 'Research' }))
    await user.click(screen.getByRole('button', { name: 'Offline research' }))
    expect(restore).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: '恢复' }))
    expect(restore).toHaveBeenCalledExactlyOnceWith({
      params: { id: group.id },
      body: { deletedRevision: 2, name: 'Offline research' }
    })
    MockUseDataApiUtils.mockQueryData('/groups/recovery', [{ ...group, pending: true }])
    rerender(resourceGrid())
    expect(screen.getByText('等待同步')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Research' })).toBeDisabled()

    MockUseDataApiUtils.mockQueryData('/groups/recovery', [])
    rerender(resourceGrid())
    expect(screen.queryByText('等待同步')).not.toBeInTheDocument()
  })

  it('requires a new review when the deletion revision changes while the dialog is open', async () => {
    const user = userEvent.setup()
    const group = { id: 'group-alpha', name: 'Research', deletedRevision: 2, pending: false }
    const restore = vi.fn().mockResolvedValue(undefined)
    const refetch = vi.fn().mockResolvedValue(undefined)
    MockUseDataApiUtils.mockQueryResult('/groups/recovery', { data: [group], refetch })
    MockUseDataApiUtils.mockMutationWithTrigger('POST', '/groups/:id/recovery', restore)
    const { rerender } = renderResourceGrid()

    await user.click(screen.getByRole('button', { name: '已删除分组' }))
    await user.click(screen.getByRole('button', { name: 'Research' }))
    act(() => MockUseDataApiUtils.emitDataChange([{ endpoint: '/groups/recovery', kind: 'membership' }]))
    expect(refetch).toHaveBeenCalled()
    MockUseDataApiUtils.mockQueryData('/groups/recovery', [{ ...group, deletedRevision: 4 }])
    rerender(resourceGrid())
    expect(screen.getByRole('alert')).toHaveTextContent('删除版本已变更，请重新查看。')
    expect(screen.getByRole('button', { name: '恢复' })).toBeDisabled()
    expect(restore).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: 'common.back' }))
    await user.click(screen.getByRole('button', { name: 'Research' }))
    await user.click(screen.getByRole('button', { name: '恢复' }))
    expect(restore).toHaveBeenCalledExactlyOnceWith({ params: { id: group.id }, body: { deletedRevision: 4 } })
  })

  it('renames a group from the right-click menu', async () => {
    const user = userEvent.setup()
    const onGroupFilter = vi.fn()
    updateGroupMock.mockResolvedValueOnce({
      id: 'group-alpha',
      entityType: 'assistant',
      name: 'renamed',
      orderKey: 'a0',
      createdAt: '2024-01-01T00:00:00.000Z',
      updatedAt: '2024-01-01T00:00:00.000Z'
    })

    renderResourceGrid({
      activeGroupId: 'group-alpha',
      onGroupFilter,
      groups: [{ id: 'group-alpha', name: 'alpha', count: 1 }]
    })

    fireEvent.contextMenu(screen.getByRole('button', { name: /alpha/ }), { clientX: 20, clientY: 30 })
    await user.click(screen.getByRole('button', { name: '重命名' }))
    fireEvent.change(screen.getByLabelText('重命名'), { target: { value: 'renamed' } })
    await user.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() => expect(updateGroupMock).toHaveBeenCalledWith('group-alpha', { name: 'renamed' }))
    expect(onGroupFilter).not.toHaveBeenCalled()
  })

  it('confirms before deleting a group from the right-click menu', async () => {
    const user = userEvent.setup()
    const onGroupFilter = vi.fn()

    renderResourceGrid({
      activeGroupId: 'group-alpha',
      onGroupFilter,
      groups: [{ id: 'group-alpha', name: 'alpha', count: 1 }]
    })

    fireEvent.contextMenu(screen.getByRole('button', { name: /alpha/ }), { clientX: 20, clientY: 30 })
    await user.click(screen.getByRole('button', { name: '删除分组' }))

    expect(screen.getByRole('dialog')).toHaveTextContent('确定要删除这个分组吗？')
    expect(deleteGroupMock).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: '删除' }))

    await waitFor(() => expect(deleteGroupMock).toHaveBeenCalledWith('group-alpha'))
    expect(onGroupFilter).toHaveBeenCalledWith(null)
  })

  it('keeps the shared create-group dialog open when creation fails', async () => {
    const user = userEvent.setup()
    const onAddGroup = vi.fn().mockRejectedValueOnce(new Error('create failed'))

    renderResourceGrid({ onAddGroup })

    await user.click(screen.getByRole('button', { name: '分组' }))
    const input = screen.getByPlaceholderText('请输入分组名称...')
    await user.type(input, 'work')
    await user.click(screen.getByRole('button', { name: 'common.add' }))

    expect(await screen.findByText('创建分组失败: create failed')).toBeInTheDocument()
    expect(input).toBeInTheDocument()
    expect(input).toHaveValue('work')
    await waitFor(() => expect(input).not.toBeDisabled())
  })

  it('keeps the rename dialog open and clears pending state when rename fails', async () => {
    const user = userEvent.setup()
    updateGroupMock.mockRejectedValueOnce(new Error('rename failed'))

    renderResourceGrid({ groups: [{ id: 'group-alpha', name: 'alpha', count: 1 }] })

    fireEvent.contextMenu(screen.getByRole('button', { name: /alpha/ }), { clientX: 20, clientY: 30 })
    await user.click(screen.getByRole('button', { name: '重命名' }))
    const input = screen.getByLabelText('重命名')
    await user.clear(input)
    await user.type(input, 'renamed')
    await user.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('rename failed'))
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    expect(input).toHaveValue('renamed')
    await waitFor(() => expect(input).not.toBeDisabled())
    await waitFor(() => expect(screen.getByRole('button', { name: 'common.cancel' })).not.toBeDisabled())
  })

  it('keeps the delete dialog and active filter when deletion fails, then allows retry', async () => {
    const user = userEvent.setup()
    const onGroupFilter = vi.fn()
    deleteGroupMock.mockRejectedValueOnce(new Error('delete failed')).mockResolvedValueOnce(undefined)

    renderResourceGrid({
      activeGroupId: 'group-alpha',
      onGroupFilter,
      groups: [{ id: 'group-alpha', name: 'alpha', count: 1 }]
    })

    fireEvent.contextMenu(screen.getByRole('button', { name: /alpha/ }), { clientX: 20, clientY: 30 })
    await user.click(screen.getByRole('button', { name: '删除分组' }))
    await user.click(screen.getByRole('button', { name: '删除' }))

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('delete failed'))
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    expect(onGroupFilter).not.toHaveBeenCalled()

    const confirmButton = screen.getByRole('button', { name: '删除' })
    await waitFor(() => expect(confirmButton).not.toBeDisabled())
    await user.click(confirmButton)
    await waitFor(() => expect(deleteGroupMock).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(onGroupFilter).toHaveBeenCalledWith(null))
  })
})

describe('ResourceGrid card actions', () => {
  it('toggles a Skill globally from its settings card without opening the card', async () => {
    const user = userEvent.setup()
    const onEdit = vi.fn()
    updateSkillGlobalEnabledMock.mockResolvedValueOnce({})

    render(
      <ResourceCard
        resource={createSkillResource(null, true)}
        variant="settings"
        {...getResourceCardProps({ onEdit })}
      />
    )

    const toggle = screen.getByRole('switch', { name: '全局启用技能' })
    expect(toggle).toHaveAttribute('aria-checked', 'true')
    await user.click(toggle)

    expect(updateSkillGlobalEnabledMock).toHaveBeenCalledWith(false)
    expect(onEdit).not.toHaveBeenCalled()
  })

  it.each([
    ['ready', 'Mcv Parent Switch · common.disabled. settings.skills.manageInPlugins'],
    ['loading', 'common.loading'],
    ['error', 'marketplace.catalog_load_failed']
  ] as const)('protects the saved preference until the parent is enabled (catalog %s)', async (status, reason) => {
    const user = userEvent.setup()
    const skill = createSkillResource(null, false)
    const parent = { id: 'mcv-parent-switch', display: { displayName: 'Mcv Parent Switch' } }
    skill.raw = { ...skill.raw, source: 'plugin', sourcePluginId: parent.id }
    const ctx = extensionsContextMock.value
    ctx.pluginsCatalogStatus = status
    if (status === 'ready') ctx.pluginsCatalog = [{ ...parent, installState: 'installed-disabled' }]
    const props = getResourceCardProps()
    const { rerender } = render(<ResourceCard resource={skill} variant="settings" {...props} />)
    const toggle = screen.getByRole('switch', { name: '全局启用技能' })

    await user.click(toggle)
    toggle.focus()
    await user.keyboard(' {Enter}')
    expect(updateSkillGlobalEnabledMock).not.toHaveBeenCalled()
    expect(toggle).toBeDisabled()
    expect(toggle).toHaveAttribute('aria-checked', 'false')
    expect(toggle).toHaveAccessibleDescription(reason)
    await user.hover(toggle.parentElement!)
    expect(await screen.findByRole('tooltip', { name: reason })).toBeVisible()

    ctx.pluginsCatalogStatus = 'ready'
    ctx.pluginsCatalog = [{ ...parent, installState: 'installed-enabled' }]
    rerender(<ResourceCard resource={skill} variant="settings" {...props} />)
    expect(toggle).toBeEnabled()
    expect(toggle).toHaveAttribute('aria-checked', 'false')
    await user.click(toggle)
    expect(updateSkillGlobalEnabledMock).toHaveBeenCalledExactlyOnceWith(true)
  })

  it.each(['ready', 'loading', 'error'] as const)(
    'keeps local skills editable when the catalog is %s',
    async (status) => {
      extensionsContextMock.value.pluginsCatalogStatus = status
      extensionsContextMock.value.pluginsCatalog = [
        { id: 'other', installState: 'installed-disabled', display: { displayName: 'Other' } }
      ]
      render(<ResourceCard resource={createSkillResource()} variant="settings" {...getResourceCardProps()} />)
      await userEvent.setup().click(screen.getByRole('switch', { name: '全局启用技能' }))
      expect(updateSkillGlobalEnabledMock).toHaveBeenCalledExactlyOnceWith(false)
    }
  )

  it('allows disabling a skill from an enabled plugin', async () => {
    const skill = createSkillResource()
    skill.raw = { ...skill.raw, source: 'plugin', sourcePluginId: 'mcv-parent-switch' }
    extensionsContextMock.value.pluginsCatalog = [
      { id: 'mcv-parent-switch', installState: 'installed-enabled', display: { displayName: 'Mcv Parent Switch' } }
    ]
    render(<ResourceCard resource={skill} variant="settings" {...getResourceCardProps()} />)
    await userEvent.setup().click(screen.getByRole('switch', { name: '全局启用技能' }))
    expect(updateSkillGlobalEnabledMock).toHaveBeenCalledExactlyOnceWith(false)
  })

  it('shows the Skill version tag only when a version is available', () => {
    const { rerender } = render(<ResourceCard resource={createSkillResource('1.2.3')} {...getResourceCardProps()} />)

    expect(screen.getByText('1.2.3')).toBeInTheDocument()

    rerender(<ResourceCard resource={createSkillResource()} {...getResourceCardProps()} />)

    expect(screen.queryByText('1.2.3')).not.toBeInTheDocument()
  })

  it.each(['qa-skill-1215', 'skill-mcv-origin-deadbeef', 'skill-system-mcv-origin-deadbeef'])(
    'labels local standalone skill %s by its catalog origin in the settings list',
    (id) => {
      const skill = createSkillResource()
      skill.raw = { ...skill.raw, source: 'plugin', sourcePluginId: id, namespace: id }
      render(<ResourceCard resource={skill} variant="settings" {...getResourceCardProps()} />)

      expect(screen.getByText('本地')).toBeVisible()
    }
  )

  it('shows Plugin and offers plugin management for a manifest skill with a system wrapper ID', async () => {
    const id = 'skill-system-mcv-plugin-deadbeef'
    const skill = createSkillResource()
    skill.raw = { ...skill.raw, source: 'plugin', sourcePluginId: id, namespace: id }
    render(<ResourceCard resource={skill} variant="settings" {...getResourceCardProps()} />)

    expect(screen.queryByText('System import')).not.toBeInTheDocument()
    expect(screen.getByText('Plugin')).toBeVisible()
    await userEvent.setup().click(screen.getByRole('button', { name: /common.more/ }))
    expect(screen.getByRole('menuitem', { name: 'settings.skills.manageInPlugins' })).toBeInTheDocument()
  })

  it('keeps Try Now and More visible on every settings Skill card', async () => {
    const user = userEvent.setup()
    const skill = createSkillResource()
    const onLaunchSkill = vi.fn()
    const onDelete = vi.fn()

    render(<ResourceCard resource={skill} variant="settings" {...getResourceCardProps({ onDelete, onLaunchSkill })} />)

    expect(screen.getByText('本地')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '立即试用' }))
    expect(onLaunchSkill).toHaveBeenCalledExactlyOnceWith(skill)

    expect(screen.getByRole('button', { name: /common.more/ })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '删除' })).not.toBeInTheDocument()
  })

  it.each([createAssistantResource, createAgentResource])(
    'offers only archiving for owner cards',
    async (createResource) => {
      const user = userEvent.setup()
      const resource = createResource()
      const onDelete = vi.fn()
      render(<ResourceCard resource={resource} {...getResourceCardProps({ onDelete })} />)

      await user.click(screen.getByRole('button', { name: /common.more/ }))
      expect(screen.getByRole('menuitem', { name: 'common.archive' })).toBeInTheDocument()
      expect(screen.queryByRole('menuitem', { name: 'common.delete_permanently' })).not.toBeInTheDocument()
      await user.click(screen.getByRole('menuitem', { name: 'common.archive' }))
      await waitFor(() => expect(onDelete).toHaveBeenCalledExactlyOnceWith(resource))
      expect(screen.queryByRole('button', { name: '删除' })).not.toBeInTheDocument()
    }
  )

  it('shows a direct delete action when delete is the only card action', async () => {
    const user = userEvent.setup()
    const resource = createPromptResource()
    const onDelete = vi.fn()

    render(<ResourceCard resource={resource} {...getResourceCardProps({ onDelete })} />)

    expect(screen.queryByRole('button', { name: /common.more/ })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '删除' }))

    expect(onDelete).toHaveBeenCalledWith(resource)
  })
})

describe('Assistant preset preview dialog actions', () => {
  const preset = {
    id: '550e8400-e29b-41d4-a716-446655440000',
    name: 'Catalog Assistant',
    prompt: 'Prompt',
    group: ['Tools']
  }

  it('adds a preset from the preview dialog', async () => {
    const user = userEvent.setup()
    const onAdd = vi.fn()
    const onOpenChange = vi.fn()

    render(
      <AssistantPresetPreviewDialog
        preset={preset}
        open
        onOpenChange={onOpenChange}
        onAdd={onAdd}
        onOpenChat={vi.fn()}
      />
    )

    await user.click(screen.getByRole('button', { name: '添加' }))
    expect(onAdd).toHaveBeenCalled()
    expect(onOpenChange).not.toHaveBeenCalled()
  })

  it('opens chat for an added preset from the preview dialog', async () => {
    const user = userEvent.setup()
    const onAdd = vi.fn()
    const onOpenChat = vi.fn()
    const onOpenChange = vi.fn()

    render(
      <AssistantPresetPreviewDialog
        preset={preset}
        open
        addedAssistantId="assistant-created"
        onOpenChange={onOpenChange}
        onAdd={onAdd}
        onOpenChat={onOpenChat}
      />
    )

    await user.click(screen.getByRole('button', { name: '去对话' }))
    expect(onOpenChat).toHaveBeenCalledWith('assistant-created')
    expect(onOpenChange).toHaveBeenCalledWith(false)
    expect(onAdd).not.toHaveBeenCalled()
  })
})

describe('ResourceCardMenu group binding', () => {
  beforeEach(() => {
    updateAssistantMock.mockReset()
  })

  it('blocks a second group write while the first one is still pending', async () => {
    const user = userEvent.setup()
    const pendingUpdate = createDeferred<unknown>()
    updateAssistantMock.mockReturnValueOnce(pendingUpdate.promise)

    render(
      <ResourceCardMenu
        resource={createAssistantResource()}
        onClose={vi.fn()}
        onDuplicate={vi.fn()}
        onDelete={vi.fn()}
        onExport={vi.fn()}
        allGroups={assistantGroups}
      />
    )

    await user.click(screen.getByRole('button', { name: /common.more/ }))
    await user.click(screen.getByRole('button', { name: /library.action.manage_groups/ }))
    await user.click(screen.getByRole('menuitem', { name: 'alpha' }))

    await user.click(screen.getByRole('button', { name: /common.more/ }))
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /library.action.manage_groups/ })).toHaveAttribute(
        'aria-disabled',
        'true'
      )
    )
    expect(updateAssistantMock).toHaveBeenCalledTimes(1)

    pendingUpdate.resolve({})

    await waitFor(() => {
      expect(updateAssistantMock).toHaveBeenCalledWith({ groupId: 'group-alpha' })
    })
    expect(updateAssistantMock).toHaveBeenCalledTimes(1)
  })

  it('disables the current assistant group in the command submenu', async () => {
    const user = userEvent.setup()

    render(
      <ResourceCardMenu
        resource={createAssistantResource({ groupId: 'group-alpha', groupName: 'alpha' })}
        onClose={vi.fn()}
        onDuplicate={vi.fn()}
        onDelete={vi.fn()}
        onExport={vi.fn()}
        allGroups={assistantGroups}
      />
    )

    await user.click(screen.getByRole('button', { name: /common.more/ }))
    await user.click(screen.getByRole('button', { name: /library.action.manage_groups/ }))

    expect(screen.getByRole('menuitem', { name: 'alpha' })).toHaveAttribute('aria-disabled', 'true')
    expect(screen.getByRole('menuitem', { name: 'beta' })).not.toHaveAttribute('aria-disabled')
  })

  it('refreshes the disabled assistant group when the resource group changes', async () => {
    const user = userEvent.setup()
    const menuProps = {
      onClose: vi.fn(),
      onDuplicate: vi.fn(),
      onDelete: vi.fn(),
      onExport: vi.fn(),
      allGroups: assistantGroups
    }

    const { rerender } = render(
      <ResourceCardMenu
        resource={createAssistantResource({ groupId: 'group-alpha', groupName: 'alpha' })}
        {...menuProps}
      />
    )

    rerender(
      <ResourceCardMenu
        resource={createAssistantResource({ groupId: 'group-beta', groupName: 'beta' })}
        {...menuProps}
      />
    )

    await user.click(screen.getByRole('button', { name: /common.more/ }))
    await user.click(screen.getByRole('button', { name: /library.action.manage_groups/ }))

    expect(screen.getByRole('menuitem', { name: 'alpha' })).not.toHaveAttribute('aria-disabled')
    expect(screen.getByRole('menuitem', { name: 'beta' })).toHaveAttribute('aria-disabled', 'true')
  })

  it('replaces the current assistant group when a different group is selected', async () => {
    const user = userEvent.setup()
    updateAssistantMock.mockResolvedValue({})

    render(
      <ResourceCardMenu
        resource={createAssistantResource({ groupId: 'group-alpha', groupName: 'alpha' })}
        onClose={vi.fn()}
        onDuplicate={vi.fn()}
        onDelete={vi.fn()}
        onExport={vi.fn()}
        allGroups={assistantGroups}
      />
    )

    await user.click(screen.getByRole('button', { name: /common.more/ }))
    await user.click(screen.getByRole('button', { name: /library.action.manage_groups/ }))
    await user.click(screen.getByRole('menuitem', { name: 'beta' }))

    await waitFor(() => {
      expect(updateAssistantMock).toHaveBeenCalledWith({ groupId: 'group-beta' })
    })
  })

  it('keeps uninstall available for skill resources without extra menu actions', async () => {
    const user = userEvent.setup()

    render(
      <ResourceCardMenu
        resource={createSkillResource()}
        onClose={vi.fn()}
        onDuplicate={vi.fn()}
        onDelete={vi.fn()}
        onExport={vi.fn()}
        allGroups={[]}
      />
    )

    await user.click(screen.getByRole('button', { name: /common.more/ }))
    expect(screen.getByRole('menuitem', { name: /library.action.uninstall/ })).toBeInTheDocument()
  })

  it('replaces uninstall with Manage in Plugins for plugin-managed skills', async () => {
    const user = userEvent.setup()
    const onManagePlugin = vi.fn()
    const pluginSkill = createSkillResource()
    pluginSkill.raw = {
      ...pluginSkill.raw,
      source: 'plugin',
      sourcePluginId: 'acme-tools'
    }

    render(
      <ResourceCardMenu
        resource={pluginSkill}
        onClose={vi.fn()}
        onDuplicate={vi.fn()}
        onDelete={vi.fn()}
        onExport={vi.fn()}
        onManagePlugin={onManagePlugin}
        allGroups={[]}
      />
    )

    await user.click(screen.getByRole('button', { name: /common.more/ }))
    expect(screen.queryByRole('menuitem', { name: /library.action.uninstall/ })).not.toBeInTheDocument()
    await user.click(screen.getByRole('menuitem', { name: /settings.skills.manageInPlugins/ }))
    await waitFor(() => expect(onManagePlugin).toHaveBeenCalledWith('acme-tools'))
  })

  it('keeps uninstall available for standalone marketplace wrapper skills', async () => {
    const user = userEvent.setup()
    const wrapperSkill = createSkillResource()
    wrapperSkill.raw = {
      ...wrapperSkill.raw,
      source: 'plugin',
      sourcePluginId: 'cherryin-writer-1a2b3c4d'
    }

    extensionsContextMock.value = {
      ...extensionsContextMock.value,
      localStandaloneSkillWrapperIds: new Set<string>(),
      standaloneSkillWrapperIds: new Set(['cherryin-writer-1a2b3c4d'])
    }
    const { rerender } = render(
      <ResourceCardMenu
        resource={wrapperSkill}
        onClose={vi.fn()}
        onDuplicate={vi.fn()}
        onDelete={vi.fn()}
        onExport={vi.fn()}
        onManagePlugin={vi.fn()}
        allGroups={[]}
      />
    )

    await user.click(screen.getByRole('button', { name: /common.more/ }))
    expect(screen.getByRole('menuitem', { name: /library.action.uninstall/ })).toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: /settings.skills.manageInPlugins/ })).not.toBeInTheDocument()

    // Failing closed when expanded or wrapper ownership is absent hides direct uninstall.
    extensionsContextMock.value = {
      ...extensionsContextMock.value,
      localStandaloneSkillWrapperIds: new Set<string>(),
      standaloneSkillWrapperIds: new Set()
    }
    rerender(
      <ResourceCardMenu
        resource={wrapperSkill}
        onClose={vi.fn()}
        onDuplicate={vi.fn()}
        onDelete={vi.fn()}
        onExport={vi.fn()}
        onManagePlugin={vi.fn()}
        allGroups={[]}
      />
    )
    expect(screen.queryByRole('menuitem', { name: /library.action.uninstall/ })).not.toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: /settings.skills.manageInPlugins/ })).toBeInTheDocument()
  })

  it.each(['assistant', 'support'])('offers archive for the built-in %s', async (role) => {
    const user = userEvent.setup()
    const resource = {
      ...createAssistantResource(),
      type: 'agent',
      raw: { id: 'builtin', configuration: { builtin_role: role } }
    } as unknown as ResourceItem
    render(
      <ResourceCardMenu
        resource={resource}
        onClose={vi.fn()}
        onDuplicate={vi.fn()}
        onDelete={vi.fn()}
        onExport={vi.fn()}
        allGroups={[]}
      />
    )

    await user.click(screen.getByRole('button', { name: /common.more/ }))
    expect(screen.getByRole('menuitem', { name: 'common.archive' })).toBeVisible()
  })

  it('offers archive without permanent deletion for assistant resources', async () => {
    const user = userEvent.setup()
    const resource = createAssistantResource()
    const onDelete = vi.fn()

    render(
      <ResourceCardMenu
        resource={resource}
        onClose={vi.fn()}
        onDuplicate={vi.fn()}
        onDelete={onDelete}
        onExport={vi.fn()}
        allGroups={[]}
      />
    )

    await user.click(screen.getByRole('button', { name: /common.more/ }))
    expect(screen.queryByRole('button', { name: /common.edit/ })).not.toBeInTheDocument()
    expect(screen.getByTestId('menu-divider')).toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: 'common.delete_permanently' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('menuitem', { name: 'common.archive' }))
    await waitFor(() => expect(onDelete).toHaveBeenLastCalledWith(resource))
  })
})
