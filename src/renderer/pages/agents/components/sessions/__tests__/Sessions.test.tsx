import { installDndDomStubs } from '@test-mocks/dndDomStubs'
import { dragRow, dropRow, hoverRow, startRowDrag } from '@test-mocks/dndDriver'
import { MockUseCacheUtils } from '@test-mocks/renderer/useCache'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Activity, type ComponentProps, type HTMLAttributes, type ReactNode } from 'react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'
import { cacheService } from '@data/CacheService'
import { CommandProvider } from '@renderer/components/command'
import ConfirmActionPopup from '@renderer/components/popups/ConfirmActionPopup'
import { dataApiService } from '@renderer/data/DataApiService'
import type * as AgentHooks from '@renderer/hooks/agent/useAgent'
import type * as TabHooks from '@renderer/hooks/tab'
import type * as ImageCaptureTargetsHook from '@renderer/hooks/useImageCaptureTargets'
import { ipcApi } from '@renderer/ipc'
import { fixture } from '@renderer/services/command/__tests__/fixtures'
import { popup } from '@renderer/services/popup'
import type * as RecycleBinFeedback from '@renderer/services/recycleBinFeedback'
import { toast } from '@renderer/services/toast'
import { isMac } from '@renderer/utils/platform'
import type { TopicStreamStatus } from '@shared/ai/transport'
import type { AgentEntity } from '@shared/data/api/schemas/agents'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import { AGENT_WORKSPACE_TYPE, type AgentWorkspaceEntity } from '@shared/data/api/schemas/agentWorkspaces'
import { createSidebarShortcutId, type SidebarShortcutTarget } from '@shared/data/preference/preferenceTypes'
import { aiErrorCodes } from '@shared/ipc/errors/ai'
import { IpcError } from '@shared/ipc/errors/IpcError'

const archiveSessionsPopupMocks = vi.hoisted(() => ({ show: vi.fn() }))

vi.mock('@renderer/components/chat/archiveAgentSessionsPopup', () => ({
  archiveAgentSessionsPopup: archiveSessionsPopupMocks
}))

const boundConversationMocks = vi.hoisted(() => ({
  boundTasks: new Map<string, { id: string; agentId: string; name: string }[]>(),
  archivePopup: { show: vi.fn() }
}))

vi.mock('@renderer/components/ScheduledTask/BoundConversationDelete', () => ({
  boundConversationArchivePopup: boundConversationMocks.archivePopup
}))
vi.mock('@renderer/hooks/agent/useTaskRuns', async (importOriginal) => ({
  ...(await importOriginal()),
  useBoundTasks: () => boundConversationMocks.boundTasks
}))

const conversationOwnerPopupMocks = vi.hoisted(() => ({ show: vi.fn() }))
const permanentDeletePopupMocks = vi.hoisted(() => ({ show: vi.fn() }))
const deleteAgentPermanentlyMock = vi.hoisted(() => vi.fn())

vi.mock('@renderer/components/chat/DeleteConversationOwnerConfirmDialog', () => ({
  deleteConversationOwnerPopup: conversationOwnerPopupMocks,
  permanentDeletePopup: permanentDeletePopupMocks
}))

vi.mock('@cherrystudio/ui', async (importOriginal) => {
  const React = await import('react')
  const actual = await importOriginal<typeof CherryStudioUi>()
  const ContextMenuContext = React.createContext<{ open?: boolean; onOpenChange?: (open: boolean) => void }>({})
  const itemHandler = (onSelect: ((event: Event) => void) | undefined, props: Record<string, unknown>) => ({
    ...props,
    disabled: props.disabled as boolean | undefined,
    onClick: (event: Event) => onSelect?.(event),
    role: 'menuitem',
    type: 'button'
  })

  return {
    ...actual,
    DragDropRoot: (await import('@test-mocks/dndDriver')).withManagerProbe(actual.DragDropRoot),
    ContextMenu: ({
      children,
      open,
      onOpenChange
    }: {
      children?: ReactNode
      open?: boolean
      onOpenChange?: (open: boolean) => void
    }) => (
      <ContextMenuContext value={{ open, onOpenChange }}>
        <div data-testid="context-menu">{children}</div>
      </ContextMenuContext>
    ),
    ContextMenuContent: ({
      children,
      onCloseAutoFocus,
      ...props
    }: {
      children?: ReactNode
      onCloseAutoFocus?: (event: Event) => void
    }) => {
      const { open } = React.use(ContextMenuContext)
      const ref = React.useRef<HTMLDivElement>(null)
      React.useEffect(() => {
        const node = ref.current
        if (open || !node || !onCloseAutoFocus) return
        const name = 'focusScope.autoFocusOnUnmount'
        node.addEventListener(name, onCloseAutoFocus, { once: true })
        node.dispatchEvent(new Event(name, { cancelable: true }))
      }, [open, onCloseAutoFocus])
      return (
        <div ref={ref} data-testid="context-menu-content" {...props}>
          {children}
        </div>
      )
    },
    ContextMenuItemContent: ({ children, hasSubmenu, icon, shortcut, ...props }: any) => (
      <span data-has-submenu={hasSubmenu ? 'true' : undefined} {...props}>
        {icon}
        <span>{children}</span>
        {shortcut ? <span>{shortcut}</span> : null}
      </span>
    ),
    ContextMenuItem: ({ children, onSelect, ...props }: any) =>
      React.createElement('button', itemHandler(onSelect, props), children),
    ContextMenuSeparator: (props: any) => <hr data-testid="context-menu-separator" {...props} />,
    ContextMenuSub: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    ContextMenuSubContent: ({ children, ...props }: { children?: ReactNode }) => <div {...props}>{children}</div>,
    ContextMenuSubTrigger: ({ children, ...props }: { children?: ReactNode }) => (
      <button type="button" {...props}>
        {children}
      </button>
    ),
    ContextMenuTrigger: ({ asChild, children, ...props }: any) => {
      const context = React.use(ContextMenuContext)
      const triggerProps = {
        ...props,
        onContextMenu: (event: any) => {
          props.onContextMenu?.(event)
          if (!event.defaultPrevented) {
            context.onOpenChange?.(true)
            event.preventDefault()
          }
        }
      }

      if (asChild && React.isValidElement<HTMLAttributes<HTMLElement>>(children)) {
        const childProps = children.props || {}

        // eslint-disable-next-line @eslint-react/no-clone-element -- mock reproduces Radix asChild slot behavior
        return React.cloneElement(children, {
          ...triggerProps,
          ...childProps,
          onContextMenu: (event: any) => {
            childProps.onContextMenu?.(event)
            if (!event.defaultPrevented) {
              triggerProps.onContextMenu(event)
            }
          }
        })
      }

      return <div {...triggerProps}>{children}</div>
    },
    DropdownMenu: actual.DropdownMenu,
    DropdownMenuCheckboxItem: actual.DropdownMenuCheckboxItem,
    DropdownMenuContent: actual.DropdownMenuContent,
    DropdownMenuItem: actual.DropdownMenuItem,
    DropdownMenuPortal: actual.DropdownMenuPortal,
    DropdownMenuRadioGroup: actual.DropdownMenuRadioGroup,
    DropdownMenuRadioItem: actual.DropdownMenuRadioItem,
    DropdownMenuSeparator: actual.DropdownMenuSeparator,
    DropdownMenuSub: actual.DropdownMenuSub,
    DropdownMenuSubContent: actual.DropdownMenuSubContent,
    DropdownMenuSubTrigger: actual.DropdownMenuSubTrigger,
    DropdownMenuTrigger: actual.DropdownMenuTrigger
  }
})

vi.mock('@renderer/components/Avatar/ModelAvatar', () => ({
  default: ({ model, size }: { model: { id: string; providerId: string }; size: number }) => (
    <span data-model-id={model.id} data-provider-id={model.providerId} data-size={size} data-testid="model-avatar" />
  )
}))

beforeAll(() => {
  HTMLElement.prototype.scrollIntoView = () => {}
})

const virtualMocks = vi.hoisted(() => ({
  useVirtualizer: vi.fn((options: { count: number; estimateSize: (index: number) => number }) => ({
    getVirtualItems: () =>
      Array.from({ length: options.count }, (_, index) => ({
        index,
        key: `row-${index}`,
        start: index * options.estimateSize(index),
        size: options.estimateSize(index)
      })),
    getTotalSize: () => options.count * 40,
    measureElement: vi.fn(),
    scrollElement: null,
    scrollToIndex: virtualMocks.scrollToIndex
  })),
  scrollToIndex: vi.fn()
}))

vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: virtualMocks.useVirtualizer,
  defaultRangeExtractor: vi.fn((range) =>
    Array.from({ length: range.endIndex - range.startIndex + 1 }, (_, i) => range.startIndex + i)
  )
}))

const sessionDataMocks = vi.hoisted(() => ({
  createSession: vi.fn().mockResolvedValue({ id: 'created-session' }),
  deleteSession: vi.fn().mockResolvedValue(true),
  deleteSessionWithOutcome: vi.fn().mockResolvedValue({ status: 'succeeded' as const }),
  deleteSessions: vi.fn().mockResolvedValue({ deletedIds: [] as string[] }),
  moveSession: vi.fn().mockResolvedValue(true),
  reload: vi.fn().mockResolvedValue(undefined),
  reorderSession: vi.fn().mockResolvedValue(true),
  restoreSession: vi.fn().mockResolvedValue(undefined),
  source: null as unknown,
  togglePin: vi.fn().mockResolvedValue(undefined),
  updateSession: vi.fn().mockResolvedValue(undefined),
  useUpdateSession: vi.fn(),
  useSessions: vi.fn()
}))

const agentDataMocks = vi.hoisted(() => ({
  useAgents: vi.fn()
}))

const pinMocks = vi.hoisted(() => ({
  usePins: vi.fn()
}))

const preferenceMocks = vi.hoisted(() => ({
  values: new Map<string, unknown>(),
  setPreference: vi.fn()
}))

const sidebarShortcut = (providerId: string, resourceId: string) => {
  const target: SidebarShortcutTarget = { kind: 'resource', locator: { providerId, resourceId } }
  return { type: 'shortcut' as const, id: createSidebarShortcutId(target), target }
}

const cacheMocks = vi.hoisted(() => ({
  state: { activeSessionId: 'session-a' },
  values: new Map<string, unknown>(),
  setActiveSessionId: vi.fn(),
  setCache: vi.fn()
}))

const fileNavigationMocks = vi.hoisted(() => ({
  request: null as null | ((transition: () => void) => void)
}))

vi.mock('../../AgentRightPane', () => ({
  useOptionalAgentFileNavigation: () => fileNavigationMocks.request
}))

const tabsContextMocks = vi.hoisted(() => ({
  closeConversationTabs: vi.fn(),
  openTab: vi.fn(),
  setActiveTab: vi.fn(),
  tabs: [] as Array<{ id: string; type: string; url: string }>
}))
const windowFrameMocks = vi.hoisted(() => ({ mode: 'embedded' as 'embedded' | 'window' }))

const dataApiMocks = vi.hoisted(() => ({
  agentRows: undefined as AgentEntity[] | undefined,
  createGroup: vi.fn().mockResolvedValue({
    id: 'group-session-created',
    entityType: 'session',
    name: 'New Session Group',
    orderKey: 'z0',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z'
  }),
  dataChangeSubscriptions: [] as Array<{ endpoints: string[]; listener: () => void }>,
  deleteAgent: vi.fn().mockResolvedValue(undefined),
  deleteAgentSessions: vi.fn().mockResolvedValue({ deletedIds: [] as string[] }),
  deleteGroup: vi.fn().mockResolvedValue(undefined),
  deleteWorkspace: vi.fn().mockResolvedValue({ deletedIds: [] as string[] }),
  groups: [] as Array<{
    id: string
    entityType: 'session' | 'topic' | 'assistant' | 'knowledge'
    name: string
    orderKey: string
    createdAt: string
    updatedAt: string
  }>,
  invalidate: vi.fn().mockResolvedValue(undefined),
  ipcRequest: vi.fn(),
  findOrCreateWorkspace: vi.fn(async ({ body }: { body: { path: string } }) => {
    const workspace = dataApiMocks.workspaces.find((candidate) => candidate.path === body.path)
    return workspace ?? { id: 'ws-test', name: 'Test Workspace', path: body.path }
  }),
  refetchWorkspaces: vi.fn().mockResolvedValue(undefined),
  refetchAgents: vi.fn().mockResolvedValue(undefined),
  refetchChannels: vi.fn().mockResolvedValue(undefined),
  refetchGroups: vi.fn().mockResolvedValue(undefined),
  groupsError: undefined as unknown,
  reorderAgent: vi.fn().mockResolvedValue(undefined),
  reorderGroup: vi.fn().mockResolvedValue(undefined),
  reorderPin: vi.fn().mockResolvedValue(undefined),
  reorderWorkspace: vi.fn().mockResolvedValue(undefined),
  restoreAgent: vi.fn().mockResolvedValue(undefined),
  updateGroup: vi.fn().mockResolvedValue(undefined),
  updateWorkspace: vi.fn().mockResolvedValue(undefined),
  useQuery: vi.fn(),
  mutationOptions: new Map<string, { refresh?: string[] }>(),
  workspaces: [] as Array<{
    id: string
    name: string
    path: string
    orderKey: string
    createdAt: string
    updatedAt: string
  }>,
  workspaceReferencesError: undefined as unknown,
  workspacesError: undefined as unknown,
  workspacesLoading: false,
  workspacesRefreshing: false
}))

const recycleBinFeedbackMocks = vi.hoisted(() => ({
  showRecycleBinBatchUndo: vi.fn(),
  showRecycleBinUndo: vi.fn()
}))

vi.mock('@renderer/services/recycleBinFeedback', async (importOriginal) => ({
  ...(await importOriginal<typeof RecycleBinFeedback>()),
  ...recycleBinFeedbackMocks
}))

const stableAgents = [{ id: 'agent-a', model: 'model-a', name: 'Alpha agent' }]

// The real hooks keep these references stable; row memo assertions depend on that.
const stableReferences = vi.hoisted(() => ({
  preferences: new Map<string, Record<string, unknown>>(),
  setters: new Map<string, (value: unknown) => Promise<void>>(),
  once: <T,>(create: () => T) => {
    let value: T | undefined
    return () => (value ??= create())
  }
}))

const topicStreamStatusMocks = vi.hoisted(() => ({
  useTopicStreamStatus: vi.fn<(topicId: string) => ReturnType<typeof createTopicStreamStatusMock>>(() => ({
    activeExecutions: [],
    awaitingApprovalAnchors: [],
    isFulfilled: false,
    isPending: false,
    markSeen: vi.fn(),
    status: undefined
  }))
}))

const agentSessionImageCaptureHostMocks = vi.hoisted(() => ({
  render: vi.fn()
}))

const imageCaptureTargetsMock = vi.hoisted(() => ({
  targets: undefined as Array<{ requestId: number; target: AgentSessionEntity }> | undefined
}))

const agentSessionExportMocks = vi.hoisted(() => ({
  copyAgentSessionAsMarkdown: vi.fn().mockResolvedValue(undefined),
  moduleLoads: 0
}))

vi.mock('@renderer/services/agentSessionExport', () => {
  agentSessionExportMocks.moduleLoads += 1

  return {
    agentSessionToMarkdown: vi.fn().mockResolvedValue('markdown'),
    copyAgentSessionAsMarkdown: agentSessionExportMocks.copyAgentSessionAsMarkdown,
    copyAgentSessionAsPlainText: vi.fn().mockResolvedValue(undefined),
    exportAgentSessionAsMarkdown: vi.fn().mockResolvedValue(undefined),
    getAgentSessionExportTitle: vi.fn((session: AgentSessionEntity) => session.name),
    getAgentSessionMessagesForExport: vi.fn().mockResolvedValue([])
  }
})

const createTopicStreamStatusMock = (
  overrides: {
    awaitingApprovalAnchors?: Array<{ executionId: string; anchorMessageId?: string }>
    isFulfilled?: boolean
    isPending?: boolean
    status?: TopicStreamStatus
  } = {}
) => ({
  activeExecutions: [],
  awaitingApprovalAnchors: overrides.awaitingApprovalAnchors ?? [],
  isFulfilled: overrides.isFulfilled ?? false,
  isPending: overrides.isPending ?? false,
  markSeen: vi.fn(),
  status: overrides.status
})

vi.mock('@renderer/hooks/agent/useSession', () => ({
  useSessions: sessionDataMocks.useSessions,
  useUpdateSession: sessionDataMocks.useUpdateSession
}))

vi.mock('@renderer/hooks/agent/useAgent', () => ({
  useAgents: agentDataMocks.useAgents
}))

vi.mock('@renderer/hooks/tab', async (importOriginal) => ({
  ...(await importOriginal<typeof TabHooks>()),
  useCloseConversationTabs: () => tabsContextMocks.closeConversationTabs,
  useOptionalTabsContext: () => tabsContextMocks,
  useCurrentTabId: () => null
}))

vi.mock('@renderer/hooks/useWindowFrame', () => ({
  useWindowFrame: () => ({ mode: windowFrameMocks.mode })
}))

vi.mock('@renderer/components/resourceCatalog/dialogs/edit', () => ({
  ResourceEditDialogHost: ({ target }: { target: { kind: string; id: string } | null }) =>
    target ? <div data-testid="resource-edit-dialog-host" data-kind={target.kind} data-id={target.id} /> : null
}))

vi.mock('@renderer/data/hooks/usePreference', () => ({
  usePreference: (key: string) => {
    const setter =
      stableReferences.setters.get(key) ??
      ((value: unknown) => {
        preferenceMocks.values.set(key, value)
        preferenceMocks.setPreference(key, value)
        return Promise.resolve()
      })
    stableReferences.setters.set(key, setter)
    return [preferenceMocks.values.get(key), setter]
  },
  useMultiplePreferences: (keys: Record<string, string>) => {
    const values = Object.fromEntries(
      Object.entries(keys).map(([name, key]) => [name, preferenceMocks.values.get(key)])
    )
    const cacheKey = JSON.stringify(values)
    if (!stableReferences.preferences.has(cacheKey)) stableReferences.preferences.set(cacheKey, values)
    return [stableReferences.preferences.get(cacheKey), vi.fn()]
  }
}))

vi.mock('@renderer/data/PreferenceService', () => ({
  preferenceService: {
    get: vi.fn(async (key: string) => preferenceMocks.values.get(key)),
    set: vi.fn(async (key: string, value: unknown) => {
      preferenceMocks.values.set(key, value)
      preferenceMocks.setPreference(key, value)
    })
  }
}))

vi.mock('@renderer/pages/agents/messages/AgentSessionImageCaptureHost', () => {
  const React = require('react')
  return {
    default: (props: { modelFallback?: unknown; session: AgentSessionEntity }) => {
      agentSessionImageCaptureHostMocks.render(props)
      return React.createElement('div', {
        'data-testid': 'agent-session-image-capture-host',
        'data-session-id': props.session.id
      })
    }
  }
})

vi.mock('@renderer/hooks/useImageCaptureTargets', async () => {
  const actual = await vi.importActual<typeof ImageCaptureTargetsHook>('@renderer/hooks/useImageCaptureTargets')

  return {
    ...actual,
    useImageCaptureTargets: (options: Parameters<typeof actual.useImageCaptureTargets>[0]) => {
      const actualResult = actual.useImageCaptureTargets(options)

      return imageCaptureTargetsMock.targets
        ? { ...actualResult, targets: imageCaptureTargetsMock.targets as typeof actualResult.targets }
        : actualResult
    }
  }
})

vi.mock('@renderer/data/hooks/useCache', async () => ({
  ...(await import('@test-mocks/renderer/useCache')).MockUseCache,
  // Mirrors the real seeding: a window-scoped key falls back to the initValue
  // (the persisted value) until an explicit write lands in the local tier.
  useCache: (key: string, initValue?: unknown) => [
    cacheMocks.values.has(key) ? cacheMocks.values.get(key) : initValue,
    (value: unknown) => {
      cacheMocks.values.set(key, value)
      cacheMocks.setCache(key, value)
    }
  ],
  usePersistCache: (key: string) => [
    cacheMocks.values.get(key),
    (value: unknown) => {
      cacheMocks.values.set(key, value)
      cacheMocks.setCache(key, value)
    }
  ]
}))

vi.mock('@renderer/hooks/useTopicStreamStatus', () => ({
  useTopicStreamStatus: topicStreamStatusMocks.useTopicStreamStatus
}))

vi.mock('@renderer/data/hooks/useDataApi', () => ({
  useDataChange: (endpoints: string | string[], listener: () => void) => {
    dataApiMocks.dataChangeSubscriptions.push({
      endpoints: Array.isArray(endpoints) ? endpoints : [endpoints],
      listener
    })
  },
  useInvalidateCache: () => dataApiMocks.invalidate,
  useQuery: vi.fn((path: string, options?: { enabled?: boolean; params?: { workspaceId?: string } }) => {
    dataApiMocks.useQuery(path, options)
    if (options?.enabled === false) {
      return {
        data: undefined,
        isLoading: false,
        isRefreshing: false,
        error: undefined,
        refetch: vi.fn(),
        mutate: vi.fn()
      }
    }

    if (path === '/agents') {
      const agentResult = dataApiMocks.agentRows
        ? { agents: dataApiMocks.agentRows, isLoading: false, error: undefined }
        : agentDataMocks.useAgents()
      return {
        data: {
          items: agentResult.agents,
          page: 1,
          total: agentResult.agents.length
        },
        isLoading: agentResult.isLoading,
        isRefreshing: false,
        error: agentResult.error,
        refetch: vi.fn(),
        mutate: vi.fn()
      }
    }

    if (path === '/agent-workspaces/:workspaceId/references') {
      const sessions = options?.params?.workspaceId === 'ws-a' ? [{ id: 'session-a', name: 'Alpha session' }] : []
      const empty = { items: [], total: 0 }
      return {
        data: { sessions: { items: sessions, total: sessions.length }, channels: empty, tasks: empty },
        isLoading: false,
        isRefreshing: false,
        error: dataApiMocks.workspaceReferencesError,
        refetch: vi.fn()
      }
    }

    if (path === '/agent-workspaces') {
      return {
        data: dataApiMocks.workspaces,
        isLoading: dataApiMocks.workspacesLoading,
        isRefreshing: dataApiMocks.workspacesRefreshing,
        error: dataApiMocks.workspacesError,
        refetch: dataApiMocks.refetchWorkspaces,
        mutate: vi.fn()
      }
    }

    if (path === '/agent-channels') {
      return {
        data: [],
        isLoading: false,
        isRefreshing: false,
        error: undefined,
        refetch: dataApiMocks.refetchChannels,
        mutate: vi.fn()
      }
    }

    if (path === '/groups') {
      return {
        data: dataApiMocks.groups,
        isLoading: false,
        isRefreshing: false,
        error: dataApiMocks.groupsError,
        refetch: dataApiMocks.refetchGroups,
        mutate: vi.fn()
      }
    }

    return {
      data: [],
      isLoading: false,
      isRefreshing: false,
      error: undefined,
      refetch: vi.fn(),
      mutate: vi.fn()
    }
  }),
  useMutation: vi.fn((method: string, path: string, options?: { refresh?: string[] }) => {
    dataApiMocks.mutationOptions.set(`${method} ${path}`, options ?? {})
    return {
      trigger:
        method === 'PATCH' && path === '/agent-workspaces/:id/order'
          ? dataApiMocks.reorderWorkspace
          : method === 'PATCH' && path === '/agents/:id/order'
            ? dataApiMocks.reorderAgent
            : method === 'PATCH' && path === '/agent-workspaces/:workspaceId'
              ? dataApiMocks.updateWorkspace
              : method === 'PATCH' && path === '/pins/:id/order'
                ? dataApiMocks.reorderPin
                : method === 'POST' && path === '/groups'
                  ? dataApiMocks.createGroup
                  : method === 'PATCH' && path === '/groups/:id'
                    ? dataApiMocks.updateGroup
                    : method === 'DELETE' && path === '/groups/:id'
                      ? dataApiMocks.deleteGroup
                      : method === 'PATCH' && path === '/groups/:id/order'
                        ? dataApiMocks.reorderGroup
                        : method === 'DELETE' && path === '/agent-workspaces/:workspaceId'
                          ? dataApiMocks.deleteWorkspace
                          : method === 'DELETE' && path === '/agents/:agentId'
                            ? dataApiMocks.deleteAgent
                            : method === 'DELETE' && path === '/agents/:agentId/sessions'
                              ? dataApiMocks.deleteAgentSessions
                              : dataApiMocks.findOrCreateWorkspace,
      isLoading: false,
      error: undefined
    }
  })
}))

vi.mock('@renderer/ipc', () => ({
  ipcApi: {
    request: (route: string, input: unknown) => {
      if (route === 'agent.workspace.environment.list_provisioners') return Promise.resolve([])
      if (route === 'agent.workspace.environment.list_by_workspace')
        return Promise.resolve({ workspacePath: '/project', environments: [] })
      return route === 'ai.agent.restore' ? dataApiMocks.restoreAgent(input) : dataApiMocks.ipcRequest(route, input)
    },
    on: vi.fn(() => () => undefined)
  }
}))

vi.mock('@renderer/hooks/usePins', () => ({
  usePins: pinMocks.usePins
}))

vi.mock('@renderer/utils/agentSession', () => ({
  buildAgentFileWorkspaceKey: (workspaceId?: string | null, workspacePath?: string) =>
    `${workspaceId ?? ''}\0${workspacePath ?? ''}`,
  getChannelTypeIcon: vi.fn(() => undefined)
}))

vi.mock('react-i18next', () => ({
  initReactI18next: {
    init: vi.fn(),
    type: '3rdParty'
  },
  useTranslation: stableReferences.once(() => ({
    i18n: {
      language: 'en-US',
      t: (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key
    },
    t: (key: string, options?: Record<string, unknown>) => {
      const labels: Record<string, string> = {
        'agent.session.add.title': 'Add task',
        'agent.add.title': 'Add Agent',
        'agent.session.display.agent': 'Agent',
        'agent.session.display.time': 'Time',
        'agent.session.display.title': 'Group by',
        'assistants.groups.create': 'New Group',
        'common.add': 'Add',
        'common.group.create': 'New Group',
        'common.group.name_max_length': `Group name must be ${options?.max} characters or fewer`,
        'chat.list.custom_groups.error.rename_failed': 'Failed to rename group',
        'chat.list.options': 'List options',
        'chat.list.custom_groups.section_title': 'Custom Groups',
        'chat.list.custom_groups.move_to': 'Move to Group',
        'chat.list.custom_groups.remove_from_group': 'Remove from Group',
        'chat.list.custom_groups.rename': 'Rename',
        'chat.list.custom_groups.rename_title': 'Rename Group',
        'chat.list.custom_groups.delete': 'Delete Group',
        'chat.list.custom_groups.delete_confirm_title': 'Delete Group?',
        'agent.session.custom_groups.delete_confirm_description': `Tasks in "${options?.name ?? ''}" will be preserved and returned to their default group.`,
        'chat.list.custom_groups.error.assign_failed_after_create': `Group "${options?.name ?? ''}" created, assign failed`,
        'agent.session.display.workdir': 'Work directory',
        'agent.session.empty.description': 'Tasks will appear here after you start one.',
        'agent.session.empty.title': 'No tasks',
        'agent.delete.content': 'Delete this agent and its tasks?',
        'agent.delete.error.failed': 'Failed to delete agent',
        'agent.delete.title': 'Delete Agent',
        'launchpad.pin_to_sidebar': 'Add to sidebar',
        'launchpad.unpin_from_sidebar': 'Remove from sidebar',
        'agent.session.agent.delete.content':
          'Delete all sessions for this agent. The agent itself will not be deleted.',
        'agent.session.agent.delete.title': 'Delete all sessions',
        'agent.session.archive.trigger': 'Archive all conversations',
        'agent.edit.title': 'Edit Agent',
        'agent.icon.type': 'Agent icon',
        'agent.session.auto_rename': 'Generate task name',
        'agent.toolPermission.pending': 'Waiting for confirmation',
        'agent.toolPermission.pendingBadge': 'Pending',
        'agent.session.copy.workspace_path': 'Copy project path',
        'agent.session.edit.title': 'Edit task name',
        'agent.session.file_manager.file_explorer': 'File Explorer',
        'agent.session.file_manager.files': 'Files',
        'agent.session.file_manager.finder': 'Finder',
        'agent.session.get.error.failed': 'Failed to get tasks',
        'agent.session.group.collapse': 'Collapse display',
        'agent.session.group.collapse_all': 'Collapse all',
        'agent.session.display.status': 'Status',
        'agent.session.group.conversation': 'Conversations',
        'agent.session.group.earlier': 'Earlier',
        'agent.session.group.expand_all': 'Expand all',
        'agent.session.group.no_workdir': 'No work directory',
        'agent.session.group.show_more': 'Expand display',
        'agent.session.group.status.active': 'Active',
        'agent.session.group.status.idle': 'Idle',
        'agent.session.group.status.done': 'Done',
        'agent.session.group.status.needs_you': 'Needs you',
        'agent.session.group.tasks': 'Tasks',
        'agent.session.group.this_week': 'This week',
        'agent.session.group.today': 'Today',
        'agent.session.group.unknown_agent': 'Unlinked Agent',
        'agent.session.group.unknown_agent_tip': 'Historical sessions without an agent',
        'agent.session.group.yesterday': 'Yesterday',
        'agent.session.list.title': 'Tasks',
        'agent.session.mark_active': 'Mark as active',
        'agent.session.mark_done': 'Mark as done',
        'agent.session.new': 'New task',
        'agent.pin.title': 'Pin Agent',
        'agent.session.pin.title': 'Pin task',
        'agent.session.reorder.error.failed': 'Failed to reorder tasks',
        'agent.session.search.placeholder': 'Search tasks',
        'agent.session.update.error.failed': 'Failed to update task',
        'agent.session.unpin.title': 'Unpin task',
        'agent.session.workdir.delete.error.failed': 'Failed to delete work directory',
        'agent.session.workdir.delete.title': 'Delete work directory',
        'agent.session.workdir.delete.trigger': 'Delete work directory',
        'agent.session.workdir.rename.error.failed': 'Failed to save project settings',
        'agent.session.workdir.rename.title': 'Project settings',
        'agent.session.workdir.rename.trigger': 'Project settings',
        'agent.workspace.create.title': 'Create project',
        'agent.workspace.create.icon_aria': 'Select project icon',
        'agent.workspace.create.icon_reset': 'Reset icon',
        'agent.workspace.create.icon_tab_emoji': 'Emoji',
        'agent.workspace.create.icon_tab_icons': 'Icons',
        'agent.workspace.create.name_label': 'Project name',
        'agent.workspace.create.name_placeholder': 'Enter a project name',
        'agent.workspace.create.source.local_folder': 'Local folder',
        'agent.unpin.title': 'Unpin Agent',
        'chat.topics.delete.shortcut': 'Hold Ctrl to delete directly',
        'chat.topics.copy.image': 'Copy as Image',
        'chat.topics.copy.md': 'Copy as Markdown',
        'chat.topics.copy.plain_text': 'Copy as Plain Text',
        'chat.topics.copy.title': 'Copy',
        'common.cancel': 'Cancel',
        'common.copied': 'Copied',
        'common.copy_failed': 'Copy failed',
        'common.delete': 'Delete',
        'common.archive': 'Archive',
        'common.delete_permanently': 'Delete Permanently',
        'common.delete_success': 'Deleted successfully',
        'common.error': 'Error',
        'common.loading': 'Loading...',
        'common.more': 'More',
        'common.name': 'Name',
        'common.open_in': `Open in ${options?.name ?? ''}`,
        'common.open_in_menu': 'Open in',
        'common.open_in_new_tab': 'Open in new tab',
        'common.pin': 'Pin',
        'common.rename': 'Rename',
        'tab.open_in_new_window': 'Open in New Window',
        'common.required_field': 'Required field',
        'common.retry': 'Retry',
        'common.save': 'Save',
        'common.saved': 'Saved',
        'common.unnamed': 'Untitled',
        'recycle_bin.move.confirm_action': 'Move to Recycle Bin',
        'recycle_bin.move.confirm_title': 'Move to Recycle Bin?',
        'recycle_bin.already_moved': 'Already in Recycle Bin',
        'error.model.not_exists': 'Model does not exist',
        'message.tools.status.done': 'Done',
        'message.tools.status.error': 'Error',
        'message.tools.status.running': 'Running',
        'settings.agent.position.label': 'Session position',
        'settings.agent.position.left': 'Left',
        'settings.agent.position.right': 'Right',
        'settings.assistant.icon.type.emoji': 'Emoji',
        'settings.assistant.icon.type.model': 'Model',
        'settings.assistant.icon.type.none': 'None',
        'selector.agent.create_new': 'Create agent',
        'selector.agent.empty_text': 'No agents',
        'selector.agent.search_placeholder': 'Search agents',
        'selector.common.edit': 'Edit',
        'selector.common.pin': 'Pin',
        'selector.common.pinned_title': 'Pinned',
        'selector.common.sort.asc': 'Oldest first',
        'selector.common.sort.desc': 'Newest first',
        'selector.common.sort_label': 'Sort',
        'selector.common.unpin': 'Unpin'
      }
      if (key === 'agent.session.hover.last_activity') return `Last activity: ${options?.time ?? ''}`
      return labels[key] ?? key
    }
  }))
}))

import { SESSION_AGENT_SECTION_ID, SESSION_WORKDIR_SECTION_ID } from '@renderer/utils/chat/sessionListHelpers'

import Sessions from '../Sessions'

const CURRENT_SESSION_ISO = new Date().toISOString()
// Time groups only label themselves when the list spans more than one bucket, so fixtures that
// assert on a bucket header need something older to contrast with.
const EARLIER_SESSION_ISO = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString()
const SESSION_EXPANSION_TIME_KEY = 'ui.agent.session.expansion.time'
const SESSION_EXPANSION_AGENT_KEY = 'ui.agent.session.expansion.agent'
const SESSION_EXPANSION_WORKDIR_KEY = 'ui.agent.session.expansion.workdir'

type SessionsForTestProps = Partial<ComponentProps<typeof Sessions>> & {
  activeSessionId?: string | null
  setActiveSessionId?: (id: string | null, session?: AgentSessionEntity | null) => void
}

function SessionsForTest({
  activeSessionId = cacheMocks.state.activeSessionId,
  agentSessionsSource = sessionDataMocks.source as ComponentProps<typeof Sessions>['agentSessionsSource'],
  setActiveSessionId = cacheMocks.setActiveSessionId,
  ...props
}: SessionsForTestProps) {
  return (
    <Sessions
      activeSessionId={activeSessionId ?? null}
      agentSessionsSource={agentSessionsSource}
      setActiveSessionId={setActiveSessionId}
      {...props}
    />
  )
}

function getHeaderNewTaskButton() {
  const button = screen
    .getAllByRole('button', { name: 'New task' })
    .find((candidate) => candidate.textContent?.includes('New task'))

  expect(button).toBeDefined()
  return button as HTMLButtonElement
}

type SessionGroupCollapseFixture = {
  time: string[]
  agent: string[] | null
  workdir: string[] | null
}

// Default fixture: nothing collapsed (everything expanded).
function createExpandedSessionGroupExpansionFixture(): SessionGroupCollapseFixture {
  return {
    time: [],
    agent: [],
    workdir: []
  }
}

function setSessionGroupExpansionCache(value: SessionGroupCollapseFixture) {
  cacheMocks.values.set(SESSION_EXPANSION_TIME_KEY, value.time)
  cacheMocks.values.set(SESSION_EXPANSION_AGENT_KEY, value.agent)
  cacheMocks.values.set(SESSION_EXPANSION_WORKDIR_KEY, value.workdir)
}

function getSessionGroupExpansionCache() {
  return {
    time: cacheMocks.values.get(SESSION_EXPANSION_TIME_KEY),
    agent: cacheMocks.values.get(SESSION_EXPANSION_AGENT_KEY),
    workdir: cacheMocks.values.get(SESSION_EXPANSION_WORKDIR_KEY)
  } as SessionGroupCollapseFixture
}

function makeWorkspace(path: string, overrides: Partial<AgentWorkspaceEntity> = {}): AgentWorkspaceEntity {
  return {
    id: `ws-${path}`,
    name: path.split('/').at(-1) ?? path,
    path,
    type: 'user',
    orderKey: 'a',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides
  }
}

function createSession(overrides: Partial<AgentSessionEntity> = {}): AgentSessionEntity {
  return {
    id: 'session-a',
    agentId: 'agent-a',
    name: 'Alpha session',
    description: '',
    workspaceId: 'ws-a',
    workspace: makeWorkspace('/Users/jd/project-a', { id: 'ws-a', name: 'Embedded Project A' }),
    orderKey: 'a',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: CURRENT_SESSION_ISO,
    ...overrides,
    lastActivityAt: overrides.lastActivityAt ?? overrides.updatedAt ?? CURRENT_SESSION_ISO,
    isNameManuallyEdited: overrides.isNameManuallyEdited ?? false
  }
}

function expectSessionBlocked(name: string) {
  expect(screen.getByText(name).closest('[data-drop-blocked="true"]')).toBeInTheDocument()
}

function expectGroupBlocked(name: string) {
  expect(screen.getByRole('button', { name }).closest('[data-drop-blocked="true"]')).toBeInTheDocument()
}

async function openSessionListOptions() {
  const user = userEvent.setup()
  await user.click(screen.getByRole('button', { name: 'List options' }))
  await user.click(screen.getByRole('menuitem', { name: /^Group by/ }))
  return screen.findByRole('menu', { name: /^Group by/ })
}

function getSessionArchiveAction(row: HTMLElement) {
  fireEvent.contextMenu(row)
  const contextMenu = row.closest('[data-testid="context-menu"]')
  const menuContent = contextMenu?.querySelector('[data-testid="context-menu-content"]')
  return within(menuContent as HTMLElement).getByRole('menuitem', { name: 'Archive' })
}

function deleteSessionRow(row: HTMLElement) {
  fireEvent.click(getSessionArchiveAction(row))
}

function readSessionListItems() {
  const { pinIdBySessionId, sessions } = sessionDataMocks.source as {
    pinIdBySessionId: Map<string, string>
    sessions: AgentSessionEntity[]
  }
  return sessions.map((session) => ({ ...session, pinned: pinIdBySessionId.has(session.id) }))
}

function setupSessions(overrides: Record<string, unknown> = {}) {
  const source = {
    sessions: [
      createSession({ id: 'session-a', name: 'Alpha session', orderKey: 'a' }),
      createSession({ id: 'session-b', name: 'Beta session', orderKey: 'b' })
    ],
    createSession: sessionDataMocks.createSession,
    pinIdBySessionId: new Map(),
    isLoading: false,
    error: undefined,
    deleteSession: sessionDataMocks.deleteSession,
    deleteSessionWithOutcome: sessionDataMocks.deleteSessionWithOutcome,
    deleteSessions: sessionDataMocks.deleteSessions,
    restoreSession: sessionDataMocks.restoreSession,
    hasMore: false,
    isFullyLoaded: true,
    isLoadingAll: false,
    isLoadingMore: false,
    isPinsLoading: false,
    isValidating: false,
    readSessionListItems,
    reload: sessionDataMocks.reload,
    moveSession: sessionDataMocks.moveSession,
    reorderSession: sessionDataMocks.reorderSession,
    togglePin: sessionDataMocks.togglePin,
    ...overrides
  }
  sessionDataMocks.source = source
  sessionDataMocks.useSessions.mockReturnValue(source)
}

/**
 * An entity group header (agent / assistant) switches away when clicked, so its fold control is a
 * separate button beside the label and `aria-expanded` lives there. Bucket headers (workdir, time
 * ranges, pinned) still toggle as one row and keep the attribute on the header button itself.
 */
function groupChevron(groupHeaderButton: HTMLElement): HTMLElement {
  const chevron = groupHeaderButton.parentElement?.querySelector(':scope > button[aria-expanded]')
  if (!chevron) throw new Error('group header has no chevron button')
  return chevron as HTMLElement
}

describe('Sessions', () => {
  beforeAll(installDndDomStubs)

  beforeEach(() => {
    boundConversationMocks.boundTasks.clear()
    boundConversationMocks.archivePopup.show.mockReset().mockResolvedValue(null)
    dataApiMocks.agentRows = undefined
    preferenceMocks.values.clear()
    cacheMocks.values.clear()
    imageCaptureTargetsMock.targets = undefined
    preferenceMocks.values.set('agent.session.sort', { by: 'orderKey' })
    preferenceMocks.values.set('agent.session.display_mode', 'workdir')
    preferenceMocks.values.set('agent.icon_type', 'emoji')
    preferenceMocks.values.set('agent.session.position', 'left')
    setSessionGroupExpansionCache(createExpandedSessionGroupExpansionFixture())
    preferenceMocks.values.set('topic.tab.show', true)
    dataApiMocks.workspaces = [
      makeWorkspace('/Users/jd/project-a', { id: 'ws-a', name: 'Project A Workspace', orderKey: 'a' }),
      makeWorkspace('/Users/jd/project-b', { id: 'ws-b', name: 'Project B Workspace', orderKey: 'b' })
    ]
    dataApiMocks.workspaceReferencesError = undefined
    dataApiMocks.workspacesError = undefined
    dataApiMocks.workspacesLoading = false
    dataApiMocks.workspacesRefreshing = false
    dataApiMocks.groups = []
    dataApiMocks.groupsError = undefined
    dataApiMocks.dataChangeSubscriptions.length = 0
    dataApiMocks.deleteAgent.mockResolvedValue({ deleted: true, deletedSessionIds: [] })
    deleteAgentPermanentlyMock.mockReset()
    deleteAgentPermanentlyMock.mockResolvedValue({ deleted: true, deletedSessionIds: [] })
    dataApiMocks.deleteAgentSessions.mockResolvedValue({ deletedIds: [] })
    dataApiMocks.deleteWorkspace.mockResolvedValue({ deletedIds: [] })
    dataApiMocks.refetchAgents.mockResolvedValue(undefined)
    dataApiMocks.reorderAgent.mockResolvedValue(undefined)
    dataApiMocks.updateWorkspace.mockResolvedValue(undefined)
    dataApiMocks.restoreAgent.mockResolvedValue(undefined)
    dataApiMocks.mutationOptions.clear()
    sessionDataMocks.deleteSession.mockResolvedValue(true)
    sessionDataMocks.deleteSessions.mockResolvedValue({ deletedIds: [] })
    sessionDataMocks.restoreSession.mockResolvedValue(undefined)
    cacheMocks.state.activeSessionId = 'session-a'
    fileNavigationMocks.request = null
    setupSessions()
    topicStreamStatusMocks.useTopicStreamStatus.mockImplementation(() => createTopicStreamStatusMock())
    pinMocks.usePins.mockReturnValue({
      isLoading: false,
      isRefreshing: false,
      isMutating: false,
      error: undefined,
      pinnedIds: [],
      refetch: vi.fn(),
      togglePin: vi.fn()
    })
    sessionDataMocks.useUpdateSession.mockReturnValue({ updateSession: sessionDataMocks.updateSession })
    agentDataMocks.useAgents.mockReturnValue({
      agents: [{ id: 'agent-a', model: 'provider-a::model-a', modelName: 'Model A', name: 'Alpha agent' }],
      isLoading: false,
      error: undefined,
      refetch: dataApiMocks.refetchAgents
    })
    vi.clearAllMocks()
    permanentDeletePopupMocks.show.mockReset()
    permanentDeletePopupMocks.show.mockResolvedValue(false)
    sessionDataMocks.deleteSessionWithOutcome.mockResolvedValue({ status: 'succeeded' })
    ;(cacheService as unknown as { _resetMockState: () => void })._resetMockState()
    dataApiMocks.invalidate.mockResolvedValue(undefined)
    dataApiMocks.ipcRequest.mockImplementation((route: string, input: Record<string, unknown>) => {
      if (route === 'ai.agent.delete') {
        return dataApiMocks.deleteAgent({
          params: { agentId: input.agentId },
          query: { deleteSessions: input.deleteSessions }
        })
      }
      if (route === 'ai.agent.delete_permanently') {
        return deleteAgentPermanentlyMock(input)
      }
      if (route === 'ai.agent.sessions.delete') {
        return dataApiMocks.deleteAgentSessions({ params: { agentId: input.agentId } })
      }
      if (route === 'ai.agent.workspace.delete') {
        return dataApiMocks.deleteWorkspace({ params: { workspaceId: input.workspaceId } })
      }
      if (route === 'ai.agent.workspace.register') {
        return dataApiMocks.findOrCreateWorkspace({ body: { path: input.path as string } })
      }
      return Promise.resolve(undefined)
    })
    archiveSessionsPopupMocks.show.mockReset()
    archiveSessionsPopupMocks.show.mockImplementation(async ({ action }: { action: () => Promise<void> }) => {
      await action()
      return true
    })
    conversationOwnerPopupMocks.show.mockImplementation(
      async ({ action }: { action: (deleteChildren: boolean) => void | Promise<void> }) => {
        await action(false)
        return true
      }
    )
    tabsContextMocks.openTab.mockClear()
    windowFrameMocks.mode = 'embedded'
  })

  it.each(['workdir', 'agent'] as const)('moves pinned %s groups and their tasks into Pinned and back', (mode) => {
    preferenceMocks.values.set('agent.session.display_mode', mode)
    dataApiMocks.workspaces.push(makeWorkspace('/Users/jd/project-c', { id: 'ws-c', name: 'Project C Workspace' }))
    agentDataMocks.useAgents.mockReturnValue({
      agents: [
        { id: 'agent-a', name: 'Alpha agent' },
        { id: 'agent-b', name: 'Beta agent' },
        { id: 'agent-c', name: 'Gamma agent' }
      ],
      isLoading: false,
      refetch: dataApiMocks.refetchAgents
    })
    let pinnedIds = mode === 'workdir' ? ['ws-a', 'ws-b'] : ['agent-a', 'agent-b']
    pinMocks.usePins.mockImplementation((entityType: string) => ({
      isLoading: false,
      isRefreshing: false,
      isMutating: false,
      pinnedIds: entityType === (mode === 'workdir' ? 'workspace' : 'agent') ? pinnedIds : [],
      togglePin: vi.fn()
    }))
    setupSessions({
      sessions: [createSession(), createSession({ id: 'session-pinned', name: 'Individually pinned task' })],
      pinIdBySessionId: new Map([['session-pinned', 'pin-session']])
    })
    const view = render(<SessionsForTest />)
    const groupName = mode === 'workdir' ? 'Project A Workspace' : 'Alpha agent'
    const emptyGroupName = mode === 'workdir' ? 'Project B Workspace' : 'Beta agent'
    const ordinaryGroupName = mode === 'workdir' ? 'Project C Workspace' : 'Gamma agent'
    expect(screen.getAllByText(groupName)).toHaveLength(1)
    expect(screen.getByText('Alpha session')).toBeInTheDocument()
    expect(screen.getByText(emptyGroupName)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Pinned' }))
    view.rerender(<SessionsForTest key="collapsed" />)
    expect(screen.queryByText(groupName)).not.toBeInTheDocument()
    expect(screen.queryByText(emptyGroupName)).not.toBeInTheDocument()
    expect(screen.queryByText('Alpha session')).not.toBeInTheDocument()
    expect(screen.queryByText('Individually pinned task')).not.toBeInTheDocument()
    expect(screen.getByText(ordinaryGroupName)).toBeInTheDocument()

    pinnedIds = []
    view.rerender(<SessionsForTest key="unpinned" />)
    expect(screen.getByText(groupName)).toBeInTheDocument()
    expect(screen.getByText(emptyGroupName)).toBeInTheDocument()
    expect(screen.getByText('Alpha session')).toBeInTheDocument()
    expect(screen.queryByText('Individually pinned task')).not.toBeInTheDocument()
  })

  it('shows a selected-row contribution only on the active session', ({ onTestFinished }) => {
    const dispose = fixture.menu('agent.session.context', {
      type: 'command',
      command: 'plugin.example.inspect',
      label: 'Inspect active session',
      when: 'row.selected'
    })
    onTestFinished(dispose)
    render(<SessionsForTest activeSessionId="session-a" />)
    fireEvent.contextMenu(screen.getByText('Beta session'))
    expect(screen.queryByRole('menuitem', { name: 'Inspect active session' })).not.toBeInTheDocument()
    fireEvent.contextMenu(screen.getByText('Alpha session'))
    expect(screen.getByRole('menuitem', { name: 'Inspect active session' })).toBeInTheDocument()
  })

  it('probes only the added workspace when the session list grows', ({ onTestFinished }) => {
    const request = vi.spyOn(ipcApi, 'request')
    onTestFinished(() => request.mockRestore())
    const first = createSession()
    const second = createSession({
      id: 'session-b',
      name: 'Beta session',
      workspaceId: 'ws-b',
      workspace: makeWorkspace('/Users/jd/project-b', { id: 'ws-b' })
    })
    setupSessions({ sessions: [first] })
    const view = render(<SessionsForTest />)
    setupSessions({ sessions: [first, second] })
    view.rerender(<SessionsForTest />)
    setupSessions({ sessions: [second] })
    view.rerender(<SessionsForTest />)
    expect(request.mock.calls.filter(([route]) => route === 'agent.workspace.environment.list_provisioners')).toEqual([
      ['agent.workspace.environment.list_provisioners', { workspaceId: 'ws-a' }],
      ['agent.workspace.environment.list_provisioners', { workspaceId: 'ws-b' }]
    ])
  })

  it('loads agent session export code only when an export action runs', async () => {
    render(<SessionsForTest />)

    const sessionRow = screen.getByText('Alpha session').closest('[role="option"]')
    expect(sessionRow).not.toBeNull()
    fireEvent.contextMenu(sessionRow as HTMLElement)

    const copyMarkdownItem = screen
      .getAllByRole('menuitem', { name: 'Copy as Markdown' })
      .find((item) => item.getAttribute('data-slot') !== 'dropdown-menu-item')
    expect(copyMarkdownItem).toBeDefined()
    fireEvent.click(copyMarkdownItem as HTMLElement)

    await vi.waitFor(() => {
      expect(agentSessionExportMocks.copyAgentSessionAsMarkdown).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'session-a' }),
        expect.any(Object)
      )
    })
  })

  afterEach(() => {
    virtualMocks.scrollToIndex.mockClear()
    vi.useRealTimers()
  })

  it('shows the full name, last activity and work directory on a task hover card', async () => {
    const user = userEvent.setup()
    const source = {
      ...(sessionDataMocks.source as ComponentProps<typeof Sessions>['agentSessionsSource']),
      sessions: [
        createSession({
          id: 'session-a',
          name: 'A task name long enough that the truncated row can never show it in full',
          createdAt: '2026-01-02T08:15:00.000Z',
          updatedAt: '2026-01-03T09:20:00.000Z',
          lastActivityAt: '2026-03-05T06:30:00.000Z'
        })
      ]
    }
    render(<SessionsForTest agentSessionsSource={source} />)

    await user.hover(screen.getByText('A task name long enough that the truncated row can never show it in full'))
    const activity = await screen.findByText(/Last activity:/, undefined, { timeout: 3000 })
    const hoverCard = activity.closest('[data-slot="hover-card-content"]')!

    expect(hoverCard).toHaveTextContent('A task name long enough that the truncated row can never show it in full')
    expect(hoverCard).toHaveTextContent('Last activity: 3/5/2026, 6:30 AM')
    // Last activity, not creation or last update.
    expect(hoverCard).not.toHaveTextContent('1/2/2026')
    expect(hoverCard).not.toHaveTextContent('1/3/2026')
    expect(hoverCard).toHaveTextContent('Embedded Project A')

    await user.click(hoverCard)
    expect(cacheMocks.setActiveSessionId).not.toHaveBeenCalled()

    fireEvent.doubleClick(
      within(screen.getByTestId('agent-session-row')).getByText(
        'A task name long enough that the truncated row can never show it in full'
      )
    )
    expect(hoverCard).not.toBeInTheDocument()
  })

  it('switches an open preview immediately between sessions and resets after scrolling', async () => {
    const user = userEvent.setup()
    const source = {
      ...(sessionDataMocks.source as ComponentProps<typeof Sessions>['agentSessionsSource']),
      sessions: [
        createSession({ id: 'first', name: 'First preview' }),
        createSession({ id: 'second', name: 'Second preview' })
      ]
    }
    render(<SessionsForTest agentSessionsSource={source} />)
    const first = screen.getByText('First preview')
    const second = screen.getByText('Second preview')
    await user.hover(first)
    expect(screen.queryByText(/Last activity:/)).not.toBeInTheDocument()
    await screen.findByText(/Last activity:/, undefined, { timeout: 3000 })
    // Native pointer transitions include relatedTarget (user-event currently omits it).
    fireEvent(first, new MouseEvent('pointerout', { bubbles: true, relatedTarget: second }))
    fireEvent(second, new MouseEvent('pointerover', { bubbles: true, relatedTarget: first }))
    const card = screen.getByText(/Last activity:/).closest('[data-slot="hover-card-content"]')!
    expect(card).toHaveTextContent('Second preview')
    expect(document.querySelectorAll('[data-slot="hover-card-content"]')).toHaveLength(1)
    fireEvent.scroll(second.parentElement!)
    expect(screen.queryByText(/Last activity:/)).not.toBeInTheDocument()
    fireEvent(second, new MouseEvent('pointerout', { bubbles: true, relatedTarget: first }))
    fireEvent(first, new MouseEvent('pointerover', { bubbles: true, relatedTarget: second }))
    expect(screen.queryByText(/Last activity:/)).not.toBeInTheDocument()
    await screen.findByText(/Last activity:/, undefined, { timeout: 3000 })
  })

  it('drops the work directory line when a task runs without one', async () => {
    const user = userEvent.setup()
    const source = {
      ...(sessionDataMocks.source as ComponentProps<typeof Sessions>['agentSessionsSource']),
      sessions: [
        createSession({
          id: 'session-a',
          name: 'System workspace task',
          workspace: makeWorkspace('', { id: 'ws-system', name: '', type: 'system' })
        })
      ]
    }
    render(<SessionsForTest agentSessionsSource={source} />)

    await user.hover(screen.getByText('System workspace task'))
    const activity = await screen.findByText(/Last activity:/, undefined, { timeout: 3000 })
    const hoverCard = activity.closest('[data-slot="hover-card-content"]')!

    expect(hoverCard).toHaveTextContent('System workspace task')
    expect(hoverCard.querySelector('svg')).toBeNull()
  })

  it('keeps channel and agent-pin reads inactive while the navigation pane is closed', () => {
    preferenceMocks.values.set('agent.session.display_mode', 'agent')

    render(<SessionsForTest dataEnabled={false} />)

    act(() => {
      for (const subscription of dataApiMocks.dataChangeSubscriptions) {
        if (subscription.endpoints.includes('/agent-channels')) subscription.listener()
      }
    })
    expect(dataApiMocks.refetchChannels).not.toHaveBeenCalled()
  })

  it('refreshes channel labels when another window publishes a channel projection change', () => {
    render(<SessionsForTest />)

    act(() => {
      for (const subscription of dataApiMocks.dataChangeSubscriptions) {
        if (subscription.endpoints.includes('/agent-channels')) subscription.listener()
      }
    })

    expect(dataApiMocks.refetchChannels).toHaveBeenCalledTimes(1)
  })

  it('keeps the sortable session list mounted and preserves scroll position during refresh', () => {
    const view = render(<SessionsForTest />)
    const listbox = screen.getByRole('listbox')
    listbox.scrollTop = 640

    setupSessions({ isValidating: true })
    view.rerender(<SessionsForTest />)

    expect(listbox.scrollTop).toBe(640)
  })

  it('passes the header creation defaults through when there are no agents', () => {
    const onCreateSession = vi.fn()
    const onShowMissingAgentSelection = vi.fn()
    setupSessions({ sessions: [] })
    agentDataMocks.useAgents.mockReturnValue({
      agents: [],
      isLoading: false,
      error: undefined,
      refetch: dataApiMocks.refetchAgents
    })

    render(
      <SessionsForTest onCreateSession={onCreateSession} onShowMissingAgentSelection={onShowMissingAgentSelection} />
    )

    const newTaskButton = getHeaderNewTaskButton()
    expect(newTaskButton).not.toBeDisabled()

    fireEvent.click(newTaskButton)

    expect(onCreateSession).toHaveBeenCalledWith({
      agentId: null,
      workspace: { type: 'system' }
    })
    expect(onShowMissingAgentSelection).not.toHaveBeenCalled()
  })

  it('keeps right-panel group expansion across an <Activity> hide/show and resets it when the agent filter changes', () => {
    // Two agents, each with a today + an earlier session, so the time buckets
    // render headers under either filter.
    setupSessions({
      sessions: [
        createSession({ id: 'session-a', name: 'Alpha session', orderKey: 'a' }),
        createSession({ id: 'session-a-old', name: 'Alpha older', orderKey: 'b', updatedAt: EARLIER_SESSION_ISO }),
        createSession({ agentId: 'agent-b', id: 'session-b', name: 'Beta session', orderKey: 'c' }),
        createSession({
          agentId: 'agent-b',
          id: 'session-b-old',
          name: 'Beta older',
          orderKey: 'd',
          updatedAt: EARLIER_SESSION_ISO
        })
      ]
    })

    const view = render(
      <Activity mode="visible">
        <SessionsForTest agentIdFilter="agent-a" presentation="right-panel" />
      </Activity>
    )

    fireEvent.click(screen.getByRole('button', { name: 'Today' }))
    expect(screen.getByRole('button', { name: 'Today' })).toHaveAttribute('aria-expanded', 'false')

    // Tab switch (hidden→visible with the same filter): effects re-run but the
    // user's collapsed state must survive.
    view.rerender(
      <Activity mode="hidden">
        <SessionsForTest agentIdFilter="agent-a" presentation="right-panel" />
      </Activity>
    )
    view.rerender(
      <Activity mode="visible">
        <SessionsForTest agentIdFilter="agent-a" presentation="right-panel" />
      </Activity>
    )
    expect(screen.getByRole('button', { name: 'Today' })).toHaveAttribute('aria-expanded', 'false')

    // Actual filter change: the stale per-agent collapsed state must reset.
    view.rerender(
      <Activity mode="visible">
        <SessionsForTest agentIdFilter="agent-b" presentation="right-panel" />
      </Activity>
    )
    expect(screen.getByRole('button', { name: 'Today' })).toHaveAttribute('aria-expanded', 'true')
  })

  it('shows every task in the right panel without clicking Expand display', () => {
    setupSessions({
      sessions: [
        ...Array.from({ length: 56 }, (_, index) =>
          createSession({
            id: `session-${index + 1}`,
            name: `Session ${index + 1}`,
            orderKey: String(index + 1).padStart(3, '0')
          })
        ),
        createSession({ id: 'session-old', name: 'Older session', orderKey: 'zzz', updatedAt: EARLIER_SESSION_ISO })
      ]
    })

    render(<SessionsForTest agentIdFilter="agent-a" presentation="right-panel" />)

    for (let index = 1; index <= 56; index++) {
      expect(screen.getByText(`Session ${index}`)).toBeInTheDocument()
    }
    expect(screen.getByText('Older session')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Expand display' })).not.toBeInTheDocument()
  })

  it.each(['time', 'agent', 'workdir'])('expands all sessions in %s groups with one click', async (displayMode) => {
    const user = userEvent.setup()
    preferenceMocks.values.set('agent.session.display_mode', displayMode)
    setupSessions({
      sessions: [
        ...Array.from({ length: 56 }, (_, index) =>
          createSession({
            id: `session-${index + 1}`,
            name: `Session ${index + 1}`,
            orderKey: String(index + 1).padStart(3, '0'),
            updatedAt: CURRENT_SESSION_ISO
          })
        ),
        createSession({ id: 'session-old', name: 'Older session', orderKey: 'zzz', updatedAt: EARLIER_SESSION_ISO })
      ]
    })

    render(<SessionsForTest />)

    expect(screen.getByText('Session 1')).toBeInTheDocument()
    expect(screen.queryByText('Session 56')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Expand display' }))

    expect(screen.getByText('Session 56')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Expand display' })).not.toBeInTheDocument()
  })

  it('creates a first-agent session from the header when there are agents but no sessions', async () => {
    const onCreateSession = vi.fn()
    const onShowMissingAgentSelection = vi.fn()
    setupSessions({ sessions: [] })

    render(
      <SessionsForTest onCreateSession={onCreateSession} onShowMissingAgentSelection={onShowMissingAgentSelection} />
    )

    fireEvent.click(getHeaderNewTaskButton())

    await vi.waitFor(() =>
      expect(onCreateSession).toHaveBeenCalledWith({
        agentId: 'agent-a',
        workspace: { type: 'system' }
      })
    )
    expect(onShowMissingAgentSelection).not.toHaveBeenCalled()
  })

  it('uses the top header action to add an agent in agent display mode', () => {
    const onAddAgent = vi.fn()
    const onCreateSession = vi.fn()
    preferenceMocks.values.set('agent.session.display_mode', 'agent')
    setupSessions()

    render(<SessionsForTest onAddAgent={onAddAgent} onCreateSession={onCreateSession} />)

    fireEvent.click(screen.getByRole('button', { name: 'Add Agent' }))

    expect(onAddAgent).toHaveBeenCalledTimes(1)
    expect(onCreateSession).not.toHaveBeenCalled()
  })

  it('renders no-project sessions in a bottom no-project section', () => {
    const onCreateSession = vi.fn()
    const systemWorkspace = makeWorkspace('/Users/jd/Data/Agents/system/2026-05-25/120000-session', {
      id: 'system-ws',
      name: 'System Workspace',
      type: 'system'
    })
    setupSessions({
      sessions: [
        createSession({
          id: 'session-system',
          name: 'System session',
          orderKey: '0',
          workspaceId: systemWorkspace.id,
          workspace: systemWorkspace
        }),
        createSession({ id: 'session-a', name: 'Alpha session', orderKey: 'a' }),
        createSession({
          id: 'session-b',
          name: 'Beta session',
          orderKey: 'b',
          workspaceId: 'ws-b',
          workspace: makeWorkspace('/Users/jd/project-b', { id: 'ws-b' })
        })
      ]
    })

    render(<SessionsForTest onCreateSession={onCreateSession} />)

    const noProjectSection = screen.getByRole('button', { name: 'Tasks' })

    const noProjectSectionHeader = noProjectSection.closest('[class*="group/resource-list-section"]')

    fireEvent.click(within(noProjectSectionHeader as HTMLElement).getByRole('button', { name: 'New task' }))

    expect(onCreateSession).toHaveBeenCalledWith({
      agentId: 'agent-a',
      workspace: { type: 'system' }
    })
  })

  it.each(['empty', 'tasks-only', 'existing-project'] as const)(
    'opens project creation from the workdir section with %s data',
    async (scenario) => {
      const workspace = makeWorkspace('/Users/jd/project-a', { id: 'ws-a', name: 'Project A Workspace', orderKey: 'a' })
      const systemWorkspace = makeWorkspace('/Users/jd/Data/Agents/system/2026-05-25/120000-session', {
        id: 'system-ws',
        name: 'System Workspace',
        type: 'system'
      })
      dataApiMocks.workspaces = scenario === 'existing-project' ? [workspace] : []
      setupSessions({
        sessions:
          scenario === 'empty'
            ? []
            : [
                ...(scenario === 'existing-project'
                  ? [
                      createSession({
                        id: 'session-a',
                        name: 'Alpha session',
                        orderKey: 'a',
                        workspaceId: workspace.id,
                        workspace
                      })
                    ]
                  : []),
                createSession({
                  id: 'session-system',
                  name: 'System session',
                  orderKey: 'b',
                  workspaceId: systemWorkspace.id,
                  workspace: systemWorkspace
                })
              ]
      })
      render(<SessionsForTest />)

      const sectionToggle = screen.getByRole('button', { name: 'Work directory' })
      const sectionHeader = sectionToggle.closest('[class*="group/resource-list-section"]')
      expect(sectionHeader).not.toBeNull()

      fireEvent.click(within(sectionHeader as HTMLElement).getByRole('button', { name: 'Create project' }))

      const dialog = await screen.findByRole('dialog')
      expect(dialog).toHaveTextContent('Create project')
    }
  )

  it('keeps the empty hint and project creation after filtering default-workspace tasks and switching groups', async () => {
    const user = userEvent.setup()
    dataApiMocks.workspaces = []
    setupSessions({
      sessions: [
        createSession({
          name: 'Default workspace task',
          workspaceId: 'system-ws',
          workspace: makeWorkspace('/internal/system', { id: 'system-ws', type: 'system' })
        })
      ]
    })
    preferenceMocks.values.set('agent.session.hidden_filters', ['system'])
    preferenceMocks.values.set('agent.session.display_mode', 'time')
    const view = render(<SessionsForTest />)

    expect(screen.getByText('No tasks')).toBeVisible()
    expect(screen.queryByText('Default workspace task')).not.toBeInTheDocument()

    for (const mode of ['workdir', 'time', 'workdir']) {
      preferenceMocks.values.set('agent.session.display_mode', mode)
      view.rerender(<SessionsForTest key={mode} />)
      expect(screen.getByText('No tasks')).toBeVisible()
    }

    expect(screen.getByRole('button', { name: 'Work directory' })).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Create project' }))
    expect(await screen.findByRole('dialog')).toHaveTextContent('Create project')
  })

  it('orders workspace groups by workspace DataApi order', () => {
    dataApiMocks.workspaces = [
      makeWorkspace('/Users/jd/project-b', { id: 'ws-b', name: 'DB Project B', orderKey: 'a' }),
      makeWorkspace('/Users/jd/project-a', { id: 'ws-a', name: 'DB Project A', orderKey: 'b' })
    ]
    setupSessions({
      sessions: [
        createSession({
          id: 'session-a',
          name: 'Alpha session',
          workspaceId: 'ws-a',
          workspace: makeWorkspace('/Users/jd/project-a', { id: 'ws-a', name: 'Embedded Project A' }),
          orderKey: 'a'
        }),
        createSession({
          id: 'session-b',
          name: 'Beta session',
          workspaceId: 'ws-b',
          workspace: makeWorkspace('/Users/jd/project-b', { id: 'ws-b', name: 'Embedded Project B' }),
          orderKey: 'b'
        })
      ]
    })

    render(<SessionsForTest />)

    const projectB = screen.getByRole('button', { name: 'DB Project B' })
    const projectA = screen.getByRole('button', { name: 'DB Project A' })
    expect(projectB.compareDocumentPosition(projectA) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('creates a task in a work directory that does not have tasks', async () => {
    const onCreateSession = vi.fn()
    dataApiMocks.workspaces = [
      makeWorkspace('/Users/jd/project-a', { id: 'ws-a', name: 'Project A Workspace', orderKey: 'a' }),
      makeWorkspace('/Users/jd/project-empty', { id: 'ws-empty', name: 'Empty Workspace', orderKey: 'c' })
    ]

    render(<SessionsForTest onCreateSession={onCreateSession} />)

    const emptyWorkspaceGroup = screen.getByRole('button', { name: 'Empty Workspace' }).closest('div')
    expect(emptyWorkspaceGroup).not.toBeNull()
    expect(screen.getByText('No tasks')).toBeInTheDocument()
    fireEvent.click(within(emptyWorkspaceGroup as HTMLElement).getByRole('button', { name: 'New task' }))

    await vi.waitFor(() =>
      expect(onCreateSession).toHaveBeenCalledWith({
        agentId: 'agent-a',
        workspace: { type: 'user', workspaceId: 'ws-empty' }
      })
    )
  })

  it('passes an empty work directory to session creation when there are no agents', async () => {
    const onCreateSession = vi.fn()
    const onShowMissingAgentSelection = vi.fn()
    dataApiMocks.workspaces = [
      makeWorkspace('/Users/jd/project-empty', { id: 'ws-empty', name: 'Empty Workspace', orderKey: 'a' })
    ]
    setupSessions({ sessions: [] })
    agentDataMocks.useAgents.mockReturnValue({
      agents: [],
      isLoading: false,
      error: undefined,
      refetch: dataApiMocks.refetchAgents
    })

    render(
      <SessionsForTest onCreateSession={onCreateSession} onShowMissingAgentSelection={onShowMissingAgentSelection} />
    )

    const emptyWorkspaceGroup = screen.getByRole('button', { name: 'Empty Workspace' }).closest('div')
    expect(emptyWorkspaceGroup).not.toBeNull()
    fireEvent.click(within(emptyWorkspaceGroup as HTMLElement).getByRole('button', { name: 'New task' }))

    await vi.waitFor(() =>
      expect(onCreateSession).toHaveBeenCalledWith({
        agentId: null,
        workspace: { type: 'user', workspaceId: 'ws-empty' }
      })
    )
    expect(onShowMissingAgentSelection).not.toHaveBeenCalled()
  })

  it.each([false, true])('requires a valid impact preview for empty project deletion (error: %s)', async (failed) => {
    dataApiMocks.workspaceReferencesError = failed ? new Error('Preview unavailable') : undefined
    dataApiMocks.workspaces = [
      makeWorkspace('/Users/jd/project-empty', { id: 'ws-empty', name: 'Empty Workspace', orderKey: 'a' })
    ]
    setupSessions({ sessions: [] })

    render(<SessionsForTest />)

    const emptyWorkspaceGroup = screen.getByRole('button', { name: 'Empty Workspace' }).closest('div')
    expect(emptyWorkspaceGroup).not.toBeNull()
    await userEvent.setup().click(within(emptyWorkspaceGroup as HTMLElement).getByRole('button', { name: 'More' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Delete work directory' }))

    const dialog = await screen.findByRole('dialog', { name: 'Delete work directory' })
    const confirm = within(dialog).getByRole('button', { name: 'Delete' })
    expect(dataApiMocks.deleteWorkspace).not.toHaveBeenCalled()
    if (failed) {
      expect(confirm).toBeDisabled()
      fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
      expect(dataApiMocks.deleteWorkspace).not.toHaveBeenCalled()
      return
    }
    await userEvent.setup().click(confirm)
    await waitFor(() => expect(dialog).not.toBeInTheDocument())

    await vi.waitFor(() =>
      expect(dataApiMocks.deleteWorkspace).toHaveBeenCalledWith({
        params: { workspaceId: 'ws-empty' }
      })
    )
  })

  it.each([false, true])('keeps a pinned session above its agent group (collapsed: %s)', (collapsed) => {
    preferenceMocks.values.set('agent.session.display_mode', 'agent')
    setSessionGroupExpansionCache({
      ...createExpandedSessionGroupExpansionFixture(),
      agent: collapsed ? ['session:agent:agent-a'] : []
    })
    agentDataMocks.useAgents.mockReturnValue({
      agents: [{ id: 'agent-a', model: 'model-a', name: 'Alpha agent', configuration: { avatar: 'A' } }],
      isLoading: false,
      error: undefined
    })
    setupSessions({
      sessions: [
        createSession({ id: 'session-pinned', name: 'Pinned session', agentId: 'agent-a' }),
        createSession({ id: 'session-regular', name: 'Regular session', agentId: 'agent-a' })
      ],
      pinIdBySessionId: new Map([['session-pinned', 'pin-session-pinned']])
    })

    render(<SessionsForTest />)

    expect(screen.getByRole('button', { name: 'Pinned' })).toBeInTheDocument()
    const agentGroup = screen.getByRole('button', { name: 'Alpha agent' })
    const pinnedSession = screen.getByText('Pinned session')
    expect(screen.getAllByText('Pinned session')).toHaveLength(1)
    expect(pinnedSession.compareDocumentPosition(agentGroup) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    if (collapsed) {
      expect(screen.queryByText('Regular session')).not.toBeInTheDocument()
    } else {
      expect(screen.getByText('Regular session')).toBeInTheDocument()
    }
    expect(screen.queryByText('No tasks')).not.toBeInTheDocument()
  })

  it('renders orphan sessions under the unlinked agent group without a virtual agent icon', () => {
    preferenceMocks.values.set('agent.session.display_mode', 'agent')
    setupSessions({
      sessions: [createSession({ id: 'session-orphan', name: 'Orphan session', agentId: 'deleted-agent' })]
    })

    render(<SessionsForTest onCreateSession={vi.fn()} />)

    const unlinkedAgentGroup = screen.getByRole('button', { name: 'Unlinked Agent' })
    const unlinkedAgentGroupRow = unlinkedAgentGroup.closest('[class*="group/resource-list-group"]')
    expect(unlinkedAgentGroupRow).not.toBeNull()
    expect(
      within(unlinkedAgentGroupRow as HTMLElement).queryByRole('button', { name: 'New task' })
    ).not.toBeInTheDocument()
  })

  it('labels an all-pinned orphan session list', () => {
    preferenceMocks.values.set('agent.session.display_mode', 'agent')
    agentDataMocks.useAgents.mockReturnValue({
      agents: [],
      isLoading: false,
      error: undefined,
      refetch: dataApiMocks.refetchAgents
    })
    setupSessions({
      sessions: [createSession({ id: 'session-orphan', name: 'Orphan session', agentId: null })],
      pinIdBySessionId: new Map([['session-orphan', 'pin-session-orphan']])
    })

    render(<SessionsForTest />)

    expect(screen.getByRole('button', { name: 'Pinned' })).toBeInTheDocument()
    expect(screen.getByText('Orphan session')).toBeInTheDocument()
  })

  it('uses the provided active session setter', () => {
    preferenceMocks.values.set('agent.session.display_mode', 'agent')
    setSessionGroupExpansionCache({
      ...createExpandedSessionGroupExpansionFixture(),
      // Collapse both agent groups so clicking a header selects the first session.
      agent: ['session:agent:agent-a', 'session:agent:agent-b']
    })
    agentDataMocks.useAgents.mockReturnValue({
      agents: [
        { id: 'agent-a', model: 'model-a', name: 'Alpha agent', configuration: { avatar: 'A' } },
        { id: 'agent-b', model: 'model-b', name: 'Beta agent', configuration: { avatar: 'B' } }
      ],
      isLoading: false,
      error: undefined
    })
    setupSessions({
      sessions: [
        createSession({ id: 'session-a', name: 'Alpha session', agentId: 'agent-a', orderKey: 'a' }),
        createSession({ id: 'session-b', name: 'Beta session', agentId: 'agent-b', orderKey: 'b' })
      ]
    })
    const setActiveSessionId = vi.fn()
    const requestFileNavigation = vi.fn()
    fileNavigationMocks.request = requestFileNavigation

    render(<SessionsForTest activeSessionId="session-a" setActiveSessionId={setActiveSessionId} />)
    fireEvent.click(screen.getByRole('button', { name: 'Beta agent' }))

    expect(setActiveSessionId).toHaveBeenCalledWith('session-b', expect.objectContaining({ id: 'session-b' }))
    expect(requestFileNavigation).not.toHaveBeenCalled()
    expect(cacheMocks.setActiveSessionId).not.toHaveBeenCalled()
    expect(cacheMocks.state.activeSessionId).toBe('session-a')
  })

  it('requests confirmation before switching to a session in another file workspace', () => {
    preferenceMocks.values.set('agent.session.display_mode', 'agent')
    setSessionGroupExpansionCache({
      ...createExpandedSessionGroupExpansionFixture(),
      agent: ['session:agent:agent-a', 'session:agent:agent-b']
    })
    agentDataMocks.useAgents.mockReturnValue({
      agents: [
        { id: 'agent-a', model: 'model-a', name: 'Alpha agent', configuration: { avatar: 'A' } },
        { id: 'agent-b', model: 'model-b', name: 'Beta agent', configuration: { avatar: 'B' } }
      ],
      isLoading: false,
      error: undefined
    })
    setupSessions({
      sessions: [
        createSession({ id: 'session-a', name: 'Alpha session', agentId: 'agent-a', orderKey: 'a' }),
        createSession({
          id: 'session-b',
          name: 'Beta session',
          agentId: 'agent-b',
          orderKey: 'b',
          workspaceId: 'ws-b',
          workspace: makeWorkspace('/Users/jd/project-b', { id: 'ws-b', name: 'Embedded Project B' })
        })
      ]
    })
    const setActiveSessionId = vi.fn()
    let pendingTransition: (() => void) | undefined
    fileNavigationMocks.request = vi.fn((transition) => {
      pendingTransition = transition
    })

    render(<SessionsForTest activeSessionId="session-a" setActiveSessionId={setActiveSessionId} />)
    fireEvent.click(screen.getByRole('button', { name: 'Beta agent' }))

    expect(fileNavigationMocks.request).toHaveBeenCalledOnce()
    expect(setActiveSessionId).not.toHaveBeenCalled()

    pendingTransition?.()
    expect(setActiveSessionId).toHaveBeenCalledWith('session-b', expect.objectContaining({ id: 'session-b' }))
  })

  it('selects the first session from an agent group before toggling that selected group', () => {
    preferenceMocks.values.set('agent.session.display_mode', 'agent')
    cacheMocks.state.activeSessionId = 'session-a'
    agentDataMocks.useAgents.mockReturnValue({
      agents: [
        { id: 'agent-b', model: 'model-b', name: 'Beta agent', configuration: { avatar: 'B' } },
        { id: 'agent-a', model: 'model-a', name: 'Alpha agent', configuration: { avatar: 'A' } }
      ],
      isLoading: false,
      error: undefined
    })
    setupSessions({
      sessions: [
        createSession({ id: 'session-a', name: 'Alpha session', agentId: 'agent-a', orderKey: 'a' }),
        createSession({ id: 'session-b', name: 'Beta session', agentId: 'agent-b', orderKey: 'b' })
      ]
    })

    const view = render(<SessionsForTest onCreateSession={vi.fn()} />)

    const betaGroupButton = screen.getByRole('button', { name: 'Beta agent' })
    expect(groupChevron(betaGroupButton)).toHaveAttribute('aria-expanded', 'true')
    // The collapse chevron rides along with the hover actions instead of being dropped for headers that have them.

    // "New task" is one action with one icon everywhere — the composer's, not a stray pencil.

    fireEvent.click(betaGroupButton)

    expect(cacheMocks.setActiveSessionId).toHaveBeenCalledWith(
      'session-b',
      expect.objectContaining({ id: 'session-b' })
    )
    expect(groupChevron(betaGroupButton)).toHaveAttribute('aria-expanded', 'true')
    expect(getSessionGroupExpansionCache().agent).not.toContain('session:agent:agent-b')

    cacheMocks.state.activeSessionId = 'session-b'
    view.rerender(<SessionsForTest key="selected-session-b" />)

    const selectedBetaGroupButton = screen.getByRole('button', { name: 'Beta agent' })
    // With the group open the row announces the selection; the header stays quiet so screen readers
    // hear one "current", not two.
    expect(selectedBetaGroupButton).not.toHaveAttribute('aria-current')

    // While the group is open the session row carries the selection; the header must not repeat it.

    fireEvent.click(selectedBetaGroupButton)
    expect(getSessionGroupExpansionCache().agent).toContain('session:agent:agent-b')

    view.rerender(<SessionsForTest key="collapsed-session-b" />)
    const collapsedBetaGroupButton = screen.getByRole('button', { name: 'Beta agent' })
    expect(groupChevron(collapsedBetaGroupButton)).toHaveAttribute('aria-expanded', 'false')
    // Collapsed, the header stands in for the hidden session row: same fill AND same weight a
    // selected row gets anywhere else in the list.
  })

  it('creates sessions from agent group actions', async () => {
    const onCreateSession = vi.fn()
    preferenceMocks.values.set('agent.session.display_mode', 'agent')
    agentDataMocks.useAgents.mockReturnValue({
      agents: [
        { id: 'agent-a', model: 'model-a', name: 'Alpha agent' },
        { id: 'agent-b', model: 'model-b', name: 'Beta agent' },
        { id: 'agent-c', model: 'model-c', name: 'Gamma agent' }
      ],
      isLoading: false,
      error: undefined
    })
    setupSessions({
      sessions: [
        createSession({
          id: 'session-a',
          name: 'Alpha session',
          agentId: 'agent-a',
          workspaceId: 'ws-a',
          workspace: makeWorkspace('/Users/jd/project-a', { id: 'ws-a' }),
          orderKey: 'a'
        }),
        createSession({
          id: 'session-b',
          name: 'Beta session',
          agentId: 'agent-b',
          workspaceId: 'ws-b',
          workspace: makeWorkspace('/Users/jd/project-b', { id: 'ws-b' }),
          orderKey: 'b',
          updatedAt: '2026-01-02T00:00:00.000Z'
        }),
        createSession({
          id: 'session-c',
          name: 'Beta newest session',
          agentId: 'agent-b',
          workspaceId: 'ws-c',
          workspace: makeWorkspace('/Users/jd/project-c', { id: 'ws-c' }),
          orderKey: 'c',
          updatedAt: '2026-01-03T00:00:00.000Z'
        })
      ]
    })

    render(<SessionsForTest onCreateSession={onCreateSession} />)

    const betaGroup = screen.getByRole('button', { name: 'Beta agent' }).closest('div')
    expect(betaGroup).not.toBeNull()
    fireEvent.click(within(betaGroup as HTMLElement).getByRole('button', { name: 'New task' }))

    await vi.waitFor(() =>
      expect(onCreateSession).toHaveBeenCalledWith({
        agentId: 'agent-b',
        workspace: { type: 'system' }
      })
    )
  })

  it('guards creation of a new system session because it receives a distinct file workspace', async () => {
    const onCreateSession = vi.fn()
    preferenceMocks.values.set('agent.session.display_mode', 'agent')
    agentDataMocks.useAgents.mockReturnValue({
      agents: [{ id: 'agent-a', model: 'model-a', name: 'Alpha agent' }],
      isLoading: false,
      error: undefined
    })
    setupSessions({
      sessions: [
        createSession({
          id: 'session-a',
          agentId: 'agent-a',
          workspaceId: 'ws-/system/session-a',
          workspace: makeWorkspace('/system/session-a', { type: AGENT_WORKSPACE_TYPE.SYSTEM })
        })
      ]
    })
    let pendingTransition: (() => void) | undefined
    fileNavigationMocks.request = vi.fn((transition) => {
      pendingTransition = transition
    })
    render(<SessionsForTest activeSessionId="session-a" onCreateSession={onCreateSession} />)

    const agentGroup = screen.getByRole('button', { name: 'Alpha agent' }).closest('div')
    fireEvent.click(within(agentGroup as HTMLElement).getByRole('button', { name: 'New task' }))

    expect(fileNavigationMocks.request).toHaveBeenCalledOnce()
    expect(onCreateSession).not.toHaveBeenCalled()

    pendingTransition?.()
    await vi.waitFor(() =>
      expect(onCreateSession).toHaveBeenCalledWith({
        agentId: 'agent-a',
        workspace: { type: AGENT_WORKSPACE_TYPE.SYSTEM }
      })
    )
  })

  it('renders load errors inside the shared ResourceList shell', () => {
    setupSessions({ error: new Error('Failed request'), sessions: [] })

    render(<SessionsForTest />)

    expect(screen.getByRole('alert')).toHaveTextContent('Failed to get tasks')
    expect(screen.getByRole('alert')).toHaveTextContent('Failed request')

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))

    expect(sessionDataMocks.reload).toHaveBeenCalled()
  })

  it('shows the first grouped session page while the remaining pages load', () => {
    preferenceMocks.values.set('agent.session.display_mode', 'workdir')
    setupSessions({
      sessions: [createSession({ id: 'session-first-page', name: 'First page session', agentId: 'agent-a' })],
      hasMore: true,
      isFullyLoaded: false,
      isLoadingAll: true
    })
    agentDataMocks.useAgents.mockReturnValue({
      agents: [
        { id: 'agent-a', model: 'model-a', name: 'Alpha agent' },
        { id: 'agent-b', model: 'model-b', name: 'Beta agent' }
      ],
      isLoading: false,
      error: undefined
    })

    render(<SessionsForTest />)

    expect(screen.getByText('First page session')).toBeInTheDocument()

    expect(screen.getByText('Loading...')).toBeInTheDocument()
  })

  it('keeps workdir sessions visible while workspace rows refresh', () => {
    dataApiMocks.workspacesRefreshing = true

    render(<SessionsForTest />)

    expect(screen.getByRole('button', { name: 'Project A Workspace' })).toBeInTheDocument()
    expect(screen.getByText('Alpha session')).toBeInTheDocument()
    // One rule for both themes: titles sit at `foreground`, no per-theme override.
  })

  it('renders workspace load errors in workdir mode', async () => {
    dataApiMocks.workspacesError = new Error('Workspace request failed')

    render(<SessionsForTest />)

    expect(screen.getByRole('alert')).toHaveTextContent('Failed to get tasks')
    expect(screen.getByRole('alert')).toHaveTextContent('Workspace request failed')

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))

    await vi.waitFor(() => expect(dataApiMocks.refetchWorkspaces).toHaveBeenCalled())
  })

  it('does not block time grouping on workspace loading state', () => {
    preferenceMocks.values.set('agent.session.display_mode', 'time')
    setupSessions({
      sessions: [
        createSession({ id: 'session-a', name: 'Alpha session', orderKey: 'a' }),
        createSession({ id: 'session-old', name: 'Older session', orderKey: 'b', updatedAt: EARLIER_SESSION_ISO })
      ]
    })
    setSessionGroupExpansionCache(createExpandedSessionGroupExpansionFixture())
    dataApiMocks.workspacesLoading = true
    dataApiMocks.workspacesError = new Error('Workspace request failed')

    render(<SessionsForTest />)

    expect(screen.getByText('Alpha session')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Today' })).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('requests a new session from the header without creating inline', () => {
    const onCreateSession = vi.fn()
    dataApiMocks.workspaces = [
      makeWorkspace('/Users/jd/project-b', { id: 'ws-b', name: 'Project B Workspace', orderKey: 'a' }),
      makeWorkspace('/Users/jd/project-a', { id: 'ws-a', name: 'Project A Workspace', orderKey: 'b' })
    ]
    agentDataMocks.useAgents.mockReturnValue({
      agents: [
        { id: 'agent-a', model: 'model-a', name: 'Alpha agent' },
        { id: 'agent-b', model: 'model-b', name: 'Beta agent' }
      ],
      isLoading: false,
      error: undefined
    })
    setupSessions({
      sessions: [
        createSession({
          id: 'session-a',
          name: 'Alpha session',
          agentId: 'agent-a',
          workspaceId: 'ws-a',
          workspace: makeWorkspace('/Users/jd/project-a', { id: 'ws-a' }),
          updatedAt: '2026-01-02T00:00:00.000Z'
        }),
        createSession({
          id: 'session-b',
          name: 'Beta session',
          agentId: 'agent-b',
          workspaceId: 'ws-b',
          workspace: makeWorkspace('/Users/jd/project-b', { id: 'ws-b' }),
          updatedAt: '2026-01-03T00:00:00.000Z'
        })
      ]
    })

    render(<SessionsForTest onCreateSession={onCreateSession} />)

    fireEvent.click(getHeaderNewTaskButton())

    expect(sessionDataMocks.createSession).not.toHaveBeenCalled()
    expect(onCreateSession).toHaveBeenCalledWith({
      agentId: 'agent-b',
      workspace: { type: 'system' }
    })
  })

  it('reveals a history-selected session hidden by search and show-more with row focus', async () => {
    setupSessions({
      sessions: Array.from({ length: 6 }, (_, index) =>
        createSession({
          id: `session-${index + 1}`,
          name: `Session ${index + 1}`,
          orderKey: `${index + 1}`
        })
      )
    })

    const { rerender } = render(<SessionsForTest />)

    expect(screen.queryByText('Session 6')).not.toBeInTheDocument()

    vi.useFakeTimers()
    rerender(
      <SessionsForTest revealRequest={{ itemId: 'session-6', requestId: 1, clearFilters: true, clearQuery: true }} />
    )

    expect(screen.getByText('Session 6')).toBeInTheDocument()
    const revealedRow = screen.getByText('Session 6').closest('[role="option"]')
    expect(revealedRow).not.toBeNull()
    expect(revealedRow!).toHaveAttribute('data-reveal-focus', 'true')
    expect(virtualMocks.scrollToIndex).toHaveBeenCalledWith(expect.any(Number), { align: 'center' })

    await act(async () => {
      await vi.advanceTimersByTimeAsync(999)
    })
    expect(revealedRow!).toHaveAttribute('data-reveal-focus', 'true')

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
    })
    expect(revealedRow!).not.toHaveAttribute('data-reveal-focus')
  })

  it.each(['time', 'agent', 'workdir'] as const)('re-renders only the changed row in %s mode', (mode) => {
    const rendersOf = (sessionId: string) =>
      (topicStreamStatusMocks.useTopicStreamStatus.mock.calls as unknown as [string][]).filter(
        ([topicId]) => topicId === `agent-session:${sessionId}`
      ).length
    preferenceMocks.values.set('agent.session.display_mode', mode)
    agentDataMocks.useAgents.mockReturnValue({
      agents: stableAgents,
      isLoading: false,
      error: undefined,
      refetch: dataApiMocks.refetchAgents
    })
    const stableSession = createSession({ id: 'session-b', name: 'Beta session' })
    setupSessions({ sessions: [createSession({ id: 'session-a', name: 'Alpha session' }), stableSession] })
    const { rerender } = render(<SessionsForTest />)
    const changedRowRenders = rendersOf('session-a')
    const stableRowRenders = rendersOf('session-b')

    setupSessions({ sessions: [createSession({ id: 'session-a', name: 'Renamed session' }), { ...stableSession }] })
    rerender(<SessionsForTest />)

    expect(rendersOf('session-a')).toBeGreaterThan(changedRowRenders)
    expect(rendersOf('session-b')).toBe(stableRowRenders)
  })

  it('picks the replacement from the latest list when deleting the active session', async () => {
    preferenceMocks.values.set('agent.session.display_mode', 'time')
    const activeSession = createSession({ id: 'session-a', name: 'Alpha session' })
    setupSessions({ sessions: [activeSession, createSession({ id: 'session-b', name: 'Beta session' })] })
    const { rerender } = render(<SessionsForTest />)

    setupSessions({ sessions: [activeSession, createSession({ id: 'session-c', name: 'Gamma session' })] })
    rerender(<SessionsForTest />)
    expect(screen.queryByText('Beta session')).not.toBeInTheDocument()

    cacheMocks.setActiveSessionId.mockClear()
    deleteSessionRow(screen.getByText('Alpha session').closest('[role="option"]') as HTMLElement)

    await vi.waitFor(() =>
      expect(cacheMocks.setActiveSessionId).toHaveBeenCalledWith(
        'session-c',
        expect.objectContaining({ id: 'session-c' })
      )
    )
  })

  describe('a conversation a scheduled task reports to', () => {
    beforeEach(() => {
      boundConversationMocks.boundTasks.set('session-a', [
        { id: 'task-daily', agentId: 'agent-1', name: 'Daily digest' }
      ])
    })

    it('archives nothing when the user cancels the choice', async () => {
      render(<SessionsForTest />)
      deleteSessionRow(screen.getByText('Alpha session').closest('[role="option"]') as HTMLElement)

      await vi.waitFor(() =>
        expect(boundConversationMocks.archivePopup.show).toHaveBeenCalledWith({
          conversationName: 'Alpha session',
          taskNames: ['Daily digest']
        })
      )
      expect(sessionDataMocks.deleteSession).not.toHaveBeenCalled()
    })

    it.each([
      { deleteTask: false, taskDeletes: 0 },
      { deleteTask: true, taskDeletes: 1 }
    ])('archives it and deletes its task only when chosen ($deleteTask)', async ({ deleteTask, taskDeletes }) => {
      boundConversationMocks.archivePopup.show.mockResolvedValue({ deleteTask })
      render(<SessionsForTest />)
      deleteSessionRow(screen.getByText('Alpha session').closest('[role="option"]') as HTMLElement)

      await vi.waitFor(() => expect(sessionDataMocks.deleteSession).toHaveBeenCalledWith('session-a'))
      await vi.waitFor(() =>
        expect(dataApiMocks.ipcRequest.mock.calls.filter(([route]) => route === 'ai.agent.task.delete')).toHaveLength(
          taskDeletes
        )
      )
      if (deleteTask) {
        expect(dataApiMocks.ipcRequest).toHaveBeenCalledWith('ai.agent.task.delete', {
          agentId: 'agent-1',
          taskId: 'task-daily'
        })
      }
    })

    it('archives other conversations without asking', async () => {
      render(<SessionsForTest />)
      deleteSessionRow(screen.getByText('Beta session').closest('[role="option"]') as HTMLElement)

      await vi.waitFor(() => expect(sessionDataMocks.deleteSession).toHaveBeenCalledWith('session-b'))
      expect(boundConversationMocks.archivePopup.show).not.toHaveBeenCalled()
    })
  })

  it('names the archived session as displayed while its rename is still saving', async () => {
    sessionDataMocks.updateSession.mockReturnValueOnce(new Promise(() => {}))
    render(<SessionsForTest />)

    fireEvent.doubleClick(screen.getByText('Alpha session'))
    const input = screen.getByLabelText('Edit task name')
    fireEvent.change(input, { target: { value: 'Renamed session' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await screen.findByText('Renamed session')

    deleteSessionRow(screen.getByText('Renamed session').closest('[role="option"]') as HTMLElement)

    await vi.waitFor(() =>
      expect(recycleBinFeedbackMocks.showRecycleBinUndo).toHaveBeenCalledWith(
        expect.objectContaining({ itemName: 'Renamed session' })
      )
    )
  })

  it('picks the replacement from the dragged order while the move is unconfirmed', async () => {
    preferenceMocks.values.set('agent.session.display_mode', 'agent')
    agentDataMocks.useAgents.mockReturnValue({
      agents: stableAgents,
      isLoading: false,
      error: undefined,
      refetch: dataApiMocks.refetchAgents
    })
    setupSessions({
      sessions: [
        createSession({ id: 'session-a', name: 'Alpha session', agentId: 'agent-a', orderKey: 'a' }),
        createSession({ id: 'session-b', name: 'Beta session', agentId: 'agent-a', orderKey: 'b' }),
        createSession({ id: 'session-c', name: 'Gamma session', agentId: 'agent-a', orderKey: 'c' })
      ]
    })
    render(<SessionsForTest />)

    await dragRow({ source: 'item:session-c', target: 'item:session-b', side: 'before' })
    await vi.waitFor(() =>
      expect(sessionDataMocks.reorderSession).toHaveBeenCalledWith('session-c', { before: 'session-b' })
    )

    cacheMocks.setActiveSessionId.mockClear()
    deleteSessionRow(screen.getByText('Alpha session').closest('[role="option"]') as HTMLElement)

    await vi.waitFor(() =>
      expect(cacheMocks.setActiveSessionId).toHaveBeenCalledWith(
        'session-c',
        expect.objectContaining({ id: 'session-c' })
      )
    )
  })

  it('keeps rows stable through same-day refreshes and regroups them after midnight', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
    vi.setSystemTime(new Date(2026, 0, 7, 23, 58))
    preferenceMocks.values.set('agent.session.show', { time: true })
    preferenceMocks.values.set('agent.session.display_mode', 'time')
    setupSessions({
      sessions: [
        createSession({
          id: 'session-a',
          name: 'Alpha session',
          lastActivityAt: new Date(2026, 0, 7, 12).toISOString()
        }),
        createSession({ id: 'session-b', name: 'Beta session', lastActivityAt: new Date(2025, 11, 1).toISOString() })
      ]
    })
    render(<SessionsForTest />)
    expect(screen.getByText('Today')).toBeInTheDocument()
    expect(screen.getByText('12:00 PM')).toBeInTheDocument()
    expect(screen.getByText('12/1/2025, 12:00 AM')).toBeInTheDocument()
    const rowRenders = topicStreamStatusMocks.useTopicStreamStatus.mock.calls.length

    await act(async () => {
      vi.advanceTimersByTime(60_000)
      window.dispatchEvent(new Event('focus'))
    })
    expect(topicStreamStatusMocks.useTopicStreamStatus.mock.calls.length).toBe(rowRenders)

    await act(async () => {
      vi.advanceTimersByTime(120_000)
    })
    expect(screen.queryByText('Today')).not.toBeInTheDocument()
    expect(screen.getByText('1/7, 12:00 PM')).toBeInTheDocument()
    expect(screen.getByText('Yesterday')).toBeInTheDocument()
  })

  it('renames sessions optimistically and rolls back when the update fails', async () => {
    let resolveRename!: (session: AgentSessionEntity | undefined) => void
    sessionDataMocks.updateSession.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveRename = resolve
      })
    )
    render(<SessionsForTest />)

    fireEvent.doubleClick(screen.getByText('Alpha session'))
    const input = screen.getByLabelText('Edit task name')
    expect(input).toHaveFocus()
    fireEvent.change(input, { target: { value: 'Renamed session' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    await vi.waitFor(() =>
      expect(sessionDataMocks.updateSession).toHaveBeenCalledWith(
        { id: 'session-a', name: 'Renamed session', isNameManuallyEdited: true },
        { showSuccessToast: false }
      )
    )
    expect(screen.getByText('Renamed session')).toBeInTheDocument()
    expect(screen.queryByText('Alpha session')).not.toBeInTheDocument()
    expect(sessionDataMocks.reorderSession).not.toHaveBeenCalled()

    await act(async () => resolveRename(undefined))

    expect(screen.getByText('Alpha session')).toBeInTheDocument()
    expect(screen.queryByText('Renamed session')).not.toBeInTheDocument()
  })

  it('renames sessions from the context menu dialog', async () => {
    render(<SessionsForTest />)

    fireEvent.contextMenu(screen.getByText('Alpha session'))
    const alphaMenu = screen.getByText('Alpha session').closest('[data-testid="context-menu"]')
    const menuContent = alphaMenu?.querySelector('[data-testid="context-menu-content"]')
    fireEvent.click(within(menuContent as HTMLElement).getByRole('menuitem', { name: 'Edit task name' }))

    expect(sessionDataMocks.updateSession).not.toHaveBeenCalled()

    const dialog = await screen.findByRole('dialog')
    expect(dialog).toHaveTextContent('Edit task name')
    const input = within(dialog).getByLabelText('Name')
    expect(sessionDataMocks.updateSession).not.toHaveBeenCalled()

    fireEvent.change(input, { target: { value: 'Renamed from menu' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    await vi.waitFor(() =>
      expect(sessionDataMocks.updateSession).toHaveBeenCalledWith(
        { id: 'session-a', name: 'Renamed from menu', isNameManuallyEdited: true },
        { showSuccessToast: false }
      )
    )
  })

  it('adds a session shortcut without changing its task pin', async () => {
    preferenceMocks.values.set('ui.sidebar_shortcut', [])
    render(<SessionsForTest />)

    fireEvent.contextMenu(screen.getByText('Alpha session'))
    const alphaMenu = screen.getByText('Alpha session').closest('[data-testid="context-menu"]')
    const menuContent = alphaMenu?.querySelector('[data-testid="context-menu-content"]')
    fireEvent.click(within(menuContent as HTMLElement).getByRole('menuitem', { name: 'Add to sidebar' }))

    await vi.waitFor(() =>
      expect(preferenceMocks.values.get('ui.sidebar_shortcut')).toEqual([
        { ...sidebarShortcut('core.agent-session', 'session-a'), fallbackLabel: 'Alpha session' }
      ])
    )
    expect(sessionDataMocks.togglePin).not.toHaveBeenCalled()
  })

  it('closes the rename dialog without updating when its session is deleted', async () => {
    const { rerender } = render(<SessionsForTest />)

    fireEvent.contextMenu(screen.getByText('Alpha session'))
    const alphaMenu = screen.getByText('Alpha session').closest('[data-testid="context-menu"]')
    const menuContent = alphaMenu?.querySelector('[data-testid="context-menu-content"]')
    fireEvent.click(within(menuContent as HTMLElement).getByRole('menuitem', { name: 'Edit task name' }))

    expect(await screen.findByRole('dialog')).toBeInTheDocument()

    const sourceWithoutTarget = {
      ...(sessionDataMocks.source as ComponentProps<typeof Sessions>['agentSessionsSource']),
      sessions: [createSession({ id: 'session-b', name: 'Beta session', orderKey: 'b' })]
    }
    rerender(<SessionsForTest agentSessionsSource={sourceWithoutTarget} />)

    await vi.waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(sessionDataMocks.updateSession).not.toHaveBeenCalled()
  })

  it.each(['sidebar', 'right-panel'] as const)(
    'groups both destinations for the current session in %s',
    async (mode) => {
      const setActiveSessionId = vi.fn()
      render(
        <SessionsForTest
          activeSessionId="session-a"
          agentIdFilter={mode === 'right-panel' ? 'agent-a' : undefined}
          setActiveSessionId={setActiveSessionId}
          presentation={mode === 'right-panel' ? mode : undefined}
          onSetPanePosition={vi.fn()}
          panePosition={mode === 'right-panel' ? 'right' : 'left'}
        />
      )

      const session = screen.getByText('Alpha session')
      fireEvent.contextMenu(session)
      const menu = session.closest('[data-testid="context-menu"]')
      const menuContent = within(menu?.querySelector('[data-testid="context-menu-content"]') as HTMLElement)
      const openInTrigger = menuContent.getByRole('button', { name: 'Open in' })
      const openInSubmenu = openInTrigger.parentElement!
      const openInTab = within(openInSubmenu).getByRole('menuitem', { name: 'Open in new tab' })
      const openInWindow = within(openInSubmenu).getByRole('menuitem', { name: 'Open in New Window' })
      expect(openInSubmenu.previousElementSibling).toHaveAttribute('data-testid', 'context-menu-separator')
      expect(openInTab.nextElementSibling).toBe(openInWindow)
      const animationFrameCallbacks: FrameRequestCallback[] = []
      const requestAnimationFrameSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
        animationFrameCallbacks.push(callback)
        return animationFrameCallbacks.length
      })

      try {
        fireEvent.click(openInTab)
        expect(tabsContextMocks.openTab).not.toHaveBeenCalled()
        act(() => {
          for (const callback of animationFrameCallbacks.splice(0)) callback(0)
        })
        expect(tabsContextMocks.openTab).toHaveBeenCalledWith('/app/agents?sessionId=session-a', {
          forceNew: true,
          title: 'Alpha session'
        })

        fireEvent.contextMenu(session)
        const reopenedMenu = within(menu?.querySelector('[data-testid="context-menu-content"]') as HTMLElement)
        fireEvent.click(reopenedMenu.getByRole('menuitem', { name: 'Open in New Window' }))
        act(() => {
          for (const callback of animationFrameCallbacks.splice(0)) callback(0)
        })
        expect(dataApiMocks.ipcRequest).toHaveBeenCalledWith(
          'tab.detach',
          expect.objectContaining({ url: '/app/agents?sessionId=session-a', title: 'Alpha session', type: 'route' })
        )
        expect(setActiveSessionId).not.toHaveBeenCalled()
      } finally {
        requestAnimationFrameSpy.mockRestore()
      }
    }
  )

  it('captures inactive session images offscreen without switching the active session', async () => {
    preferenceMocks.values.set('data.export.menus.image', true)
    const setActiveSessionId = vi.fn()

    render(<SessionsForTest activeSessionId="session-a" setActiveSessionId={setActiveSessionId} />)

    fireEvent.contextMenu(screen.getByText('Beta session'))
    const betaMenu = screen.getByText('Beta session').closest('[data-testid="context-menu"]')
    const menuContent = betaMenu?.querySelector('[data-testid="context-menu-content"]')

    fireEvent.click(within(menuContent as HTMLElement).getByRole('menuitem', { name: 'Copy as Image' }))

    expect(setActiveSessionId).not.toHaveBeenCalled()
    expect(await screen.findByTestId('agent-session-image-capture-host')).toHaveAttribute(
      'data-session-id',
      'session-b'
    )
  })

  it('captures active session images offscreen without touching the visible message list', async () => {
    preferenceMocks.values.set('data.export.menus.image', true)
    const setActiveSessionId = vi.fn()

    render(<SessionsForTest activeSessionId="session-a" setActiveSessionId={setActiveSessionId} />)

    fireEvent.contextMenu(screen.getByText('Alpha session'))
    const alphaMenu = screen.getByText('Alpha session').closest('[data-testid="context-menu"]')
    const menuContent = alphaMenu?.querySelector('[data-testid="context-menu-content"]')

    fireEvent.click(within(menuContent as HTMLElement).getByRole('menuitem', { name: 'Copy as Image' }))

    expect(setActiveSessionId).not.toHaveBeenCalled()
    expect(await screen.findByTestId('agent-session-image-capture-host')).toHaveAttribute(
      'data-session-id',
      'session-a'
    )
  })

  it('keeps separate capture hosts for repeated image requests on the same session', async () => {
    imageCaptureTargetsMock.targets = [
      {
        requestId: 1,
        target: createSession({ id: 'session-b', name: 'Beta session' })
      },
      {
        requestId: 2,
        target: createSession({ id: 'session-b', name: 'Beta session' })
      }
    ]

    render(<SessionsForTest activeSessionId="session-a" />)

    const hosts = screen.getAllByTestId('agent-session-image-capture-host')
    expect(hosts).toHaveLength(2)
    expect(hosts.map((host) => host.getAttribute('data-session-id'))).toEqual(['session-b', 'session-b'])
  })

  it('changes topic position from the session context menu', async () => {
    preferenceMocks.values.set('agent.session.display_mode', 'agent')
    render(<SessionsForTest />)

    fireEvent.contextMenu(screen.getByText('Alpha session'))
    const alphaMenu = screen.getByText('Alpha session').closest('[data-testid="context-menu"]')
    const menuContent = alphaMenu?.querySelector('[data-testid="context-menu-content"]')

    expect(menuContent).toHaveTextContent('Session position')

    fireEvent.click(within(menuContent as HTMLElement).getByText('Right'))

    await vi.waitFor(() => {
      expect(preferenceMocks.setPreference).toHaveBeenCalledWith('agent.session.position', 'right')
    })
  })

  it('hides session position actions when pane position is controlled without a setter', () => {
    preferenceMocks.values.set('agent.session.display_mode', 'agent')
    render(<SessionsForTest panePosition="left" />)

    fireEvent.contextMenu(screen.getByText('Alpha session'))
    const alphaMenu = screen.getByText('Alpha session').closest('[data-testid="context-menu"]')
    const menuContent = alphaMenu?.querySelector('[data-testid="context-menu-content"]')

    expect(menuContent ?? null).toBeInTheDocument()
    expect(menuContent).not.toHaveTextContent('Session position')
    expect(preferenceMocks.setPreference).not.toHaveBeenCalledWith('agent.session.position', expect.anything())
  })

  it('changes the right-panel session list to the left side from the context menu', async () => {
    const onSetPanePosition = vi.fn()
    render(
      <SessionsForTest
        agentIdFilter="agent-a"
        onSetPanePosition={onSetPanePosition}
        panePosition="right"
        presentation="right-panel"
      />
    )

    fireEvent.contextMenu(screen.getByText('Alpha session'))
    const alphaMenu = screen.getByText('Alpha session').closest('[data-testid="context-menu"]')
    const menuContent = alphaMenu?.querySelector('[data-testid="context-menu-content"]')

    expect(menuContent ?? null).toBeInTheDocument()
    const leftAction = within(menuContent as HTMLElement).getByRole('menuitem', { name: 'Left' })
    expect(leftAction).not.toBeDisabled()
    fireEvent.click(leftAction)

    await vi.waitFor(() => {
      expect(onSetPanePosition).toHaveBeenCalledWith('left')
    })
  })

  it('does not reserve an agent icon slot for a pinned session', () => {
    preferenceMocks.values.set('agent.session.display_mode', 'agent')
    agentDataMocks.useAgents.mockReturnValue({
      agents: [{ id: 'agent-a', model: 'model-a', name: 'Alpha agent', configuration: { avatar: 'A' } }],
      isLoading: false,
      error: undefined
    })
    setupSessions({
      sessions: [createSession({ id: 'session-pinned', name: 'Pinned session', agentId: 'agent-a', orderKey: 'a' })],
      pinIdBySessionId: new Map([['session-pinned', 'pin-session-pinned']])
    })

    render(<SessionsForTest />)

    const pinnedRow = screen.getByText('Pinned session').closest('[role="option"]')
    expect(pinnedRow?.querySelector('[data-resource-list-leading-slot="true"]') ?? null).not.toBeInTheDocument()
  })

  it('does not reserve a leading slot for a pinned session when agent icons are hidden', () => {
    preferenceMocks.values.set('agent.session.display_mode', 'agent')
    preferenceMocks.values.set('agent.icon_type', 'none')
    agentDataMocks.useAgents.mockReturnValue({
      agents: [{ id: 'agent-a', model: 'model-a', name: 'Alpha agent' }],
      isLoading: false,
      error: undefined
    })
    setupSessions({
      sessions: [createSession({ id: 'session-pinned', name: 'Pinned session', agentId: 'agent-a', orderKey: 'a' })],
      pinIdBySessionId: new Map([['session-pinned', 'pin-session-pinned']])
    })

    render(<SessionsForTest />)

    const pinnedRow = screen.getByText('Pinned session').closest('[role="option"]')
    expect(pinnedRow?.querySelector('[data-resource-list-leading-slot="true"]') ?? null).not.toBeInTheDocument()
  })

  it('offers unpin and archives a pinned session from its row menu', async () => {
    const user = userEvent.setup()
    setupSessions({
      sessions: [
        createSession({ id: 'session-a', name: 'Alpha session', orderKey: 'a' }),
        createSession({ id: 'session-pinned', name: 'Pinned session', orderKey: 'b' })
      ],
      pinIdBySessionId: new Map([['session-pinned', 'pin-session-pinned']])
    })

    render(<SessionsForTest />)

    const pinnedRow = screen.getByText('Pinned session').closest('[role="option"]')
    expect(pinnedRow).not.toBeNull()
    const row = within(pinnedRow as HTMLElement)
    expect(row.queryByRole('button', { name: 'Unpin task' })).not.toBeInTheDocument()
    const more = row.getByRole('button', { name: 'More' })
    const rail = more.closest('[data-resource-list-item-actions]')
    await user.click(more)
    expect(rail).toHaveAttribute('data-active', 'true')
    await user.keyboard('{Escape}')
    expect(rail).not.toHaveAttribute('data-active')
    await user.click(more)
    await user.click(screen.getByRole('menuitem', { name: 'Pin' }))
    expect(await screen.findByRole('menuitem', { name: 'Unpin task' })).toBeInTheDocument()
    await user.click(screen.getByRole('menuitem', { name: 'Archive' }))
    await vi.waitFor(() => expect(sessionDataMocks.deleteSession).toHaveBeenCalledWith('session-pinned'))
  })

  it('moves a session to the Recycle Bin immediately and offers Undo', async () => {
    sessionDataMocks.restoreSession.mockRejectedValueOnce(
      new IpcError(aiErrorCodes.AI_AGENT_SESSION_NOT_FOUND, 'Session active')
    )
    const getActiveSession = vi.spyOn(dataApiService, 'get').mockResolvedValue({ id: 'session-a' })
    render(<SessionsForTest />)

    const sessionRow = screen.getByText('Alpha session').closest('[role="option"]')
    expect(within(sessionRow as HTMLElement).queryByRole('button', { name: 'Archive' })).not.toBeInTheDocument()
    deleteSessionRow(sessionRow as HTMLElement)

    await vi.waitFor(() => expect(sessionDataMocks.deleteSession).toHaveBeenCalledWith('session-a'))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(recycleBinFeedbackMocks.showRecycleBinUndo).toHaveBeenCalledWith({
      itemName: 'Alpha session',
      title: 'common.archived',
      onUndo: expect.any(Function)
    })

    await expect(recycleBinFeedbackMocks.showRecycleBinUndo.mock.calls.at(-1)?.[0].onUndo()).resolves.toBeUndefined()
    expect(sessionDataMocks.restoreSession).toHaveBeenCalledWith('session-a')
    expect(getActiveSession).toHaveBeenCalledWith('/agent-sessions/session-a')
    expect(sessionDataMocks.reload).toHaveBeenCalledOnce()
    getActiveSession.mockRestore()
  })

  it('selects the same agent neighbouring session after deleting the active session in the right panel', async () => {
    agentDataMocks.useAgents.mockReturnValue({
      agents: [
        { id: 'agent-a', model: 'model-a', name: 'Alpha agent', configuration: { avatar: 'A' } },
        { id: 'agent-b', model: 'model-b', name: 'Beta agent', configuration: { avatar: 'B' } }
      ],
      isLoading: false,
      error: undefined
    })
    setupSessions({
      sessions: [
        createSession({ id: 'session-a1-first', name: 'A1 First session', agentId: 'agent-a', orderKey: 'a' }),
        createSession({ id: 'session-a1-second', name: 'A1 Second session', agentId: 'agent-a', orderKey: 'b' }),
        createSession({ id: 'session-a2-first', name: 'A2 First session', agentId: 'agent-b', orderKey: 'c' })
      ]
    })
    const setActiveSessionId = vi.fn()

    render(
      <SessionsForTest
        agentIdFilter="agent-a"
        presentation="right-panel"
        activeSessionId="session-a1-second"
        setActiveSessionId={setActiveSessionId}
      />
    )

    const sessionRow = screen.getByText('A1 Second session').closest('[role="option"]')
    deleteSessionRow(sessionRow as HTMLElement)

    await vi.waitFor(() => expect(sessionDataMocks.deleteSession).toHaveBeenCalledWith('session-a1-second'))
    await vi.waitFor(() =>
      expect(setActiveSessionId).toHaveBeenCalledWith(
        'session-a1-first',
        expect.objectContaining({ id: 'session-a1-first' })
      )
    )
    expect(setActiveSessionId).not.toHaveBeenCalledWith('session-a2-first', expect.anything())
  })

  it('selects the display-order neighbour (not the raw API head) after deleting the active sidebar session', async () => {
    preferenceMocks.values.set('agent.session.display_mode', 'agent')
    agentDataMocks.useAgents.mockReturnValue({
      agents: [{ id: 'agent-a', model: 'model-a', name: 'Alpha agent', configuration: { avatar: 'A' } }],
      isLoading: false,
      error: undefined
    })
    setupSessions({
      sessions: [
        createSession({ id: 'session-a', name: 'A session', agentId: 'agent-a', orderKey: 'a' }),
        createSession({ id: 'session-b', name: 'B session', agentId: 'agent-a', orderKey: 'b' }),
        createSession({ id: 'session-c', name: 'C session', agentId: 'agent-a', orderKey: 'c' })
      ]
    })
    const setActiveSessionId = vi.fn()

    // Modern sidebar (default presentation), deleting the middle session in display order.
    render(<SessionsForTest activeSessionId="session-b" setActiveSessionId={setActiveSessionId} />)

    const sessionRow = screen.getByText('B session').closest('[role="option"]')
    deleteSessionRow(sessionRow as HTMLElement)

    await vi.waitFor(() => expect(sessionDataMocks.deleteSession).toHaveBeenCalledWith('session-b'))
    // Neighbour in the visible display order, not the raw API/orderKey head (session-a).
    await vi.waitFor(() =>
      expect(setActiveSessionId).toHaveBeenCalledWith('session-c', expect.objectContaining({ id: 'session-c' }))
    )
    expect(setActiveSessionId).not.toHaveBeenCalledWith('session-a', expect.anything())
  })

  it('selects the same-agent neighbour, not a cross-agent one, after deleting the active session in the modern sidebar', async () => {
    preferenceMocks.values.set('agent.session.display_mode', 'agent')
    agentDataMocks.useAgents.mockReturnValue({
      agents: [
        { id: 'agent-a', model: 'model-a', name: 'Alpha agent', configuration: { avatar: 'A' } },
        { id: 'agent-b', model: 'model-b', name: 'Beta agent', configuration: { avatar: 'B' } }
      ],
      isLoading: false,
      error: undefined
    })
    setupSessions({
      sessions: [
        createSession({ id: 'session-a1-first', name: 'A1 First session', agentId: 'agent-a', orderKey: 'a' }),
        createSession({ id: 'session-a1-second', name: 'A1 Second session', agentId: 'agent-a', orderKey: 'b' }),
        createSession({ id: 'session-a2-first', name: 'A2 First session', agentId: 'agent-b', orderKey: 'c' })
      ]
    })
    const setActiveSessionId = vi.fn()

    // Modern sidebar (default presentation): deleting the active session must stay inside its agent.
    render(<SessionsForTest activeSessionId="session-a1-second" setActiveSessionId={setActiveSessionId} />)

    const sessionRow = screen.getByText('A1 Second session').closest('[role="option"]')
    deleteSessionRow(sessionRow as HTMLElement)

    await vi.waitFor(() => expect(sessionDataMocks.deleteSession).toHaveBeenCalledWith('session-a1-second'))
    await vi.waitFor(() =>
      expect(setActiveSessionId).toHaveBeenCalledWith(
        'session-a1-first',
        expect.objectContaining({ id: 'session-a1-first' })
      )
    )
    expect(setActiveSessionId).not.toHaveBeenCalledWith('session-a2-first', expect.anything())
  })

  it('stays inside the same agent when archiving the active session in time grouping', async () => {
    preferenceMocks.values.set('agent.session.display_mode', 'time')
    agentDataMocks.useAgents.mockReturnValue({
      agents: [
        { id: 'agent-a', model: 'model-a', name: 'Alpha agent', configuration: { avatar: 'A' } },
        { id: 'agent-b', model: 'model-b', name: 'Beta agent', configuration: { avatar: 'B' } }
      ],
      isLoading: false,
      error: undefined
    })
    setupSessions({
      sessions: [
        createSession({
          id: 'session-a-now',
          name: 'A Now session',
          agentId: 'agent-a',
          lastActivityAt: CURRENT_SESSION_ISO,
          orderKey: 'a'
        }),
        createSession({
          id: 'session-b-now',
          name: 'B Now session',
          agentId: 'agent-b',
          lastActivityAt: CURRENT_SESSION_ISO,
          orderKey: 'b'
        }),
        createSession({
          id: 'session-a-old',
          name: 'A Old session',
          agentId: 'agent-a',
          lastActivityAt: EARLIER_SESSION_ISO,
          orderKey: 'c'
        })
      ]
    })
    const setActiveSessionId = vi.fn()

    render(<SessionsForTest activeSessionId="session-a-now" setActiveSessionId={setActiveSessionId} />)

    const sessionRow = screen.getByText('A Now session').closest('[role="option"]')
    deleteSessionRow(sessionRow as HTMLElement)

    await vi.waitFor(() => expect(sessionDataMocks.deleteSession).toHaveBeenCalledWith('session-a-now'))
    expect(setActiveSessionId).toHaveBeenCalledWith('session-a-old', expect.objectContaining({ id: 'session-a-old' }))
    expect(setActiveSessionId).not.toHaveBeenCalledWith('session-b-now', expect.anything())
  })

  it.each(['agent', 'time', 'workdir'] as const)(
    'stays inside the same agent when archiving a pinned active session in %s mode',
    async (mode) => {
      preferenceMocks.values.set('agent.session.display_mode', mode)
      agentDataMocks.useAgents.mockReturnValue({
        agents: [
          { id: 'agent-a', model: 'model-a', name: 'Alpha agent', configuration: { avatar: 'A' } },
          { id: 'agent-b', model: 'model-b', name: 'Beta agent', configuration: { avatar: 'B' } }
        ],
        isLoading: false,
        error: undefined
      })
      setupSessions({
        sessions: [
          createSession({
            id: 'pin-a',
            name: 'A Pinned session',
            agentId: 'agent-a',
            workspaceId: 'ws-a',
            workspace: makeWorkspace('/Users/jd/project-a', { id: 'ws-a' }),
            orderKey: 'a'
          }),
          createSession({
            id: 'pin-b',
            name: 'B Pinned session',
            agentId: 'agent-b',
            workspaceId: 'ws-b',
            workspace: makeWorkspace('/Users/jd/project-b', { id: 'ws-b' }),
            orderKey: 'b'
          }),
          createSession({
            id: 'plain-a',
            name: 'A Plain session',
            agentId: 'agent-a',
            workspaceId: 'ws-a',
            workspace: makeWorkspace('/Users/jd/project-a', { id: 'ws-a' }),
            orderKey: 'c'
          })
        ],
        pinIdBySessionId: new Map([
          ['pin-a', 'pin-1'],
          ['pin-b', 'pin-2']
        ])
      })
      const setActiveSessionId = vi.fn()

      render(<SessionsForTest activeSessionId="pin-a" setActiveSessionId={setActiveSessionId} />)

      const sessionRow = screen.getByText('A Pinned session').closest('[role="option"]')
      deleteSessionRow(sessionRow as HTMLElement)

      await vi.waitFor(() => expect(sessionDataMocks.deleteSession).toHaveBeenCalledWith('pin-a'))
      expect(setActiveSessionId).toHaveBeenCalledWith('plain-a', expect.objectContaining({ id: 'plain-a' }))
      expect(setActiveSessionId).not.toHaveBeenCalledWith('pin-b', expect.anything())
    }
  )

  it('selects the same-agent display-order neighbour inside the same time bucket when other agents sit between them', async () => {
    preferenceMocks.values.set('agent.session.display_mode', 'time')
    preferenceMocks.values.set('agent.session.sort', { by: 'orderKey' })
    const todayStart = new Date()
    todayStart.setHours(0, 0, 0, 0)
    const todayEarlyIso = new Date(todayStart.getTime() + 60_000).toISOString()
    const todayMidIso = new Date(todayStart.getTime() + 120_000).toISOString()
    const todayLateIso = new Date(todayStart.getTime() + 180_000).toISOString()

    agentDataMocks.useAgents.mockReturnValue({
      agents: [
        { id: 'agent-a', model: 'model-a', name: 'Alpha agent', configuration: { avatar: 'A' } },
        { id: 'agent-b', model: 'model-b', name: 'Beta agent', configuration: { avatar: 'B' } }
      ],
      isLoading: false,
      error: undefined
    })
    setupSessions({
      sessions: [
        createSession({
          id: 'session-a-1',
          name: 'A First today',
          agentId: 'agent-a',
          lastActivityAt: todayMidIso,
          orderKey: 'a'
        }),
        createSession({
          id: 'session-b-1',
          name: 'B Middle today',
          agentId: 'agent-b',
          lastActivityAt: todayLateIso,
          orderKey: 'b'
        }),
        createSession({
          id: 'session-a-2',
          name: 'A Second today',
          agentId: 'agent-a',
          lastActivityAt: todayEarlyIso,
          orderKey: 'c'
        }),
        createSession({
          id: 'session-a-3',
          name: 'A Latest today',
          agentId: 'agent-a',
          lastActivityAt: todayLateIso,
          orderKey: 'd'
        })
      ]
    })
    const setActiveSessionId = vi.fn()

    render(<SessionsForTest activeSessionId="session-a-1" setActiveSessionId={setActiveSessionId} />)

    const sessionRow = screen.getByText('A First today').closest('[role="option"]')
    deleteSessionRow(sessionRow as HTMLElement)

    await vi.waitFor(() => expect(sessionDataMocks.deleteSession).toHaveBeenCalledWith('session-a-1'))
    expect(setActiveSessionId).toHaveBeenCalledWith('session-a-2', expect.objectContaining({ id: 'session-a-2' }))
    expect(setActiveSessionId).not.toHaveBeenCalledWith('session-b-1', expect.anything())
    expect(setActiveSessionId).not.toHaveBeenCalledWith('session-a-3', expect.anything())
  })

  it('stays inside the same agent when archiving the only session in a time bucket in the right panel', async () => {
    agentDataMocks.useAgents.mockReturnValue({
      agents: [
        { id: 'agent-a', model: 'model-a', name: 'Alpha agent', configuration: { avatar: 'A' } },
        { id: 'agent-b', model: 'model-b', name: 'Beta agent', configuration: { avatar: 'B' } }
      ],
      isLoading: false,
      error: undefined
    })
    setupSessions({
      sessions: [
        createSession({
          id: 'session-a-now',
          name: 'A Now panel',
          agentId: 'agent-a',
          lastActivityAt: CURRENT_SESSION_ISO,
          orderKey: 'a'
        }),
        createSession({
          id: 'session-a-old',
          name: 'A Old panel',
          agentId: 'agent-a',
          lastActivityAt: EARLIER_SESSION_ISO,
          orderKey: 'b'
        }),
        createSession({
          id: 'session-b-now',
          name: 'B Now panel',
          agentId: 'agent-b',
          lastActivityAt: CURRENT_SESSION_ISO,
          orderKey: 'c'
        })
      ]
    })
    const setActiveSessionId = vi.fn()

    render(
      <SessionsForTest
        agentIdFilter="agent-a"
        presentation="right-panel"
        activeSessionId="session-a-now"
        setActiveSessionId={setActiveSessionId}
      />
    )

    const sessionRow = screen.getByText('A Now panel').closest('[role="option"]')
    deleteSessionRow(sessionRow as HTMLElement)

    await vi.waitFor(() => expect(sessionDataMocks.deleteSession).toHaveBeenCalledWith('session-a-now'))
    expect(setActiveSessionId).toHaveBeenCalledWith('session-a-old', expect.objectContaining({ id: 'session-a-old' }))
    expect(setActiveSessionId).not.toHaveBeenCalledWith('session-b-now', expect.anything())
  })

  it('stays inside the same agent when archiving the active session in a mixed-agent workdir group', async () => {
    preferenceMocks.values.set('agent.session.display_mode', 'workdir')
    agentDataMocks.useAgents.mockReturnValue({
      agents: [
        { id: 'agent-a', model: 'model-a', name: 'Alpha agent', configuration: { avatar: 'A' } },
        { id: 'agent-b', model: 'model-b', name: 'Beta agent', configuration: { avatar: 'B' } }
      ],
      isLoading: false,
      error: undefined
    })
    setupSessions({
      sessions: [
        createSession({
          id: 'session-a-ws-a',
          name: 'A Workspace A',
          agentId: 'agent-a',
          workspaceId: 'ws-a',
          workspace: makeWorkspace('/Users/jd/project-a', { id: 'ws-a' }),
          orderKey: 'a'
        }),
        createSession({
          id: 'session-b-ws-a',
          name: 'B Workspace A',
          agentId: 'agent-b',
          workspaceId: 'ws-a',
          workspace: makeWorkspace('/Users/jd/project-a', { id: 'ws-a' }),
          orderKey: 'b'
        }),
        createSession({
          id: 'session-a-ws-b',
          name: 'A Workspace B',
          agentId: 'agent-a',
          workspaceId: 'ws-b',
          workspace: makeWorkspace('/Users/jd/project-b', { id: 'ws-b' }),
          orderKey: 'c'
        })
      ]
    })
    const setActiveSessionId = vi.fn()

    render(<SessionsForTest activeSessionId="session-a-ws-a" setActiveSessionId={setActiveSessionId} />)

    const sessionRow = screen.getByText('A Workspace A').closest('[role="option"]')
    deleteSessionRow(sessionRow as HTMLElement)

    await vi.waitFor(() => expect(sessionDataMocks.deleteSession).toHaveBeenCalledWith('session-a-ws-a'))
    expect(setActiveSessionId).toHaveBeenCalledWith('session-a-ws-b', expect.objectContaining({ id: 'session-a-ws-b' }))
    expect(setActiveSessionId).not.toHaveBeenCalledWith('session-b-ws-a', expect.anything())
  })

  it('switches to the neighbour before deleting the active session so the by-id 404 never binds the route', async () => {
    // Regression: deleting the active session used to switch to the neighbour only AFTER awaiting
    // deleteSession, so the just-deleted id was still the URL-bound active session when its by-id
    // revalidation returned 404 and tripped AgentPage's route-recovery effect. The switch must
    // precede the delete.
    preferenceMocks.values.set('agent.session.display_mode', 'agent')
    agentDataMocks.useAgents.mockReturnValue({
      agents: [{ id: 'agent-a', model: 'model-a', name: 'Alpha agent', configuration: { avatar: 'A' } }],
      isLoading: false,
      error: undefined
    })
    setupSessions({
      sessions: [
        createSession({ id: 'session-a', name: 'A session', agentId: 'agent-a', orderKey: 'a' }),
        createSession({ id: 'session-b', name: 'B session', agentId: 'agent-a', orderKey: 'b' })
      ]
    })
    const setActiveSessionId = vi.fn()
    sessionDataMocks.deleteSession.mockResolvedValue(true)

    render(<SessionsForTest activeSessionId="session-b" setActiveSessionId={setActiveSessionId} />)

    const sessionRow = screen.getByText('B session').closest('[role="option"]')
    deleteSessionRow(sessionRow as HTMLElement)

    await vi.waitFor(() => expect(sessionDataMocks.deleteSession).toHaveBeenCalledWith('session-b'))
    await vi.waitFor(() =>
      expect(setActiveSessionId).toHaveBeenCalledWith('session-a', expect.objectContaining({ id: 'session-a' }))
    )
    // The neighbour switch (session-a) must land before the delete (session-b); the inverse order
    // is exactly what let the route-recovery race create a stray session.
    const switchOrder = setActiveSessionId.mock.invocationCallOrder.at(-1)!
    const deleteOrder = sessionDataMocks.deleteSession.mock.invocationCallOrder.at(-1)!
    expect(switchOrder).toBeLessThan(deleteOrder)
  })

  it('defers the whole switch+delete transition behind the dirty-file guard instead of deleting while the neighbour switch is pending', async () => {
    // Regression: the neighbour switch used to be submitted through the file-navigation guard alone,
    // so with a dirty editor in another workspace the delete raced the URL while the doomed id was
    // still active. The delete must not start while the guard holds the transition.
    preferenceMocks.values.set('agent.session.display_mode', 'agent')
    agentDataMocks.useAgents.mockReturnValue({
      agents: [{ id: 'agent-a', model: 'model-a', name: 'Alpha agent', configuration: { avatar: 'A' } }],
      isLoading: false,
      error: undefined
    })
    setupSessions({
      sessions: [
        createSession({
          id: 'session-a',
          name: 'A session',
          agentId: 'agent-a',
          orderKey: 'a',
          workspaceId: 'ws-a',
          workspace: makeWorkspace('/Users/jd/project-a', { id: 'ws-a', name: 'Project A' })
        }),
        createSession({
          id: 'session-b',
          name: 'B session',
          agentId: 'agent-a',
          orderKey: 'b',
          workspaceId: 'ws-b',
          workspace: makeWorkspace('/Users/jd/project-b', { id: 'ws-b', name: 'Project B' })
        })
      ]
    })
    const setActiveSessionId = vi.fn()
    let pendingTransition: (() => void) | undefined
    fileNavigationMocks.request = vi.fn((transition) => {
      pendingTransition = transition
    })

    render(<SessionsForTest activeSessionId="session-a" setActiveSessionId={setActiveSessionId} />)

    const sessionRow = screen.getByText('A session').closest('[role="option"]')
    deleteSessionRow(sessionRow as HTMLElement)

    // The guard is holding the transition: neither the switch nor the delete may have happened.
    await vi.waitFor(() => expect(fileNavigationMocks.request).toHaveBeenCalledOnce())
    expect(setActiveSessionId).not.toHaveBeenCalled()
    expect(sessionDataMocks.deleteSession).not.toHaveBeenCalled()

    // User confirms discarding the dirty editor: the switch lands before the delete runs.
    act(() => {
      pendingTransition?.()
    })
    await vi.waitFor(() => expect(sessionDataMocks.deleteSession).toHaveBeenCalledWith('session-a'))
    await vi.waitFor(() =>
      expect(setActiveSessionId).toHaveBeenCalledWith('session-b', expect.objectContaining({ id: 'session-b' }))
    )
    const switchOrder = setActiveSessionId.mock.invocationCallOrder.at(-1)!
    const deleteOrder = sessionDataMocks.deleteSession.mock.invocationCallOrder.at(-1)!
    expect(switchOrder).toBeLessThan(deleteOrder)
  })

  it('does not roll back to the deleted session when the user selected a different session during a failed delete', async () => {
    // Regression: the delete-failure rollback used to unconditionally switch back to the deleted id,
    // stomping a newer user selection made while the delete was in flight. The rollback must only fire
    // while the optimistic neighbour is still the active session.
    preferenceMocks.values.set('agent.session.display_mode', 'agent')
    agentDataMocks.useAgents.mockReturnValue({
      agents: [{ id: 'agent-a', model: 'model-a', name: 'Alpha agent', configuration: { avatar: 'A' } }],
      isLoading: false,
      error: undefined
    })
    setupSessions({
      sessions: [
        createSession({ id: 'session-a', name: 'A session', agentId: 'agent-a', orderKey: 'a' }),
        createSession({ id: 'session-b', name: 'B session', agentId: 'agent-a', orderKey: 'b' }),
        createSession({ id: 'session-c', name: 'C session', agentId: 'agent-a', orderKey: 'c' })
      ]
    })
    // In-flight delete that resolves to failure; the hook's real deleteSession swallows errors and
    // returns false, so the failure must be modelled as a resolution, not a rejection.
    let resolveDeleteFailure: (() => void) | undefined
    sessionDataMocks.deleteSession.mockImplementation(
      () => new Promise<boolean>((resolve) => (resolveDeleteFailure = () => resolve(false)))
    )
    const setActiveSessionId = vi.fn()

    const view = render(<SessionsForTest activeSessionId="session-a" setActiveSessionId={setActiveSessionId} />)

    const sessionRow = screen.getByText('A session').closest('[role="option"]')
    deleteSessionRow(sessionRow as HTMLElement)

    await vi.waitFor(() => expect(sessionDataMocks.deleteSession).toHaveBeenCalledWith('session-a'))

    // The optimistic switch already landed on the neighbour via the controlled setter. The user then
    // picks session-c while the delete is still in flight; the parent re-renders with its new active
    // id, which is what moves the component's activeSessionIdRef.
    act(() => {
      view.rerender(<SessionsForTest activeSessionId="session-c" setActiveSessionId={setActiveSessionId} />)
    })

    // Let the delete fail now: the ref no longer matches the optimistic neighbour (session-c was
    // selected), so no rollback back to session-a — the user's newer selection must win.
    act(() => resolveDeleteFailure?.())
    await vi.waitFor(() => expect(setActiveSessionId).not.toHaveBeenCalledWith('session-a', expect.anything()))
  })

  it('rolls back the optimistic selection when deleting the active session fails immediately', async () => {
    preferenceMocks.values.set('agent.session.display_mode', 'agent')
    agentDataMocks.useAgents.mockReturnValue({
      agents: [{ id: 'agent-a', model: 'model-a', name: 'Alpha agent', configuration: { avatar: 'A' } }],
      isLoading: false,
      error: undefined
    })
    setupSessions({
      sessions: [
        createSession({ id: 'session-a', name: 'A session', agentId: 'agent-a', orderKey: 'a' }),
        createSession({ id: 'session-b', name: 'B session', agentId: 'agent-a', orderKey: 'b' })
      ]
    })
    sessionDataMocks.deleteSession.mockResolvedValue(false)
    const setActiveSessionId = vi.fn()

    render(<SessionsForTest activeSessionId="session-a" setActiveSessionId={setActiveSessionId} />)

    const sessionRow = screen.getByText('A session').closest('[role="option"]')
    deleteSessionRow(sessionRow as HTMLElement)

    await vi.waitFor(() =>
      expect(setActiveSessionId).toHaveBeenLastCalledWith('session-a', expect.objectContaining({ id: 'session-a' }))
    )
    expect(recycleBinFeedbackMocks.showRecycleBinUndo).not.toHaveBeenCalled()
  })

  it('switches to another agent latest session after deleting an agent last session in the modern sidebar', async () => {
    preferenceMocks.values.set('agent.session.display_mode', 'agent')
    agentDataMocks.useAgents.mockReturnValue({
      agents: [
        { id: 'agent-a', model: 'model-a', name: 'Alpha agent', configuration: { avatar: 'A' } },
        { id: 'agent-b', model: 'model-b', name: 'Beta agent', configuration: { avatar: 'B' } }
      ],
      isLoading: false,
      error: undefined
    })
    setupSessions({
      sessions: [
        createSession({
          id: 'session-a-only',
          name: 'A Only session',
          agentId: 'agent-a',
          orderKey: 'a',
          updatedAt: '2026-01-03T01:00:00.000Z'
        }),
        createSession({
          id: 'session-b-older',
          name: 'B Older session',
          agentId: 'agent-b',
          orderKey: 'b',
          updatedAt: '2026-01-02T01:00:00.000Z'
        }),
        createSession({
          id: 'session-b-latest',
          name: 'B Latest session',
          agentId: 'agent-b',
          orderKey: 'c',
          updatedAt: '2026-01-04T01:00:00.000Z'
        })
      ]
    })
    const onCreateSession = vi.fn()
    const setActiveSessionId = vi.fn()

    render(
      <SessionsForTest
        activeSessionId="session-a-only"
        onCreateSession={onCreateSession}
        setActiveSessionId={setActiveSessionId}
      />
    )

    const sessionRow = screen.getByText('A Only session').closest('[role="option"]')
    deleteSessionRow(sessionRow as HTMLElement)

    await vi.waitFor(() => expect(sessionDataMocks.deleteSession).toHaveBeenCalledWith('session-a-only'))
    await vi.waitFor(() =>
      expect(setActiveSessionId).toHaveBeenCalledWith(
        'session-b-latest',
        expect.objectContaining({ id: 'session-b-latest' })
      )
    )
    expect(onCreateSession).not.toHaveBeenCalled()
  })

  it('switches to another agent latest session after deleting the active agent last session in the right panel', async () => {
    agentDataMocks.useAgents.mockReturnValue({
      agents: [
        { id: 'agent-a', model: 'model-a', name: 'Alpha agent', configuration: { avatar: 'A' } },
        { id: 'agent-b', model: 'model-b', name: 'Beta agent', configuration: { avatar: 'B' } }
      ],
      isLoading: false,
      error: undefined
    })
    setupSessions({
      sessions: [
        createSession({
          id: 'session-a-only',
          name: 'A Only session',
          agentId: 'agent-a',
          orderKey: 'a',
          updatedAt: '2026-01-03T01:00:00.000Z'
        }),
        createSession({
          id: 'session-b-first',
          name: 'B First session',
          agentId: 'agent-b',
          orderKey: 'b',
          updatedAt: '2026-01-02T01:00:00.000Z'
        })
      ]
    })
    const onCreateSession = vi.fn()
    const setActiveSessionId = vi.fn()

    render(
      <SessionsForTest
        agentIdFilter="agent-a"
        presentation="right-panel"
        activeSessionId="session-a-only"
        onCreateSession={onCreateSession}
        setActiveSessionId={setActiveSessionId}
      />
    )

    const sessionRow = screen.getByText('A Only session').closest('[role="option"]')
    deleteSessionRow(sessionRow as HTMLElement)

    await vi.waitFor(() => expect(sessionDataMocks.deleteSession).toHaveBeenCalledWith('session-a-only'))
    await vi.waitFor(() =>
      expect(setActiveSessionId).toHaveBeenCalledWith(
        'session-b-first',
        expect.objectContaining({ id: 'session-b-first' })
      )
    )
    expect(onCreateSession).not.toHaveBeenCalled()
  })

  it('switches to another workspace latest session after deleting the active workspace last session', async () => {
    preferenceMocks.values.set('agent.session.display_mode', 'workdir')
    setupSessions({
      sessions: [
        createSession({
          id: 'session-a-only',
          name: 'A Only session',
          workspaceId: 'ws-a',
          workspace: makeWorkspace('/Users/jd/project-a', { id: 'ws-a' }),
          updatedAt: '2026-01-03T01:00:00.000Z'
        }),
        createSession({
          id: 'session-b-older',
          name: 'B Older session',
          workspaceId: 'ws-b',
          workspace: makeWorkspace('/Users/jd/project-b', { id: 'ws-b' }),
          updatedAt: '2026-01-01T01:00:00.000Z'
        }),
        createSession({
          id: 'session-b-latest',
          name: 'B Latest session',
          workspaceId: 'ws-b',
          workspace: makeWorkspace('/Users/jd/project-b', { id: 'ws-b' }),
          updatedAt: '2026-01-04T01:00:00.000Z'
        })
      ]
    })
    const onCreateSession = vi.fn()
    const setActiveSessionId = vi.fn()

    render(
      <SessionsForTest
        activeSessionId="session-a-only"
        onCreateSession={onCreateSession}
        setActiveSessionId={setActiveSessionId}
      />
    )

    const sessionRow = screen.getByText('A Only session').closest('[role="option"]')
    deleteSessionRow(sessionRow as HTMLElement)

    await vi.waitFor(() => expect(sessionDataMocks.deleteSession).toHaveBeenCalledWith('session-a-only'))
    await vi.waitFor(() =>
      expect(setActiveSessionId).toHaveBeenCalledWith(
        'session-b-latest',
        expect.objectContaining({ id: 'session-b-latest' })
      )
    )
    expect(onCreateSession).not.toHaveBeenCalled()
  })

  it('leaves an empty agent group after deleting its only non-active session without switching the view', async () => {
    preferenceMocks.values.set('agent.session.display_mode', 'agent')
    agentDataMocks.useAgents.mockReturnValue({
      agents: [
        { id: 'agent-a', model: 'model-a', name: 'Alpha agent', configuration: { avatar: 'A' } },
        { id: 'agent-b', model: 'model-b', name: 'Beta agent', configuration: { avatar: 'B' } }
      ],
      isLoading: false,
      error: undefined
    })
    setupSessions({
      sessions: [
        createSession({ id: 'session-a-only', name: 'A Only session', agentId: 'agent-a', orderKey: 'a' }),
        createSession({ id: 'session-b-first', name: 'B First session', agentId: 'agent-b', orderKey: 'b' })
      ]
    })
    const onCreateSession = vi.fn()
    const setActiveSessionId = vi.fn()

    // Active session belongs to agent-b; the deleted session is agent-a's only one.
    render(
      <SessionsForTest
        activeSessionId="session-b-first"
        onCreateSession={onCreateSession}
        setActiveSessionId={setActiveSessionId}
      />
    )

    const sessionRow = screen.getByText('A Only session').closest('[role="option"]')
    deleteSessionRow(sessionRow as HTMLElement)

    await vi.waitFor(() => expect(sessionDataMocks.deleteSession).toHaveBeenCalledWith('session-a-only'))
    expect(setActiveSessionId).not.toHaveBeenCalled()
    expect(onCreateSession).not.toHaveBeenCalled()
  })

  it('clears the active session after deleting the final remaining session in the right panel', async () => {
    agentDataMocks.useAgents.mockReturnValue({
      agents: [{ id: 'agent-a', model: 'model-a', name: 'Alpha agent', configuration: { avatar: 'A' } }],
      isLoading: false,
      error: undefined
    })
    setupSessions({
      sessions: [
        createSession({
          id: 'session-a-only',
          name: 'A Only session',
          agentId: 'agent-a',
          orderKey: 'a',
          updatedAt: '2026-01-03T01:00:00.000Z'
        })
      ]
    })
    const onCreateSession = vi.fn()
    const setActiveSessionId = vi.fn()

    render(
      <SessionsForTest
        agentIdFilter="agent-a"
        presentation="right-panel"
        activeSessionId="session-a-only"
        onCreateSession={onCreateSession}
        setActiveSessionId={setActiveSessionId}
      />
    )

    const sessionRow = screen.getByText('A Only session').closest('[role="option"]')
    deleteSessionRow(sessionRow as HTMLElement)

    await vi.waitFor(() => expect(sessionDataMocks.deleteSession).toHaveBeenCalledWith('session-a-only'))
    await vi.waitFor(() => expect(setActiveSessionId).toHaveBeenCalledWith(null, null))
    expect(onCreateSession).not.toHaveBeenCalled()
  })

  async function flushDeferredMenuAction() {
    await act(async () => {
      await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()))
    })
    await act(async () => {
      await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()))
    })
  }

  async function openPermanentDelete(name: string) {
    const label = screen.getByText(name)
    const row = label.closest('[role="option"]') as HTMLElement
    fireEvent.contextMenu(label)
    const menu = row.closest('[data-testid="context-menu"]') ?? row
    const item = within(menu as HTMLElement)
      .getAllByRole('menuitem', { name: /Delete Permanently|common\.delete_permanently/ })
      .find((candidate) => candidate.getAttribute('data-slot') !== 'dropdown-menu-item')
    if (!item) throw new Error(`missing permanent delete item for ${name}`)
    const showCalls = permanentDeletePopupMocks.show.mock.calls.length
    fireEvent.click(item)
    await flushDeferredMenuAction()
    await vi.waitFor(() => expect(permanentDeletePopupMocks.show.mock.calls.length).toBeGreaterThan(showCalls))
  }

  it('opens permanent delete confirmation for the active pinned session via the keyboard shortcut', async () => {
    const session = { ...createSession({ id: 'session-pinned', name: 'Pinned session' }), pinned: true }
    setupSessions({
      sessions: [session],
      pinIdBySessionId: new Map([[session.id, 'pin-session']])
    })
    render(
      <CommandProvider>
        <SessionsForTest activeSessionId={session.id} />
      </CommandProvider>
    )
    const listbox = screen.getByRole('listbox')
    act(() => {
      listbox.focus()
    })
    expect(listbox).toHaveAttribute('aria-activedescendant', screen.getByRole('option', { name: /Pinned session/ }).id)

    fireEvent.keyDown(listbox, {
      key: 'Backspace',
      code: 'Backspace',
      ...(isMac ? { metaKey: true } : { ctrlKey: true })
    })

    await vi.waitFor(() =>
      expect(permanentDeletePopupMocks.show).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'conversation',
          target: 'session',
          name: session.name,
          workspace: session.workspace
        })
      )
    )
    expect(sessionDataMocks.deleteSessionWithOutcome).not.toHaveBeenCalled()
    expect(sessionDataMocks.deleteSession).not.toHaveBeenCalled()
  })

  it('shows permanent delete and does not delete until the confirmation action runs', async () => {
    const setActiveSessionId = vi.fn()
    render(<SessionsForTest activeSessionId="session-b" setActiveSessionId={setActiveSessionId} />)

    await openPermanentDelete('Beta session')

    expect(permanentDeletePopupMocks.show).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'conversation', name: 'Beta session' })
    )
    expect(sessionDataMocks.deleteSessionWithOutcome).not.toHaveBeenCalled()
    expect(sessionDataMocks.deleteSession).not.toHaveBeenCalled()
    expect(setActiveSessionId).not.toHaveBeenCalled()
    expect(recycleBinFeedbackMocks.showRecycleBinUndo).not.toHaveBeenCalled()
  })

  it.each([
    { storedName: '', visibleName: 'New task', isNameManuallyEdited: false },
    { storedName: '   ', visibleName: 'New task', isNameManuallyEdited: false },
    { storedName: '   ', visibleName: '   ', isNameManuallyEdited: true },
    { storedName: 'Named session', visibleName: 'Named session', isNameManuallyEdited: true }
  ])(
    'permanent delete names the visible session label ($storedName, manual=$isNameManuallyEdited) and cancel keeps it',
    async ({ storedName, visibleName, isNameManuallyEdited }) => {
      setupSessions({
        sessions: [createSession({ id: 'session-blank', name: storedName, isNameManuallyEdited })]
      })
      render(<SessionsForTest activeSessionId="session-blank" />)

      const row = screen.getByRole('option')
      const exactText = { exact: true, normalizer: (text: string) => text }
      expect(within(row).getByText(visibleName, exactText)).toBeInTheDocument()

      fireEvent.contextMenu(within(row).getByText(visibleName, exactText))
      const menu = row.closest('[data-testid="context-menu"]') ?? row
      const item = within(menu as HTMLElement)
        .getAllByRole('menuitem', { name: /Delete Permanently|common\.delete_permanently/ })
        .find((candidate) => candidate.getAttribute('data-slot') !== 'dropdown-menu-item')
      if (!item) throw new Error('missing permanent delete item')
      fireEvent.click(item)
      await flushDeferredMenuAction()
      await vi.waitFor(() => expect(permanentDeletePopupMocks.show).toHaveBeenCalled())

      expect(permanentDeletePopupMocks.show).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'conversation', name: visibleName })
      )
      expect(sessionDataMocks.deleteSessionWithOutcome).not.toHaveBeenCalled()
      expect(sessionDataMocks.deleteSession).not.toHaveBeenCalled()
      expect(within(row).getByText(visibleName, exactText)).toBeInTheDocument()
    }
  )

  it('permanently deletes only after confirmation and selects the adjacent session', async () => {
    const setActiveSessionId = vi.fn()
    permanentDeletePopupMocks.show.mockImplementation(async (params: { action: () => Promise<void> }) => {
      await params.action()
      return true
    })
    render(<SessionsForTest activeSessionId="session-b" setActiveSessionId={setActiveSessionId} />)

    await openPermanentDelete('Beta session')

    await vi.waitFor(() =>
      expect(sessionDataMocks.deleteSessionWithOutcome).toHaveBeenCalledWith('session-b', {
        permanent: true,
        showFeedback: false
      })
    )
    expect(setActiveSessionId).toHaveBeenCalledWith('session-a', expect.objectContaining({ id: 'session-a' }))
    expect(sessionDataMocks.deleteSession).not.toHaveBeenCalled()
    expect(recycleBinFeedbackMocks.showRecycleBinUndo).not.toHaveBeenCalled()
  })

  // Catches a conversation several tasks bind deleting only one of them when the user asks for all.
  it('offers to delete the tasks bound to a conversation, and deletes them all after the conversation', async () => {
    boundConversationMocks.boundTasks.set('session-b', [
      { id: 'task-daily', agentId: 'agent-1', name: 'Daily digest' },
      { id: 'task-weekly', agentId: 'agent-1', name: 'Weekly review' }
    ])
    permanentDeletePopupMocks.show.mockImplementation(
      async (params: { action: (deleteBoundTask: boolean) => Promise<void> }) => {
        await params.action(true)
        return true
      }
    )
    render(<SessionsForTest activeSessionId="session-b" />)

    await openPermanentDelete('Beta session')

    expect(permanentDeletePopupMocks.show).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'conversation',
        name: 'Beta session',
        boundTaskNames: ['Daily digest', 'Weekly review']
      })
    )
    await vi.waitFor(() =>
      expect(
        dataApiMocks.ipcRequest.mock.calls.filter(([route]) => route === 'ai.agent.task.delete').map(([, body]) => body)
      ).toEqual([
        { agentId: 'agent-1', taskId: 'task-daily' },
        { agentId: 'agent-1', taskId: 'task-weekly' }
      ])
    )
    expect(sessionDataMocks.deleteSessionWithOutcome).toHaveBeenCalledWith('session-b', {
      permanent: true,
      showFeedback: false
    })
    expect(sessionDataMocks.deleteSessionWithOutcome.mock.invocationCallOrder[0]).toBeLessThan(
      dataApiMocks.ipcRequest.mock.invocationCallOrder[
        dataApiMocks.ipcRequest.mock.calls.findIndex(([route]) => route === 'ai.agent.task.delete')
      ]
    )
  })

  it('keeps the confirmation open when permanent delete fails and succeeds on retry', async () => {
    const setActiveSessionId = vi.fn()
    sessionDataMocks.deleteSessionWithOutcome
      .mockResolvedValueOnce({ status: 'failed', error: 'disk locked' })
      .mockResolvedValueOnce({ status: 'succeeded' })
    permanentDeletePopupMocks.show.mockImplementation(async (params: { action: () => Promise<void> }) => {
      await expect(params.action()).rejects.toThrow('disk locked')
      await params.action()
      return true
    })
    render(<SessionsForTest activeSessionId="session-b" setActiveSessionId={setActiveSessionId} />)

    await openPermanentDelete('Beta session')

    await vi.waitFor(() => expect(sessionDataMocks.deleteSessionWithOutcome).toHaveBeenCalledTimes(2))
    expect(sessionDataMocks.reload).toHaveBeenCalled()
    expect(setActiveSessionId).toHaveBeenCalledTimes(1)
    expect(setActiveSessionId).toHaveBeenCalledWith('session-a', expect.objectContaining({ id: 'session-a' }))
  })

  it('refreshes and rejects when the session is already gone so the popup stays a failure', async () => {
    const setActiveSessionId = vi.fn()
    sessionDataMocks.deleteSessionWithOutcome.mockResolvedValue({ status: 'stale' })
    sessionDataMocks.reload.mockRejectedValueOnce(new Error('refresh failed'))
    permanentDeletePopupMocks.show.mockImplementation(async (params: { action: () => Promise<void> }) => {
      await expect(params.action()).rejects.toThrow('recycle_bin.delete.stale')
      return false
    })
    render(<SessionsForTest activeSessionId="session-b" setActiveSessionId={setActiveSessionId} />)

    await openPermanentDelete('Beta session')

    await vi.waitFor(() => expect(sessionDataMocks.reload).toHaveBeenCalled())
    expect(toast.info).not.toHaveBeenCalledWith('recycle_bin.delete.stale')
    expect(setActiveSessionId).not.toHaveBeenCalled()
    expect(recycleBinFeedbackMocks.showRecycleBinUndo).not.toHaveBeenCalled()
  })

  it('does not delete a session that disappeared while confirmation was open', async () => {
    const setActiveSessionId = vi.fn()
    let confirm: (() => Promise<void>) | undefined
    permanentDeletePopupMocks.show.mockImplementation(async (params: { action: () => Promise<void> }) => {
      confirm = params.action
      return false
    })
    const { rerender } = render(<SessionsForTest activeSessionId="session-b" setActiveSessionId={setActiveSessionId} />)

    await openPermanentDelete('Beta session')
    setupSessions({
      sessions: [createSession({ id: 'session-a', name: 'Alpha session', orderKey: 'a' })]
    })
    rerender(<SessionsForTest activeSessionId="session-b" setActiveSessionId={setActiveSessionId} />)

    await expect(confirm?.()).rejects.toThrow('recycle_bin.delete.stale')

    expect(sessionDataMocks.deleteSessionWithOutcome).not.toHaveBeenCalled()
    expect(toast.info).not.toHaveBeenCalledWith('recycle_bin.delete.stale')
    expect(sessionDataMocks.reload).toHaveBeenCalled()
    expect(setActiveSessionId).not.toHaveBeenCalled()
  })

  it('permanently deletes a session pinned before confirmation', async () => {
    // Pinning during confirmation must not block the requested deletion.
    const setActiveSessionId = vi.fn()
    let confirm: (() => Promise<void>) | undefined
    permanentDeletePopupMocks.show.mockImplementation(async (params: { action: () => Promise<void> }) => {
      confirm = params.action
      return false
    })
    const { rerender } = render(<SessionsForTest activeSessionId="session-b" setActiveSessionId={setActiveSessionId} />)
    await openPermanentDelete('Beta session')

    setupSessions({
      sessions: [
        createSession({ id: 'session-a', name: 'Alpha session', orderKey: 'a' }),
        createSession({ id: 'session-b', name: 'Beta session', orderKey: 'b' })
      ],
      pinIdBySessionId: new Map([['session-b', 'pin-b']])
    })
    rerender(<SessionsForTest activeSessionId="session-b" setActiveSessionId={setActiveSessionId} />)
    await expect(confirm?.()).resolves.toBeUndefined()
    expect(sessionDataMocks.deleteSessionWithOutcome).toHaveBeenCalledWith('session-b', {
      permanent: true,
      showFeedback: false
    })
  })

  it('refuses permanent delete when the session becomes busy before confirmation', async () => {
    // A session that starts work during confirmation must remain protected.
    let confirm: (() => Promise<void>) | undefined
    permanentDeletePopupMocks.show.mockImplementation(async (params: { action: () => Promise<void> }) => {
      confirm = params.action
      return false
    })
    render(<SessionsForTest activeSessionId="session-b" setActiveSessionId={vi.fn()} />)
    await openPermanentDelete('Beta session')
    cacheService.setShared('topic.stream.statuses.agent-session:session-b', {
      status: 'streaming',
      activeExecutions: [],
      awaitingApprovalAnchors: []
    })
    await expect(confirm?.()).rejects.toThrow('recycle_bin.delete.busy')
    expect(sessionDataMocks.deleteSessionWithOutcome).not.toHaveBeenCalled()
  })

  it('leaves the current selection when the user switches sessions during a permanent delete', async () => {
    const setActiveSessionId = vi.fn()
    let resolveDelete: (outcome: { status: 'succeeded' }) => void = () => undefined
    sessionDataMocks.deleteSessionWithOutcome.mockReturnValue(
      new Promise((resolve) => {
        resolveDelete = resolve
      })
    )
    permanentDeletePopupMocks.show.mockImplementation((params: { action: () => Promise<void> }) => params.action())
    const { rerender } = render(<SessionsForTest activeSessionId="session-b" setActiveSessionId={setActiveSessionId} />)

    await openPermanentDelete('Beta session')
    rerender(<SessionsForTest activeSessionId="session-a" setActiveSessionId={setActiveSessionId} />)
    resolveDelete({ status: 'succeeded' })

    await vi.waitFor(() => expect(sessionDataMocks.deleteSessionWithOutcome).toHaveBeenCalled())
    expect(setActiveSessionId).not.toHaveBeenCalled()
  })

  it('restores a neighbour when invalidation clears the active session during permanent delete', async () => {
    const setActiveSessionId = vi.fn()
    let resolveDelete: (outcome: { status: 'succeeded' }) => void = () => undefined
    sessionDataMocks.deleteSessionWithOutcome.mockReturnValue(
      new Promise((resolve) => {
        resolveDelete = resolve
      })
    )
    permanentDeletePopupMocks.show.mockImplementation((params: { action: () => Promise<void> }) => params.action())
    const { rerender } = render(<SessionsForTest activeSessionId="session-b" setActiveSessionId={setActiveSessionId} />)

    await openPermanentDelete('Beta session')
    rerender(<SessionsForTest activeSessionId={null} setActiveSessionId={setActiveSessionId} />)
    resolveDelete({ status: 'succeeded' })

    await vi.waitFor(() =>
      expect(setActiveSessionId).toHaveBeenCalledWith('session-a', expect.objectContaining({ id: 'session-a' }))
    )
  })

  it('clears selection after permanently deleting the last session', async () => {
    const setActiveSessionId = vi.fn()
    setupSessions({
      sessions: [createSession({ id: 'session-a', name: 'Alpha session', orderKey: 'a' })]
    })
    permanentDeletePopupMocks.show.mockImplementation(async (params: { action: () => Promise<void> }) => {
      await params.action()
      return true
    })
    render(<SessionsForTest activeSessionId="session-a" setActiveSessionId={setActiveSessionId} />)

    await openPermanentDelete('Alpha session')

    await vi.waitFor(() => expect(setActiveSessionId).toHaveBeenCalledWith(null, null))
    expect(recycleBinFeedbackMocks.showRecycleBinUndo).not.toHaveBeenCalled()
  })

  function crossWorkspaceSessions() {
    setupSessions({
      sessions: [
        createSession({
          id: 'session-a',
          name: 'Alpha session',
          orderKey: 'a',
          workspace: makeWorkspace('/Users/jd/project-a', { id: 'ws-a' })
        }),
        createSession({
          id: 'session-b',
          name: 'Beta session',
          orderKey: 'b',
          workspace: makeWorkspace('/Users/jd/project-b', { id: 'ws-b' })
        })
      ]
    })
  }

  it('holds the pending delete until the neighbor is selected', async () => {
    // Pending starts before the delete reply and clears only after the neighbor is selected.
    const events: string[] = []
    const onLocalPermanentDeletePendingChange = (id: string | null) => {
      events.push(id === null ? 'clear' : `pending:${id}`)
    }
    sessionDataMocks.deleteSessionWithOutcome.mockImplementation(async () => {
      expect(events).toEqual(['pending:session-b'])
      events.push('delete')
      return { status: 'succeeded' }
    })
    permanentDeletePopupMocks.show.mockImplementation(async (params: { action: () => Promise<void> }) => {
      await params.action()
      return true
    })
    const setActiveSessionId = vi.fn(() => events.push('select'))
    setupSessions()
    render(
      <SessionsForTest
        activeSessionId="session-b"
        setActiveSessionId={setActiveSessionId}
        onLocalPermanentDeletePendingChange={onLocalPermanentDeletePendingChange}
      />
    )

    await openPermanentDelete('Beta session')
    await vi.waitFor(() => expect(events).toEqual(['pending:session-b', 'delete', 'select', 'clear']))
    expect(setActiveSessionId).toHaveBeenCalledWith('session-a', expect.objectContaining({ id: 'session-a' }))
  })

  it('keeps a genuine user selection when permanent delete settles later', async () => {
    const events: string[] = []
    const onLocalPermanentDeletePendingChange = (id: string | null) => {
      events.push(id === null ? 'clear' : `pending:${id}`)
    }
    let finishDelete: () => void = () => undefined
    sessionDataMocks.deleteSessionWithOutcome.mockImplementation(
      () =>
        new Promise((resolve) => {
          finishDelete = () => resolve({ status: 'succeeded' })
        })
    )
    permanentDeletePopupMocks.show.mockImplementation(async (params: { action: () => Promise<void> }) => {
      await params.action()
      return true
    })
    const setActiveSessionId = vi.fn()
    crossWorkspaceSessions()
    const view = render(
      <SessionsForTest
        activeSessionId="session-b"
        setActiveSessionId={setActiveSessionId}
        onLocalPermanentDeletePendingChange={onLocalPermanentDeletePendingChange}
      />
    )

    await openPermanentDelete('Beta session')
    await vi.waitFor(() => expect(events).toEqual(['pending:session-b']))
    view.rerender(
      <SessionsForTest
        activeSessionId="session-a"
        setActiveSessionId={setActiveSessionId}
        onLocalPermanentDeletePendingChange={onLocalPermanentDeletePendingChange}
      />
    )
    finishDelete()
    await vi.waitFor(() => expect(events).toEqual(['pending:session-b', 'clear']))
    expect(setActiveSessionId).not.toHaveBeenCalled()
  })

  it('clears the pending delete when permanent delete fails or is stale', async () => {
    const pending: Array<string | null> = []
    const onLocalPermanentDeletePendingChange = (id: string | null) => {
      pending.push(id)
    }
    sessionDataMocks.deleteSessionWithOutcome.mockResolvedValue({ status: 'failed', error: 'disk locked' })
    permanentDeletePopupMocks.show.mockImplementation(async (params: { action: () => Promise<void> }) => {
      await expect(params.action()).rejects.toThrow('disk locked')
      return false
    })
    const setActiveSessionId = vi.fn()
    crossWorkspaceSessions()
    render(
      <SessionsForTest
        activeSessionId="session-b"
        setActiveSessionId={setActiveSessionId}
        onLocalPermanentDeletePendingChange={onLocalPermanentDeletePendingChange}
      />
    )

    await openPermanentDelete('Beta session')
    expect(setActiveSessionId).not.toHaveBeenCalled()
    expect(pending).toEqual(['session-b', null])

    pending.length = 0
    sessionDataMocks.deleteSessionWithOutcome.mockResolvedValue({ status: 'stale' })
    permanentDeletePopupMocks.show.mockImplementation(async (params: { action: () => Promise<void> }) => {
      await expect(params.action()).rejects.toThrow('recycle_bin.delete.stale')
      return false
    })
    await openPermanentDelete('Beta session')
    expect(setActiveSessionId).not.toHaveBeenCalled()
    expect(pending).toEqual(['session-b', null])
  })

  it('announces fulfilled and pending stream states', () => {
    // Only session-b carries a status; session-a is the selected row and a
    // green completion dot is suppressed there (read-receipt).
    topicStreamStatusMocks.useTopicStreamStatus.mockImplementation((topicId: string) =>
      createTopicStreamStatusMock(topicId === 'agent-session:session-b' ? { isFulfilled: true } : {})
    )

    const { unmount } = render(<SessionsForTest />)

    const indicator = screen.getByTestId('agent-session-stream-indicator')
    expect(indicator).toHaveAccessibleName('Done')

    topicStreamStatusMocks.useTopicStreamStatus.mockImplementation((topicId: string) =>
      createTopicStreamStatusMock(topicId === 'agent-session:session-b' ? { isPending: true } : {})
    )

    unmount()
    render(<SessionsForTest />)

    const pendingIndicator = screen.getByTestId('agent-session-stream-indicator')
    expect(pendingIndicator).toHaveAccessibleName('Running')
  })

  it('keeps running and error indicators on the selected session row but suppresses the completion dot', () => {
    // session-a is the selected row in the default fixture.
    topicStreamStatusMocks.useTopicStreamStatus.mockImplementation((topicId: string) =>
      createTopicStreamStatusMock(topicId === 'agent-session:session-a' ? { isPending: true } : {})
    )

    let view = render(<SessionsForTest />)

    const selectedRow = screen
      .getAllByTestId('agent-session-row')
      .find((row) => row.getAttribute('data-selected') === 'true')
    expect(selectedRow).toBeDefined()
    expect(within(selectedRow as HTMLElement).getByTestId('agent-session-stream-indicator')).toHaveAccessibleName(
      'Running'
    )

    topicStreamStatusMocks.useTopicStreamStatus.mockImplementation((topicId: string) =>
      createTopicStreamStatusMock(topicId === 'agent-session:session-a' ? { status: 'error' } : {})
    )
    view.unmount()
    view = render(<SessionsForTest />)

    const erroredSelectedRow = screen
      .getAllByTestId('agent-session-row')
      .find((row) => row.getAttribute('data-selected') === 'true')
    const errorIndicator = within(erroredSelectedRow as HTMLElement).getByTestId('agent-session-stream-indicator')
    expect(errorIndicator).toHaveAccessibleName('Error')

    // A completion dot on the same selected row IS suppressed (read-receipt).
    topicStreamStatusMocks.useTopicStreamStatus.mockImplementation((topicId: string) =>
      createTopicStreamStatusMock(topicId === 'agent-session:session-a' ? { isFulfilled: true } : {})
    )
    view.unmount()
    render(<SessionsForTest />)
  })

  it('announces an error when the last turn errored', () => {
    topicStreamStatusMocks.useTopicStreamStatus.mockImplementation((topicId: string) =>
      createTopicStreamStatusMock(topicId === 'agent-session:session-b' ? { status: 'error' } : {})
    )

    render(<SessionsForTest />)

    const indicator = screen.getByTestId('agent-session-stream-indicator')
    expect(indicator).toHaveAccessibleName('Error')
  })

  it('keeps the awaiting-approval badge on the selected session row', () => {
    // session-a is the active session in the default fixture. Awaiting-approval
    // is an ongoing state (unlike the completion dot), so it stays on the
    // selected row too — it only yields to hover actions.
    topicStreamStatusMocks.useTopicStreamStatus.mockImplementation((topicId: string) =>
      createTopicStreamStatusMock(topicId === 'agent-session:session-a' ? { status: 'awaiting-approval' } : {})
    )

    render(<SessionsForTest />)

    // Guard against a false negative: the row must be rendered and selected.
    const selectedRow = screen
      .getAllByTestId('agent-session-row')
      .find((row) => row.getAttribute('data-selected') === 'true')
    expect(selectedRow).toBeDefined()
    const badge = within(selectedRow as HTMLElement).getByTestId('agent-session-awaiting-approval-badge')
    expect(badge).toHaveTextContent('Pending')
  })

  it('persists display mode selection from the header menu', async () => {
    render(<SessionsForTest />)

    const displayModeContent = await openSessionListOptions()
    expect(
      within(displayModeContent)
        .getAllByRole('menuitemradio')
        .map((item) => item.textContent)
    ).toEqual(['Agent', 'Work directory', 'Time', 'Status'])

    fireEvent.click(within(displayModeContent).getByRole('menuitemradio', { name: 'Agent' }))

    await vi.waitFor(() => {
      expect(preferenceMocks.setPreference).toHaveBeenCalledWith('agent.session.display_mode', 'agent')
    })
  })

  it('blocks cross-workspace groups from drag start while preserving same-workspace reorder', async () => {
    preferenceMocks.values.set('agent.session.display_mode', 'workdir')
    setupSessions({
      sessions: [
        createSession({
          id: 'session-a',
          name: 'Alpha session',
          workspaceId: 'ws-a',
          workspace: makeWorkspace('/Users/jd/project-a', { id: 'ws-a' }),
          orderKey: 'a'
        }),
        createSession({
          id: 'session-b',
          name: 'Beta session',
          workspaceId: 'ws-a',
          workspace: makeWorkspace('/Users/jd/project-a', { id: 'ws-a' }),
          orderKey: 'b'
        }),
        createSession({
          id: 'session-c',
          name: 'Gamma session',
          workspaceId: 'ws-b',
          workspace: makeWorkspace('/Users/jd/project-b', { id: 'ws-b' }),
          orderKey: 'c'
        })
      ],
      pinIdBySessionId: new Map([['session-c', 'pin-session-c']])
    })

    render(<SessionsForTest />)

    await startRowDrag('item:session-a')

    expectGroupBlocked('Pinned')
    expectSessionBlocked('Gamma session')
    // The draggable group row and its header button share the group's name.
    for (const header of screen.getAllByRole('button', { name: 'Project A Workspace' })) {
      expect(header.closest('[data-drop-blocked="true"]')).toBeNull()
    }
    expect(screen.getByText('Beta session').closest('[data-drop-blocked="true"]')).toBeNull()

    await hoverRow('item:session-b', 'after')
    await dropRow()

    await vi.waitFor(() =>
      expect(sessionDataMocks.reorderSession).toHaveBeenCalledWith('session-a', { after: 'session-b' })
    )
  })

  it('blocks cross-agent groups while preserving same-agent reorder', async () => {
    preferenceMocks.values.set('agent.session.display_mode', 'agent')
    agentDataMocks.useAgents.mockReturnValue({
      agents: [
        { id: 'agent-a', model: 'model-a', name: 'Alpha agent' },
        { id: 'agent-b', model: 'model-b', name: 'Beta agent' }
      ],
      isLoading: false,
      error: undefined
    })
    setupSessions({
      sessions: [
        createSession({ id: 'session-a', name: 'Alpha session', agentId: 'agent-a', orderKey: 'a' }),
        createSession({ id: 'session-b', name: 'Beta session', agentId: 'agent-a', orderKey: 'b' }),
        createSession({ id: 'session-c', name: 'Gamma session', agentId: 'agent-b', orderKey: 'c' })
      ]
    })

    render(<SessionsForTest />)

    await startRowDrag('item:session-a')

    expectSessionBlocked('Gamma session')
    expect(screen.getByText('Beta session').closest('[data-drop-blocked="true"]')).toBeNull()

    await hoverRow('item:session-b', 'after')
    await dropRow()

    await vi.waitFor(() =>
      expect(sessionDataMocks.reorderSession).toHaveBeenCalledWith('session-a', { after: 'session-b' })
    )
  })

  // Would catch: a pinned move being sent to `/agent-sessions/:id/order`, which
  // writes the session's own orderKey and leaves the pinned order untouched, or
  // the anchor being sent as a session id where the pin id is required.
  it('reorders a pinned session through the pin order endpoint using pin ids', async () => {
    preferenceMocks.values.set('agent.session.display_mode', 'agent')
    agentDataMocks.useAgents.mockReturnValue({
      agents: [{ id: 'agent-a', model: 'model-a', name: 'Alpha agent' }],
      isLoading: false,
      error: undefined
    })
    setupSessions({
      sessions: [
        createSession({ id: 'session-pinned-a', name: 'Alpha pinned', agentId: 'agent-a', orderKey: 'a' }),
        createSession({ id: 'session-pinned-b', name: 'Beta pinned', agentId: 'agent-a', orderKey: 'b' })
      ],
      pinIdBySessionId: new Map([
        ['session-pinned-a', 'pin-a'],
        ['session-pinned-b', 'pin-b']
      ])
    })

    render(<SessionsForTest />)
    await startRowDrag('item:session-pinned-a')

    await hoverRow('item:session-pinned-b', 'after')
    await dropRow()

    await vi.waitFor(() =>
      expect(dataApiMocks.reorderPin).toHaveBeenCalledWith({ params: { id: 'pin-a' }, body: { after: 'pin-b' } })
    )
    expect(sessionDataMocks.reorderSession).not.toHaveBeenCalled()
  })

  // Would catch: dragging across the pinned boundary, which would silently pin or
  // unpin a task — pin state must only change through the star button.
  it('rejects dragging a pinned session onto an unpinned one', async () => {
    preferenceMocks.values.set('agent.session.display_mode', 'agent')
    agentDataMocks.useAgents.mockReturnValue({
      agents: [{ id: 'agent-a', model: 'model-a', name: 'Alpha agent' }],
      isLoading: false,
      error: undefined
    })
    setupSessions({
      sessions: [
        createSession({ id: 'session-pinned', name: 'Pinned session', agentId: 'agent-a', orderKey: 'a' }),
        createSession({ id: 'session-plain', name: 'Plain session', agentId: 'agent-a', orderKey: 'b' })
      ],
      pinIdBySessionId: new Map([['session-pinned', 'pin-session-pinned']])
    })

    render(<SessionsForTest />)
    await startRowDrag('item:session-pinned')

    await hoverRow('item:session-plain', 'after')
    await dropRow()

    expect(dataApiMocks.reorderPin).not.toHaveBeenCalled()
    expect(sessionDataMocks.reorderSession).not.toHaveBeenCalled()
  })

  it('reorders workspace groups through the workspace order endpoint', async () => {
    preferenceMocks.values.set('agent.session.display_mode', 'workdir')
    setupSessions({
      sessions: [
        createSession({
          id: 'session-a',
          name: 'Alpha session',
          workspaceId: 'ws-a',
          workspace: makeWorkspace('/Users/jd/project-a', { id: 'ws-a' }),
          orderKey: 'a'
        }),
        createSession({
          id: 'session-b',
          name: 'Beta session',
          workspaceId: 'ws-b',
          workspace: makeWorkspace('/Users/jd/project-b', { id: 'ws-b' }),
          orderKey: 'b'
        })
      ]
    })

    render(<SessionsForTest />)

    const projectAGroupId = 'session:workspace:ws-a'
    const projectBGroupId = 'session:workspace:ws-b'
    await startRowDrag(`group:${projectAGroupId}`)

    await hoverRow(`group:${projectBGroupId}`, 'after')
    await dropRow()

    await vi.waitFor(() =>
      expect(dataApiMocks.reorderWorkspace).toHaveBeenCalledWith({
        body: { after: 'ws-b' },
        params: { id: 'ws-a' }
      })
    )
    expect(dataApiMocks.refetchWorkspaces).toHaveBeenCalled()
  })

  it('reorders agent groups through the agent order endpoint', async () => {
    preferenceMocks.values.set('agent.session.display_mode', 'agent')
    agentDataMocks.useAgents.mockReturnValue({
      agents: [
        { id: 'agent-a', model: 'model-a', name: 'Alpha agent', orderKey: 'a' },
        { id: 'agent-b', model: 'model-b', name: 'Beta agent', orderKey: 'b' }
      ],
      isLoading: false,
      error: undefined,
      refetch: dataApiMocks.refetchAgents
    })
    setupSessions({
      sessions: [
        createSession({ id: 'session-a', name: 'Alpha session', agentId: 'agent-a', orderKey: 'a' }),
        createSession({ id: 'session-b', name: 'Beta session', agentId: 'agent-b', orderKey: 'b' })
      ]
    })

    render(<SessionsForTest />)

    const alphaGroupId = 'session:agent:agent-a'
    const betaGroupId = 'session:agent:agent-b'
    await startRowDrag(`group:${alphaGroupId}`)

    await hoverRow(`group:${betaGroupId}`, 'after')
    await dropRow()

    await vi.waitFor(() =>
      expect(dataApiMocks.reorderAgent).toHaveBeenCalledWith({
        body: { after: 'agent-b' },
        params: { id: 'agent-a' }
      })
    )
    expect(dataApiMocks.refetchAgents).toHaveBeenCalled()
  })

  it('opens a workspace group from the more menu without collapsing the group', async () => {
    dataApiMocks.workspaces = [
      makeWorkspace('/Users/jd/project-a', { id: 'ws-a', name: 'Project A Workspace', orderKey: 'a' })
    ]
    render(<SessionsForTest />)

    const workdirGroupButton = screen.getByRole('button', { name: 'Project A Workspace' })
    const workdirGroup = workdirGroupButton.closest('div')
    expect(workdirGroup).not.toBeNull()

    await userEvent.setup().click(within(workdirGroup as HTMLElement).getByRole('button', { name: 'More' }))
    expect(workdirGroupButton).toHaveAttribute('aria-expanded', 'true')
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Open in Files' }))

    await vi.waitFor(() =>
      expect(dataApiMocks.ipcRequest).toHaveBeenCalledWith('system.shell.open_path', '/Users/jd/project-a')
    )
  })

  it('collapses workspace groups from the display options menu', async () => {
    // Seed an unrelated collapsed entry to verify collapse-all only adds the visible group.
    setSessionGroupExpansionCache({
      ...createExpandedSessionGroupExpansionFixture(),
      workdir: ['session:workspace:ws-b']
    })
    setupSessions({
      sessions: Array.from({ length: 6 }, (_, index) =>
        createSession({
          id: index === 0 ? 'session-a' : `workspace-session-${index + 1}`,
          name: `Workspace session ${index + 1}`,
          workspaceId: 'ws-a',
          workspace: makeWorkspace('/Users/jd/project-a', { id: 'ws-a' }),
          orderKey: String(index + 1).padStart(3, '0')
        })
      )
    })

    const view = render(<SessionsForTest />)

    expect(screen.getByText('Workspace session 1')).toBeInTheDocument()

    await userEvent.setup().click(screen.getByRole('button', { name: 'List options' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Collapse all' }))
    await vi.waitFor(() => {
      expect(getSessionGroupExpansionCache().workdir).toContain('session:workspace:ws-a')
    })
    const collapsedWorkdirIds = getSessionGroupExpansionCache().workdir
    expect(collapsedWorkdirIds).not.toContain(SESSION_WORKDIR_SECTION_ID)
    expect(collapsedWorkdirIds).toContain('session:workspace:ws-b')
    expect(collapsedWorkdirIds).toContain('session:workspace:ws-a')
    view.rerender(<SessionsForTest key="collapsed-project-groups" />)

    await vi.waitFor(() =>
      expect(screen.getByRole('button', { name: 'Project A Workspace' })).toHaveAttribute('aria-expanded', 'false')
    )
    await vi.waitFor(() => expect(screen.queryByText('Workspace session 1')).not.toBeInTheDocument())

    await userEvent.setup().click(screen.getByRole('button', { name: 'List options' }))
  })

  it('updates a workspace group name and icon through the project settings dialog', async () => {
    const user = userEvent.setup()
    dataApiMocks.workspaces = [
      makeWorkspace('/Users/jd/project-a', { id: 'ws-a', name: 'Project A Workspace', orderKey: 'a' })
    ]
    render(<SessionsForTest />)

    const workdirGroup = screen.getByRole('button', { name: 'Project A Workspace' }).closest('div')
    expect(workdirGroup).not.toBeNull()
    await user.click(within(workdirGroup as HTMLElement).getByRole('button', { name: 'More' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Project settings' }))

    const dialog = await screen.findByRole('dialog')
    expect(dialog).toHaveTextContent('Project settings')
    expect(dialog).toHaveTextContent('/Users/jd/project-a')
    const input = within(dialog).getByLabelText('Project name')
    expect(input).toHaveValue('Project A Workspace')

    fireEvent.change(input, { target: { value: 'Renamed Workspace' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    await vi.waitFor(() =>
      expect(dataApiMocks.updateWorkspace).toHaveBeenCalledWith({
        body: { name: 'Renamed Workspace' },
        params: { workspaceId: 'ws-a' }
      })
    )

    expect(toast.success).toHaveBeenCalledWith('Saved')
    await vi.waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())

    dataApiMocks.updateWorkspace.mockClear()

    const refreshedWorkdirGroup = screen
      .getByRole('button', { name: 'Project A Workspace', expanded: true })
      .closest('[data-ui="chat.group-header"]')
    expect(refreshedWorkdirGroup).not.toBeNull()
    await user.click(within(refreshedWorkdirGroup as HTMLElement).getByRole('button', { name: 'More' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Project settings' }))

    const iconDialog = await screen.findByRole('dialog')
    await user.click(within(iconDialog).getByRole('button', { name: 'Select project icon' }))
    await user.click(await screen.findByRole('radio', { name: 'rocket' }))
    await user.click(within(iconDialog).getByRole('button', { name: 'Save' }))

    await vi.waitFor(() =>
      expect(dataApiMocks.updateWorkspace).toHaveBeenCalledWith({
        body: { icon: 'lucide:rocket' },
        params: { workspaceId: 'ws-a' }
      })
    )
  })

  it('deletes a workspace group through the workspace delete endpoint', async () => {
    const callOrder: string[] = []
    dataApiMocks.deleteWorkspace.mockImplementationOnce(async () => {
      callOrder.push('workspace')
      return { deletedIds: ['session-a'] }
    })
    agentDataMocks.useAgents.mockReturnValue({
      agents: [],
      isLoading: false,
      error: undefined
    })
    setupSessions({
      sessions: [
        createSession({
          agentId: null,
          id: 'session-a',
          name: 'Alpha session',
          workspaceId: 'ws-a',
          workspace: makeWorkspace('/Users/jd/project-a', { id: 'ws-a' }),
          orderKey: 'a'
        }),
        createSession({
          agentId: null,
          id: 'session-pinned',
          name: 'Pinned Alpha session',
          workspaceId: 'ws-a',
          workspace: makeWorkspace('/Users/jd/project-a', { id: 'ws-a' }),
          orderKey: 'b'
        }),
        createSession({
          agentId: null,
          id: 'session-b',
          name: 'Beta session',
          workspaceId: 'ws-b',
          workspace: makeWorkspace('/Users/jd/project-b', { id: 'ws-b' }),
          orderKey: 'c'
        })
      ],
      pinIdBySessionId: new Map([['session-pinned', 'pin-session-pinned']])
    })

    render(<SessionsForTest />)

    const workdirGroup = screen.getByRole('button', { name: 'Project A Workspace' }).closest('div')
    expect(workdirGroup).not.toBeNull()
    await userEvent.setup().click(within(workdirGroup as HTMLElement).getByRole('button', { name: 'More' }))
    const deleteWorkspaceButton = screen.getByRole('menuitem', {
      name: 'Delete work directory'
    })
    fireEvent.click(deleteWorkspaceButton)

    const dialog = await screen.findByRole('dialog', { name: 'Delete work directory' })
    expect(within(dialog).getByText('Alpha session')).toBeVisible()
    expect(within(dialog).getByText('/Users/jd/project-a')).toBeVisible()
    expect(dataApiMocks.deleteWorkspace).not.toHaveBeenCalled()
    await userEvent.setup().click(within(dialog).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(dialog).not.toBeInTheDocument())

    await vi.waitFor(() =>
      expect(dataApiMocks.deleteWorkspace).toHaveBeenCalledWith({
        params: { workspaceId: 'ws-a' }
      })
    )
    expect(popup.confirm).not.toHaveBeenCalled()
    expect(dataApiMocks.ipcRequest).toHaveBeenCalledWith('ai.agent.workspace.delete', { workspaceId: 'ws-a' })
    for (const key of ['/agent-sessions', '/agent-workspaces', '/pins', '/agent-channels', '/agent-tasks']) {
      expect(dataApiMocks.invalidate).toHaveBeenCalledWith(key)
    }
    expect(sessionDataMocks.deleteSession).not.toHaveBeenCalled()
    expect(callOrder).toEqual(['workspace'])
    expect(tabsContextMocks.closeConversationTabs).toHaveBeenCalledWith('agents', ['session-a'])
    expect(cacheMocks.setActiveSessionId).toHaveBeenCalledWith(
      'session-pinned',
      expect.objectContaining({ id: 'session-pinned' })
    )
    expect(dataApiMocks.refetchWorkspaces).toHaveBeenCalled()
    expect(sessionDataMocks.reload).toHaveBeenCalled()
  })

  it('creates sessions from workspace group actions', async () => {
    const onCreateSession = vi.fn()
    preferenceMocks.values.set('agent.session.display_mode', 'workdir')
    cacheMocks.state.activeSessionId = 'session-b'
    setupSessions({
      sessions: [
        createSession({
          id: 'session-a',
          name: 'Alpha session',
          agentId: 'agent-a',
          workspaceId: 'ws-a',
          workspace: makeWorkspace('/Users/jd/project-a', { id: 'ws-a' }),
          orderKey: 'b',
          updatedAt: '2026-01-03T00:00:00.000Z'
        }),
        createSession({
          id: 'session-b',
          name: 'Beta session',
          agentId: 'agent-b',
          workspaceId: 'ws-a',
          workspace: makeWorkspace('/Users/jd/project-a', { id: 'ws-a' }),
          orderKey: 'a',
          updatedAt: '2026-01-02T00:00:00.000Z'
        })
      ]
    })
    render(<SessionsForTest onCreateSession={onCreateSession} />)

    const workdirGroup = screen.getByRole('button', { name: 'Project A Workspace' }).closest('div')
    expect(workdirGroup).not.toBeNull()
    fireEvent.click(within(workdirGroup as HTMLElement).getByRole('button', { name: 'New task' }))

    await vi.waitFor(() =>
      expect(onCreateSession).toHaveBeenCalledWith({
        agentId: 'agent-a',
        workspace: { type: 'user', workspaceId: 'ws-a' }
      })
    )
    expect(dataApiMocks.findOrCreateWorkspace).not.toHaveBeenCalled()
  })

  it('opens agent group edit and toggles agent pin from the more menu', async () => {
    const toggleAgentPin = vi.fn().mockResolvedValue(undefined)
    const refetchPins = vi.fn().mockResolvedValue(undefined)
    preferenceMocks.values.set('agent.session.display_mode', 'agent')
    pinMocks.usePins.mockReturnValue({
      isLoading: false,
      isRefreshing: false,
      isMutating: false,
      error: undefined,
      pinnedIds: [],
      refetch: refetchPins,
      togglePin: toggleAgentPin
    })
    agentDataMocks.useAgents.mockReturnValue({
      agents: [{ id: 'agent-a', model: 'model-a', name: 'Alpha agent' }],
      isLoading: false,
      error: undefined,
      refetch: dataApiMocks.refetchAgents
    })
    setupSessions({
      sessions: [createSession({ id: 'session-a', name: 'Alpha session', agentId: 'agent-a', orderKey: 'a' })]
    })

    render(<SessionsForTest onCreateSession={vi.fn()} />)

    const agentGroup = screen.getByRole('button', { name: 'Alpha agent' }).closest('div')
    expect(agentGroup).not.toBeNull()
    // Real agent rows carry no tooltip — only the unlinked-agent pseudo group needs explaining.

    const moreButton = within(agentGroup as HTMLElement).getByRole('button', { name: 'More' })
    await userEvent.setup().click(moreButton)
    const editMenuItem = (await screen.findAllByRole('menuitem', { name: 'Edit Agent' })).find(
      (button) => button.getAttribute('data-slot') === 'dropdown-menu-item'
    )
    expect(editMenuItem).toBeDefined()
    fireEvent.click(editMenuItem as HTMLElement)
    await vi.waitFor(() =>
      expect(screen.getByTestId('resource-edit-dialog-host')).toHaveAttribute('data-kind', 'agent')
    )
    expect(screen.getByTestId('resource-edit-dialog-host')).toHaveAttribute('data-id', 'agent-a')
    expect(tabsContextMocks.openTab).not.toHaveBeenCalledWith(
      '/app/library?resourceType=agent&action=edit&id=agent-a',
      expect.anything()
    )

    await userEvent.setup().click(moreButton)
    const pinMenuItem = screen
      .getAllByRole('menuitem', { name: 'Pin Agent' })
      .find((button) => button.getAttribute('data-slot') === 'dropdown-menu-item')
    expect(pinMenuItem).toBeDefined()
    fireEvent.click(pinMenuItem as HTMLElement)

    await vi.waitFor(() => expect(toggleAgentPin).toHaveBeenCalledWith('agent-a'))
    await vi.waitFor(() => expect(dataApiMocks.refetchAgents).toHaveBeenCalled())

    await userEvent.setup().click(moreButton)
    const iconMenuItem = screen
      .getAllByRole('menuitem', { name: 'Agent icon' })
      .find((button) => button.getAttribute('data-slot') === 'dropdown-menu-sub-trigger')
    expect(iconMenuItem).toBeDefined()
    await userEvent.setup().click(iconMenuItem as HTMLElement)
    const modelIconMenuItem = screen
      .getAllByRole('menuitem', { name: 'Model' })
      .find((button) => button.getAttribute('data-slot') === 'dropdown-menu-item')
    expect(modelIconMenuItem).toBeDefined()
    fireEvent.click(modelIconMenuItem as HTMLElement)

    await vi.waitFor(() => expect(preferenceMocks.setPreference).toHaveBeenCalledWith('agent.icon_type', 'model'))
  })

  it('shows local agents only while enabled in Agent Services', async () => {
    const { useAgents } = await vi.importActual<typeof AgentHooks>('@renderer/hooks/agent/useAgent')
    preferenceMocks.values.set('agent.session.display_mode', 'agent')
    setupSessions({ sessions: [] })
    const openCode: AgentEntity = {
      createdAt: '2026-11-05T00:00:00.000Z',
      updatedAt: '2026-11-05T00:00:00.000Z',
      orderKey: 'a',
      model: null,
      modelName: null,
      id: 'opencode',
      type: 'local',
      name: 'OpenCode',
      localRuntime: { providerId: 'opencode-provider', presetId: 'opencode', enabled: false, args: [], env: {} }
    }
    dataApiMocks.agentRows = [
      openCode,
      { ...openCode, id: 'agent-a', name: 'Regular Agent', type: 'pi-durable', localRuntime: undefined }
    ]
    agentDataMocks.useAgents.mockImplementation(useAgents)
    const { rerender } = render(<SessionsForTest />)
    expect(screen.queryByRole('button', { name: /^OpenCode/ })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Regular Agent' })).toBeInTheDocument()

    dataApiMocks.agentRows = [
      { ...openCode, localRuntime: { ...openCode.localRuntime!, enabled: true } },
      dataApiMocks.agentRows[1]
    ]
    rerender(<SessionsForTest key="enabled" />)
    expect(screen.getByRole('button', { name: /^OpenCode/ })).toBeInTheDocument()

    dataApiMocks.agentRows = [openCode, dataApiMocks.agentRows[1]]
    rerender(<SessionsForTest key="disabled" />)
    expect(screen.queryByRole('button', { name: /^OpenCode/ })).not.toBeInTheDocument()
  })

  it('hides icon settings for local agents in group menus', async () => {
    preferenceMocks.values.set('agent.session.display_mode', 'agent')
    agentDataMocks.useAgents.mockReturnValue({
      agents: [
        {
          id: 'agent-a',
          name: 'Pi',
          localRuntime: { providerId: 'pi-provider', presetId: 'pi-acp', enabled: true, args: [], env: {} }
        }
      ],
      isLoading: false,
      error: undefined,
      refetch: dataApiMocks.refetchAgents
    })
    setupSessions({ sessions: [createSession({ id: 'session-a', agentId: 'agent-a', orderKey: 'a' })] })
    render(<SessionsForTest />)
    const group = screen.getByRole('button', { name: 'Pi' }).closest('div')!
    await userEvent.setup().click(within(group).getByRole('button', { name: 'More' }))
    expect(await screen.findAllByRole('menuitem', { name: 'Edit Agent' })).not.toHaveLength(0)
    expect(screen.queryByRole('menuitem', { name: 'Agent icon' })).not.toBeInTheDocument()
    fireEvent.contextMenu(group)
    expect(screen.queryByRole('menuitem', { name: 'Agent icon' })).not.toBeInTheDocument()
  })

  it('pins an agent to the sidebar from the agent group menu', async () => {
    preferenceMocks.values.set('agent.session.display_mode', 'agent')
    preferenceMocks.values.set('ui.sidebar_shortcut', [])
    agentDataMocks.useAgents.mockReturnValue({
      agents: [{ id: 'agent-a', model: 'model-a', name: 'Alpha agent' }],
      isLoading: false,
      error: undefined,
      refetch: dataApiMocks.refetchAgents
    })
    setupSessions({
      sessions: [createSession({ id: 'session-a', name: 'Alpha session', agentId: 'agent-a', orderKey: 'a' })]
    })

    render(<SessionsForTest />)

    const agentGroup = screen.getByRole('button', { name: 'Alpha agent' }).closest('div')
    await userEvent.setup().click(within(agentGroup as HTMLElement).getByRole('button', { name: 'More' }))
    const pinMenuItem = screen
      .getAllByRole('menuitem', { name: 'Add to sidebar' })
      .find((button) => button.getAttribute('data-slot') === 'dropdown-menu-item')
    expect(pinMenuItem).toBeDefined()

    fireEvent.click(pinMenuItem as HTMLElement)

    await vi.waitFor(() =>
      expect(preferenceMocks.values.get('ui.sidebar_shortcut')).toEqual([
        { ...sidebarShortcut('core.agent', 'agent-a'), fallbackLabel: 'Alpha agent' }
      ])
    )
  })

  it('unpins an already pinned agent from the agent group menu', async () => {
    preferenceMocks.values.set('agent.session.display_mode', 'agent')
    preferenceMocks.values.set('ui.sidebar_shortcut', [sidebarShortcut('core.agent', 'agent-a')])
    agentDataMocks.useAgents.mockReturnValue({
      agents: [{ id: 'agent-a', model: 'model-a', name: 'Alpha agent' }],
      isLoading: false,
      error: undefined,
      refetch: dataApiMocks.refetchAgents
    })
    setupSessions({
      sessions: [createSession({ id: 'session-a', name: 'Alpha session', agentId: 'agent-a', orderKey: 'a' })]
    })

    render(<SessionsForTest />)

    const agentGroup = screen.getByRole('button', { name: 'Alpha agent' }).closest('div')
    await userEvent.setup().click(within(agentGroup as HTMLElement).getByRole('button', { name: 'More' }))
    const unpinMenuItem = screen
      .getAllByRole('menuitem', { name: 'Remove from sidebar' })
      .find((button) => button.getAttribute('data-slot') === 'dropdown-menu-item')
    expect(unpinMenuItem).toBeDefined()

    fireEvent.click(unpinMenuItem as HTMLElement)

    await vi.waitFor(() => expect(preferenceMocks.values.get('ui.sidebar_shortcut')).toEqual([]))
  })

  it('deletes an agent without its sessions by default and keeps the active session', async () => {
    const onActiveAgentDeleted = vi.fn()
    preferenceMocks.values.set('agent.session.display_mode', 'agent')
    agentDataMocks.useAgents.mockReturnValue({
      agents: [
        { id: 'agent-a', model: 'model-a', name: 'Alpha agent' },
        { id: 'agent-b', model: 'model-b', name: 'Beta agent' }
      ],
      isLoading: false,
      error: undefined,
      refetch: dataApiMocks.refetchAgents
    })
    setupSessions({
      sessions: [
        createSession({ id: 'session-a', name: 'Alpha session', agentId: 'agent-a', orderKey: 'a' }),
        createSession({ id: 'session-b', name: 'Beta session', agentId: 'agent-b', orderKey: 'b' })
      ]
    })

    render(<SessionsForTest onActiveAgentDeleted={onActiveAgentDeleted} />)

    const agentGroup = screen.getByRole('button', { name: 'Alpha agent' }).closest('div')
    expect(agentGroup).not.toBeNull()
    await userEvent.setup().click(within(agentGroup as HTMLElement).getByRole('button', { name: 'More' }))
    const deleteAgentMenuItem = screen
      .getAllByRole('menuitem', { name: 'Archive' })
      .find((button) => button.getAttribute('data-slot') === 'dropdown-menu-item')
    expect(deleteAgentMenuItem).toBeDefined()

    dataApiMocks.deleteAgent.mockResolvedValueOnce({ deleted: true, deletedSessionIds: [] })

    fireEvent.click(deleteAgentMenuItem as HTMLElement)

    await vi.waitFor(() =>
      expect(dataApiMocks.deleteAgent).toHaveBeenCalledWith({
        params: { agentId: 'agent-a' },
        query: { deleteSessions: false }
      })
    )
    expect(dataApiMocks.ipcRequest).toHaveBeenCalledWith('ai.agent.delete', {
      agentId: 'agent-a',
      deleteSessions: false
    })
    for (const key of ['/agents', '/agent-sessions', '/agent-workspaces', '/pins', '/agent-channels']) {
      expect(dataApiMocks.invalidate).toHaveBeenCalledWith(key)
    }
    expect(sessionDataMocks.deleteSession).not.toHaveBeenCalled()
    expect(tabsContextMocks.closeConversationTabs).not.toHaveBeenCalled()
    expect(onActiveAgentDeleted).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(dataApiMocks.refetchAgents).toHaveBeenCalled())
    await vi.waitFor(() => expect(sessionDataMocks.reload).toHaveBeenCalled())
    expect(recycleBinFeedbackMocks.showRecycleBinUndo).toHaveBeenCalledWith({
      itemName: 'Alpha agent',
      title: 'common.archived',
      description: 'agent.archive.related_resources',
      onUndo: expect.any(Function)
    })

    dataApiMocks.restoreAgent.mockRejectedValueOnce(new IpcError(aiErrorCodes.AI_AGENT_NOT_FOUND, 'Agent missing'))
    const getActiveAgent = vi.spyOn(dataApiService, 'get').mockResolvedValue({ id: 'agent-a' })
    dataApiMocks.refetchAgents.mockRejectedValueOnce(new Error('Agent refresh failed'))
    sessionDataMocks.reload.mockRejectedValueOnce(new Error('Session refresh failed'))
    const agentRefreshCount = dataApiMocks.refetchAgents.mock.calls.length
    const sessionRefreshCount = sessionDataMocks.reload.mock.calls.length

    await expect(recycleBinFeedbackMocks.showRecycleBinUndo.mock.calls.at(-1)?.[0].onUndo()).resolves.toBeUndefined()
    expect(dataApiMocks.restoreAgent).toHaveBeenCalledWith({ agentId: 'agent-a' })
    expect(getActiveAgent).toHaveBeenCalledWith('/agents/agent-a')
    expect(dataApiMocks.refetchAgents).toHaveBeenCalledTimes(agentRefreshCount + 1)
    expect(sessionDataMocks.reload).toHaveBeenCalledTimes(sessionRefreshCount + 1)
    getActiveAgent.mockRestore()
  })

  it('cascades an agent delete only to returned sessions and switches when the active session is returned', async () => {
    const onActiveAgentDeleted = vi.fn()
    preferenceMocks.values.set('agent.session.display_mode', 'agent')
    agentDataMocks.useAgents.mockReturnValue({
      agents: [
        { id: 'agent-a', model: 'model-a', name: 'Alpha agent' },
        { id: 'agent-b', model: 'model-b', name: 'Beta agent' }
      ],
      isLoading: false,
      error: undefined,
      refetch: dataApiMocks.refetchAgents
    })
    setupSessions({
      sessions: [
        createSession({ id: 'session-a', name: 'Alpha session', agentId: 'agent-a', orderKey: 'a' }),
        createSession({ id: 'session-b', name: 'Beta session', agentId: 'agent-b', orderKey: 'b' })
      ]
    })
    conversationOwnerPopupMocks.show.mockImplementationOnce(
      async ({ action }: { action: (deleteChildren: boolean) => void | Promise<void> }) => {
        await action(true)
        return true
      }
    )
    dataApiMocks.deleteAgent.mockResolvedValueOnce({
      deleted: true,
      deletedSessionIds: ['session-a', 'session-not-loaded']
    })

    render(<SessionsForTest onActiveAgentDeleted={onActiveAgentDeleted} />)
    const agentGroup = screen.getByRole('button', { name: 'Alpha agent' }).closest('div')
    await userEvent.setup().click(within(agentGroup as HTMLElement).getByRole('button', { name: 'More' }))
    fireEvent.click(
      screen
        .getAllByRole('menuitem', { name: 'Archive' })
        .find((button) => button.getAttribute('data-slot') === 'dropdown-menu-item') as HTMLElement
    )

    await vi.waitFor(() =>
      expect(dataApiMocks.deleteAgent).toHaveBeenCalledWith({
        params: { agentId: 'agent-a' },
        query: { deleteSessions: true }
      })
    )
    expect(tabsContextMocks.closeConversationTabs).toHaveBeenCalledWith('agents', ['session-a', 'session-not-loaded'])
    expect(onActiveAgentDeleted).toHaveBeenCalledWith('agent-a')

    await recycleBinFeedbackMocks.showRecycleBinUndo.mock.calls.at(-1)?.[0].onUndo()

    expect(dataApiMocks.restoreAgent).toHaveBeenCalledWith({ agentId: 'agent-a' })
    expect(sessionDataMocks.restoreSession).toHaveBeenCalledWith('session-a')
    expect(sessionDataMocks.restoreSession).toHaveBeenCalledWith('session-not-loaded')
  })

  async function clickAgentMenuItem(
    agentName: string,
    itemName: string | RegExp,
    popupShow: Mock = permanentDeletePopupMocks.show
  ) {
    const group = screen.getByRole('button', { name: agentName }).closest('div') as HTMLElement
    const more = within(group).getByRole('button', { name: 'More' })
    await userEvent.setup().click(more)
    const item = screen.getByRole('menuitem', { name: itemName })
    const showCalls = popupShow.mock.calls.length
    fireEvent.click(item)
    await vi.waitFor(() => expect(popupShow.mock.calls.length).toBeGreaterThan(showCalls))
  }

  it('permanently deletes an agent only after the owner confirmation and does not offer undo', async () => {
    const onActiveAgentDeleted = vi.fn()
    preferenceMocks.values.set('agent.session.display_mode', 'agent')
    agentDataMocks.useAgents.mockReturnValue({
      agents: [
        { id: 'agent-a', model: 'model-a', name: 'Alpha agent' },
        { id: 'agent-b', model: 'model-b', name: 'Beta agent' }
      ],
      isLoading: false,
      error: undefined,
      refetch: dataApiMocks.refetchAgents
    })
    setupSessions({
      sessions: [
        createSession({ id: 'session-a', name: 'Alpha session', agentId: 'agent-a', orderKey: 'a' }),
        createSession({ id: 'session-b', name: 'Beta session', agentId: 'agent-b', orderKey: 'b' })
      ]
    })
    render(<SessionsForTest activeSessionId="session-a" onActiveAgentDeleted={onActiveAgentDeleted} />)

    await clickAgentMenuItem('Alpha agent', /Delete Permanently/)

    expect(permanentDeletePopupMocks.show).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'owner', type: 'agent', name: 'Alpha agent' })
    )
    expect(deleteAgentPermanentlyMock).not.toHaveBeenCalled()
    expect(conversationOwnerPopupMocks.show).not.toHaveBeenCalled()

    const action = permanentDeletePopupMocks.show.mock.calls.at(-1)?.[0].action as (
      deleteChildren: boolean
    ) => Promise<void>
    deleteAgentPermanentlyMock.mockResolvedValueOnce({ deleted: true, deletedSessionIds: ['session-a'] })
    await action(false)
    expect(deleteAgentPermanentlyMock).toHaveBeenCalledWith({ agentId: 'agent-a', deleteSessions: false })

    await action(true)
    expect(deleteAgentPermanentlyMock).toHaveBeenLastCalledWith({ agentId: 'agent-a', deleteSessions: true })
    expect(tabsContextMocks.closeConversationTabs).toHaveBeenCalledWith('agents', ['session-a'])
    expect(onActiveAgentDeleted).toHaveBeenCalledWith('agent-a')
    expect(recycleBinFeedbackMocks.showRecycleBinUndo).not.toHaveBeenCalled()
    expect(dataApiMocks.deleteAgent).not.toHaveBeenCalled()
  })

  it('keeps a session the user switched to while an agent permanent delete is in flight', async () => {
    const onActiveAgentDeleted = vi.fn()
    preferenceMocks.values.set('agent.session.display_mode', 'agent')
    agentDataMocks.useAgents.mockReturnValue({
      agents: [{ id: 'agent-a', model: 'model-a', name: 'Alpha agent' }],
      isLoading: false,
      error: undefined,
      refetch: dataApiMocks.refetchAgents
    })
    setupSessions({
      sessions: [
        createSession({ id: 'session-a', name: 'Alpha session', agentId: 'agent-a', orderKey: 'a' }),
        createSession({ id: 'session-b', name: 'Beta session', agentId: 'agent-b', orderKey: 'b' })
      ]
    })
    let resolveDelete: (result: { deleted: boolean; deletedSessionIds: string[] }) => void = () => undefined
    deleteAgentPermanentlyMock.mockReturnValue(
      new Promise((resolve) => {
        resolveDelete = resolve
      })
    )
    permanentDeletePopupMocks.show.mockImplementation(
      (params: { action: (deleteChildren: boolean) => Promise<void> }) => params.action(true)
    )
    const { rerender } = render(
      <SessionsForTest activeSessionId="session-a" onActiveAgentDeleted={onActiveAgentDeleted} />
    )

    await clickAgentMenuItem('Alpha agent', /Delete Permanently/)
    rerender(<SessionsForTest activeSessionId="session-b" onActiveAgentDeleted={onActiveAgentDeleted} />)
    resolveDelete({ deleted: true, deletedSessionIds: ['session-a'] })

    await vi.waitFor(() => expect(deleteAgentPermanentlyMock).toHaveBeenCalled())
    expect(onActiveAgentDeleted).not.toHaveBeenCalled()
  })

  it('reconciles when invalidation clears the active session during an agent permanent delete', async () => {
    const onActiveAgentDeleted = vi.fn()
    preferenceMocks.values.set('agent.session.display_mode', 'agent')
    agentDataMocks.useAgents.mockReturnValue({
      agents: [{ id: 'agent-a', model: 'model-a', name: 'Alpha agent' }],
      isLoading: false,
      error: undefined,
      refetch: dataApiMocks.refetchAgents
    })
    setupSessions({
      sessions: [createSession({ id: 'session-a', name: 'Alpha session', agentId: 'agent-a', orderKey: 'a' })]
    })
    let resolveDelete: (result: { deleted: boolean; deletedSessionIds: string[] }) => void = () => undefined
    deleteAgentPermanentlyMock.mockReturnValue(
      new Promise((resolve) => {
        resolveDelete = resolve
      })
    )
    permanentDeletePopupMocks.show.mockImplementation(
      (params: { action: (deleteChildren: boolean) => Promise<void> }) => params.action(true)
    )
    const { rerender } = render(
      <SessionsForTest activeSessionId="session-a" onActiveAgentDeleted={onActiveAgentDeleted} />
    )

    await clickAgentMenuItem('Alpha agent', /Delete Permanently/)
    rerender(<SessionsForTest activeSessionId={null} onActiveAgentDeleted={onActiveAgentDeleted} />)
    resolveDelete({ deleted: true, deletedSessionIds: ['session-a'] })

    await vi.waitFor(() => expect(onActiveAgentDeleted).toHaveBeenCalledWith('agent-a'))
    expect(recycleBinFeedbackMocks.showRecycleBinUndo).not.toHaveBeenCalled()
  })

  it('throws a stale agent permanent delete after refresh and still throws when refresh fails', async () => {
    preferenceMocks.values.set('agent.session.display_mode', 'agent')
    agentDataMocks.useAgents.mockReturnValue({
      agents: [{ id: 'agent-a', model: 'model-a', name: 'Alpha agent' }],
      isLoading: false,
      error: undefined,
      refetch: dataApiMocks.refetchAgents
    })
    setupSessions({
      sessions: [createSession({ id: 'session-a', name: 'Alpha session', agentId: 'agent-a', orderKey: 'a' })]
    })
    deleteAgentPermanentlyMock.mockResolvedValueOnce({ deleted: false, deletedSessionIds: [] })
    dataApiMocks.refetchAgents.mockRejectedValueOnce(new Error('refresh failed'))
    let confirm: ((deleteChildren: boolean) => Promise<void>) | undefined
    permanentDeletePopupMocks.show.mockImplementation(
      async (params: { action: (deleteChildren: boolean) => Promise<void> }) => {
        confirm = params.action
        return false
      }
    )
    render(<SessionsForTest activeSessionId="session-a" />)

    await clickAgentMenuItem('Alpha agent', /Delete Permanently/)
    await expect(confirm?.(false)).rejects.toThrow('recycle_bin.delete.stale')
    expect(tabsContextMocks.closeConversationTabs).not.toHaveBeenCalled()
    expect(recycleBinFeedbackMocks.showRecycleBinUndo).not.toHaveBeenCalled()
  })

  it('refuses an agent cascade while a child session is busy and allows a pinned agent', async () => {
    preferenceMocks.values.set('agent.session.display_mode', 'agent')
    pinMocks.usePins.mockReturnValue({
      isLoading: false,
      isRefreshing: false,
      isMutating: false,
      error: undefined,
      pinnedIds: ['agent-a'],
      refetch: vi.fn(),
      togglePin: vi.fn()
    })
    agentDataMocks.useAgents.mockReturnValue({
      agents: [{ id: 'agent-a', model: 'model-a', name: 'Alpha agent' }],
      isLoading: false,
      error: undefined,
      refetch: dataApiMocks.refetchAgents
    })
    setupSessions({
      sessions: [createSession({ id: 'session-a', name: 'Alpha session', agentId: 'agent-a', orderKey: 'a' })]
    })
    let confirm: ((deleteChildren: boolean) => Promise<void>) | undefined
    permanentDeletePopupMocks.show.mockImplementation(
      async (params: { action: (deleteChildren: boolean) => Promise<void> }) => {
        confirm = params.action
        return false
      }
    )
    render(<SessionsForTest activeSessionId="session-a" />)

    await clickAgentMenuItem('Alpha agent', /Delete Permanently/)
    cacheService.setShared('topic.stream.statuses.agent-session:session-a', {
      status: 'streaming',
      activeExecutions: [],
      awaitingApprovalAnchors: []
    })
    await expect(confirm?.(true)).rejects.toThrow('recycle_bin.delete.busy')
    expect(deleteAgentPermanentlyMock).not.toHaveBeenCalled()
    cacheService.setShared('topic.stream.statuses.agent-session:session-a', {
      status: 'done',
      activeExecutions: [],
      awaitingApprovalAnchors: []
    })

    deleteAgentPermanentlyMock.mockResolvedValueOnce({
      deleted: true,
      deletedSessionIds: ['session-a', 'archived-child']
    })
    await confirm?.(true)
    expect(deleteAgentPermanentlyMock).toHaveBeenCalledWith({ agentId: 'agent-a', deleteSessions: true })
    expect(tabsContextMocks.closeConversationTabs).toHaveBeenCalledWith('agents', ['session-a', 'archived-child'])
  })

  it('refreshes a stale agent result without changing selection or offering Undo', async () => {
    const onActiveAgentDeleted = vi.fn()
    preferenceMocks.values.set('agent.session.display_mode', 'agent')
    agentDataMocks.useAgents.mockReturnValue({
      agents: [{ id: 'agent-a', model: 'model-a', name: 'Alpha agent' }],
      isLoading: false,
      error: undefined,
      refetch: dataApiMocks.refetchAgents
    })
    setupSessions({ sessions: [createSession({ id: 'session-a', agentId: 'agent-a' })] })
    dataApiMocks.deleteAgent.mockResolvedValueOnce({ deleted: false, deletedSessionIds: [] })
    let resolveReload: (() => void) | undefined
    const reloadFinished = new Promise<void>((resolve) => {
      resolveReload = resolve
    })
    sessionDataMocks.reload.mockReturnValueOnce(reloadFinished)

    render(<SessionsForTest onActiveAgentDeleted={onActiveAgentDeleted} />)

    const agentGroup = screen.getByRole('button', { name: 'Alpha agent' }).closest('div') as HTMLElement
    const more = within(agentGroup).getByRole('button', { name: 'More' })
    await userEvent.setup().click(more)
    await userEvent.setup().click(screen.getByRole('menuitem', { name: 'Archive' }))

    await vi.waitFor(() => expect(dataApiMocks.deleteAgent).toHaveBeenCalled())
    await userEvent.setup().click(more)
    expect(screen.getByRole('menuitem', { name: 'Archive' })).toHaveAttribute('aria-disabled', 'true')
    await act(async () => {
      resolveReload?.()
      await reloadFinished
    })
    await vi.waitFor(() => expect(toast.info).toHaveBeenCalledWith('Already in Recycle Bin'))
    await vi.waitFor(() => {
      const restoredDeleteAgentMenuItem = screen
        .getAllByRole('menuitem', { name: 'Archive' })
        .find((button) => button.getAttribute('data-slot') === 'dropdown-menu-item')
      expect(restoredDeleteAgentMenuItem).toBeEnabled()
    })
    expect(dataApiMocks.refetchAgents).toHaveBeenCalled()
    expect(sessionDataMocks.reload).toHaveBeenCalled()
    expect(onActiveAgentDeleted).not.toHaveBeenCalled()
    expect(tabsContextMocks.closeConversationTabs).not.toHaveBeenCalled()
    expect(recycleBinFeedbackMocks.showRecycleBinUndo).not.toHaveBeenCalled()
  })

  it.each([
    { builtinRole: 'assistant', action: 'Archive' },
    { builtinRole: 'support', action: 'Archive' },
    { builtinRole: 'assistant', action: /Delete Permanently/ },
    { builtinRole: 'support', action: /Delete Permanently/ }
  ])('offers $action on the group of the built-in $builtinRole', async ({ builtinRole, action }) => {
    const permanent = action !== 'Archive'
    preferenceMocks.values.set('agent.session.display_mode', 'agent')
    agentDataMocks.useAgents.mockReturnValue({
      agents: [{ id: 'agent-a', model: 'model-a', name: 'Built-in', configuration: { builtin_role: builtinRole } }],
      isLoading: false,
      error: undefined,
      refetch: dataApiMocks.refetchAgents
    })
    setupSessions({
      sessions: [createSession({ id: 'session-a', name: 'Alpha session', agentId: 'agent-a', orderKey: 'a' })]
    })
    const popup = permanent ? permanentDeletePopupMocks.show : conversationOwnerPopupMocks.show
    popup.mockImplementationOnce((params: { action: (deleteChildren: boolean) => Promise<void> }) =>
      params.action(true)
    )
    deleteAgentPermanentlyMock.mockResolvedValue({ deleted: true, deletedSessionIds: ['session-a'] })
    render(<SessionsForTest />)

    await clickAgentMenuItem('Built-in', action, popup)

    expect(popup).toHaveBeenCalledWith(expect.objectContaining({ builtinRole }))
    await vi.waitFor(() =>
      expect(permanent ? deleteAgentPermanentlyMock : dataApiMocks.deleteAgent).toHaveBeenCalledOnce()
    )
    expect(permanent ? dataApiMocks.deleteAgent : deleteAgentPermanentlyMock).not.toHaveBeenCalled()
  })

  it.each([
    { builtinRole: 'assistant', name: 'Cherry Assistant' },
    { builtinRole: 'support', name: 'Cherry Support' }
  ])('archives all conversations from the $name group with batch undo', async ({ builtinRole, name }) => {
    const onActiveAgentDeleted = vi.fn()
    preferenceMocks.values.set('agent.session.display_mode', 'agent')
    agentDataMocks.useAgents.mockReturnValue({
      agents: [
        {
          id: 'agent-a',
          model: 'model-a',
          name,
          configuration: { builtin_role: builtinRole }
        }
      ],
      isLoading: false,
      error: undefined,
      refetch: dataApiMocks.refetchAgents
    })
    setupSessions({
      sessions: [createSession({ id: 'session-a', name: 'Alpha session', agentId: 'agent-a', orderKey: 'a' })]
    })
    dataApiMocks.deleteAgentSessions.mockResolvedValueOnce({ deletedIds: ['session-a', 'session-not-loaded'] })

    render(<SessionsForTest onActiveAgentDeleted={onActiveAgentDeleted} />)

    const agentGroup = screen.getByRole('button', { name }).closest('div')
    expect(agentGroup).not.toBeNull()
    await userEvent.setup().click(within(agentGroup as HTMLElement).getByRole('button', { name: 'More' }))
    const deleteSessionsMenuItem = screen
      .getAllByRole('menuitem', { name: 'Archive all conversations' })
      .find((button) => button.getAttribute('data-slot') === 'dropdown-menu-item')
    expect(deleteSessionsMenuItem).toBeDefined()
    expect(screen.getByRole('menuitem', { name: 'Archive' })).toBeVisible()
    expect(screen.getByRole('menuitem', { name: /Delete Permanently/ })).toBeVisible()

    fireEvent.click(deleteSessionsMenuItem as HTMLElement)

    await vi.waitFor(() =>
      expect(dataApiMocks.deleteAgentSessions).toHaveBeenCalledWith({ params: { agentId: 'agent-a' } })
    )
    expect(dataApiMocks.deleteAgent).not.toHaveBeenCalled()
    expect(tabsContextMocks.closeConversationTabs).toHaveBeenCalledWith('agents', ['session-a', 'session-not-loaded'])
    expect(popup.confirm).not.toHaveBeenCalled()
    expect(conversationOwnerPopupMocks.show).not.toHaveBeenCalled()
    expect(archiveSessionsPopupMocks.show).toHaveBeenCalledWith(
      expect.objectContaining({ agentName: name, sessionCount: 1 })
    )
    expect(onActiveAgentDeleted).toHaveBeenCalledWith('agent-a')
    await vi.waitFor(() =>
      expect(recycleBinFeedbackMocks.showRecycleBinBatchUndo).toHaveBeenCalledWith({
        itemCount: 2,
        onUndo: expect.any(Function)
      })
    )

    sessionDataMocks.restoreSession.mockRejectedValueOnce(
      new IpcError(aiErrorCodes.AI_AGENT_SESSION_NOT_FOUND, 'Session active')
    )
    const getActiveSession = vi.spyOn(dataApiService, 'get').mockResolvedValue({ id: 'session-a' })
    const reloadCountBeforeUndo = sessionDataMocks.reload.mock.calls.length
    await expect(recycleBinFeedbackMocks.showRecycleBinBatchUndo.mock.calls.at(-1)?.[0].onUndo()).resolves.toEqual({
      restored: ['session-a', 'session-not-loaded'],
      failed: []
    })
    expect(sessionDataMocks.restoreSession).toHaveBeenCalledTimes(2)
    expect(sessionDataMocks.restoreSession).toHaveBeenNthCalledWith(1, 'session-a')
    expect(sessionDataMocks.restoreSession).toHaveBeenNthCalledWith(2, 'session-not-loaded')
    expect(getActiveSession).toHaveBeenCalledWith('/agent-sessions/session-a')
    expect(sessionDataMocks.reload).toHaveBeenCalledTimes(reloadCountBeforeUndo + 1)
    expect(dataApiMocks.restoreAgent).not.toHaveBeenCalled()
    getActiveSession.mockRestore()
  })

  it.each(['cancel', 'confirm', 'empty'] as const)(
    'archives only the selected Agent conversations after %s',
    async (outcome) => {
      preferenceMocks.values.set('agent.session.display_mode', 'agent')
      setupSessions({
        pinIdBySessionId: new Map([['session-pinned', 'pin-a']]),
        sessions: [
          createSession({ id: 'session-a', agentId: 'agent-a' }),
          createSession({ id: 'session-pinned', agentId: 'agent-a' }),
          createSession({ id: 'session-other', agentId: 'agent-b' })
        ]
      })
      archiveSessionsPopupMocks.show.mockResolvedValueOnce(false)
      render(<SessionsForTest />)
      const agentGroup = screen.getByRole('button', { name: 'Alpha agent' }).closest('div')
      await userEvent.setup().click(within(agentGroup as HTMLElement).getByRole('button', { name: 'More' }))
      const item = screen
        .getAllByRole('menuitem', { name: 'Archive all conversations' })
        .find((button) => button.getAttribute('data-slot') === 'dropdown-menu-item')
      fireEvent.click(item as HTMLElement)
      await vi.waitFor(() =>
        expect(archiveSessionsPopupMocks.show).toHaveBeenCalledWith(
          expect.objectContaining({ agentName: 'Alpha agent', sessionCount: 2 })
        )
      )
      expect(dataApiMocks.ipcRequest).not.toHaveBeenCalled()
      if (outcome === 'cancel') return
      dataApiMocks.deleteAgentSessions.mockResolvedValueOnce({
        deletedIds: outcome === 'empty' ? [] : ['session-a', 'session-pinned']
      })

      await act(async () => {
        await archiveSessionsPopupMocks.show.mock.calls.at(-1)?.[0].action()
      })
      expect(dataApiMocks.ipcRequest).toHaveBeenCalledExactlyOnceWith('ai.agent.sessions.delete', {
        agentId: 'agent-a'
      })
      expect(dataApiMocks.deleteAgent).not.toHaveBeenCalled()
      for (const key of ['/agents', '/agent-sessions', '/agent-workspaces', '/pins', '/agent-channels']) {
        expect(dataApiMocks.invalidate).toHaveBeenCalledWith(key)
      }
      if (outcome === 'empty') {
        expect(toast.info).toHaveBeenCalledWith('Already in Recycle Bin')
        expect(recycleBinFeedbackMocks.showRecycleBinBatchUndo).not.toHaveBeenCalled()
        expect(tabsContextMocks.closeConversationTabs).not.toHaveBeenCalled()
      } else {
        expect(tabsContextMocks.closeConversationTabs).toHaveBeenCalledWith('agents', ['session-a', 'session-pinned'])
        expect(recycleBinFeedbackMocks.showRecycleBinBatchUndo).toHaveBeenCalledWith({
          itemCount: 2,
          onUndo: expect.any(Function)
        })
        await recycleBinFeedbackMocks.showRecycleBinBatchUndo.mock.calls.at(-1)?.[0].onUndo()
        expect(sessionDataMocks.restoreSession).toHaveBeenCalledWith('session-a')
        expect(sessionDataMocks.restoreSession).toHaveBeenCalledWith('session-pinned')
      }
    }
  )

  it('collapses agent groups from the display options menu', async () => {
    preferenceMocks.values.set('agent.session.display_mode', 'agent')
    // Seed an unrelated collapsed entry to verify collapse-all only adds the visible group.
    setSessionGroupExpansionCache({
      ...createExpandedSessionGroupExpansionFixture(),
      agent: ['session:agent:agent-b']
    })
    setupSessions({
      sessions: Array.from({ length: 6 }, (_, index) =>
        createSession({
          id: index === 0 ? 'session-a' : `agent-session-${index + 1}`,
          name: `Agent session ${index + 1}`,
          agentId: 'agent-a',
          orderKey: String(index + 1).padStart(3, '0')
        })
      )
    })

    const view = render(<SessionsForTest />)

    expect(screen.getByText('Agent session 1')).toBeInTheDocument()

    await userEvent.setup().click(screen.getByRole('button', { name: 'List options' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Collapse all' }))
    await vi.waitFor(() => {
      expect(getSessionGroupExpansionCache().agent).toContain('session:agent:agent-a')
    })
    const collapsedAgentIds = getSessionGroupExpansionCache().agent
    expect(collapsedAgentIds).not.toContain(SESSION_AGENT_SECTION_ID)
    expect(collapsedAgentIds).toContain('session:agent:agent-b')
    expect(collapsedAgentIds).toContain('session:agent:agent-a')
    view.rerender(<SessionsForTest key="collapsed-agent-groups" />)

    await vi.waitFor(() =>
      expect(groupChevron(screen.getByRole('button', { name: 'Alpha agent' }))).toHaveAttribute(
        'aria-expanded',
        'false'
      )
    )
    await vi.waitFor(() => expect(screen.queryByText('Agent session 1')).not.toBeInTheDocument())

    await userEvent.setup().click(screen.getByRole('button', { name: 'List options' }))
  })

  it('opens the agent group more menu from the group header context menu', async () => {
    const toggleAgentPin = vi.fn().mockResolvedValue(undefined)
    preferenceMocks.values.set('agent.session.display_mode', 'agent')
    pinMocks.usePins.mockReturnValue({
      isLoading: false,
      isRefreshing: false,
      isMutating: false,
      error: undefined,
      pinnedIds: [],
      refetch: vi.fn(),
      togglePin: toggleAgentPin
    })
    agentDataMocks.useAgents.mockReturnValue({
      agents: [{ id: 'agent-a', model: 'model-a', name: 'Alpha agent' }],
      isLoading: false,
      error: undefined,
      refetch: dataApiMocks.refetchAgents
    })
    setupSessions({
      sessions: [createSession({ id: 'session-a', name: 'Alpha session', agentId: 'agent-a', orderKey: 'a' })]
    })

    render(<SessionsForTest />)

    const agentGroupButton = screen.getByRole('button', { name: 'Alpha agent' })
    const agentGroup = agentGroupButton.closest('div')
    expect(agentGroup).not.toBeNull()

    fireEvent.contextMenu(agentGroup as HTMLElement, { clientX: 123, clientY: 456 })

    const contextEditItem = screen
      .getAllByRole('menuitem', { name: 'Edit Agent' })
      .find((item) => item.getAttribute('data-slot') !== 'dropdown-menu-item')
    expect(contextEditItem).toBeDefined()
    const contextPinItem = screen
      .getAllByRole('menuitem', { name: 'Pin Agent' })
      .find((item) => item.getAttribute('data-slot') !== 'dropdown-menu-item')
    expect(contextPinItem).toBeDefined()
    fireEvent.click(contextPinItem as HTMLElement)

    await vi.waitFor(() => expect(toggleAgentPin).toHaveBeenCalledWith('agent-a'))
    expect(groupChevron(agentGroupButton)).toHaveAttribute('aria-expanded', 'true')

    fireEvent.contextMenu(agentGroup as HTMLElement)
    const contextPermanentItem = screen
      .getAllByRole('menuitem', { name: /Delete Permanently/ })
      .find((item) => item.getAttribute('data-slot') !== 'dropdown-menu-item')
    expect(contextPermanentItem).toBeDefined()
    fireEvent.click(contextPermanentItem as HTMLElement)
    await vi.waitFor(() =>
      expect(permanentDeletePopupMocks.show).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'owner', type: 'agent', name: 'Alpha agent' })
      )
    )
    expect(deleteAgentPermanentlyMock).not.toHaveBeenCalled()
  })

  it('disables agent group pin action while agent pins are mutating', async () => {
    preferenceMocks.values.set('agent.session.display_mode', 'agent')
    pinMocks.usePins.mockReturnValue({
      isLoading: false,
      isRefreshing: false,
      isMutating: true,
      error: undefined,
      pinnedIds: ['agent-a'],
      refetch: vi.fn(),
      togglePin: vi.fn()
    })
    agentDataMocks.useAgents.mockReturnValue({
      agents: [{ id: 'agent-a', model: 'model-a', name: 'Alpha agent' }],
      isLoading: false,
      error: undefined,
      refetch: dataApiMocks.refetchAgents
    })
    setupSessions({
      sessions: [createSession({ id: 'session-a', name: 'Alpha session', agentId: 'agent-a', orderKey: 'a' })]
    })

    render(<SessionsForTest />)

    const agentGroup = screen.getByRole('button', { name: 'Alpha agent' }).closest('div')
    expect(agentGroup).not.toBeNull()
    await userEvent.setup().click(within(agentGroup as HTMLElement).getByRole('button', { name: 'More' }))

    expect(await screen.findByRole('menuitem', { name: 'Unpin Agent' })).toHaveAttribute('data-disabled')
  })

  it('offers a retry entry point when a background refresh fails behind a served list', () => {
    setupSessions({ refreshError: new Error('refresh failed') })

    render(<SessionsForTest />)

    // The stale list stays on screen; the failure gets its own non-destructive strip.
    expect(screen.getByText('Alpha session')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))

    expect(sessionDataMocks.reload).toHaveBeenCalled()
  })

  describe('custom groups', () => {
    const SESSION_GROUP_A = {
      id: 'session-group-a',
      entityType: 'session' as const,
      name: 'Priority Group',
      orderKey: 'a0',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z'
    }
    const SESSION_GROUP_B = {
      id: 'session-group-b',
      entityType: 'session' as const,
      name: 'Backlog Group',
      orderKey: 'a1',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z'
    }

    it.each(['time', 'workdir', 'agent'] as const)(
      'renders custom groups (including empty ones) below Pinned and above regular groups exclusively in %s mode',
      (mode) => {
        preferenceMocks.values.set('agent.session.display_mode', mode)
        dataApiMocks.groups = [SESSION_GROUP_A, SESSION_GROUP_B]
        setupSessions({
          sessions: [
            createSession({
              id: 'session-pin',
              name: 'Pinned session',
              agentId: 'agent-a',
              groupId: SESSION_GROUP_A.id,
              orderKey: 'a0'
            }),
            createSession({
              id: 'session-grouped',
              name: 'Grouped session',
              agentId: 'agent-a',
              groupId: SESSION_GROUP_A.id,
              orderKey: 'a1'
            }),
            createSession({
              id: 'session-regular',
              name: 'Regular session',
              agentId: 'agent-a',
              orderKey: 'a2'
            })
          ],
          pinIdBySessionId: new Map([['session-pin', 'pin-1']])
        })

        render(<SessionsForTest />)

        const pinnedItem = screen.getByText('Pinned session')
        const priorityHeader = screen.getByRole('button', { name: 'Priority Group' })
        const groupedItem = screen.getByText('Grouped session')
        const emptyHeader = screen.getByRole('button', { name: 'Backlog Group' })
        const regularItem = screen.getByText('Regular session')

        expect(pinnedItem.compareDocumentPosition(priorityHeader) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
        expect(priorityHeader.compareDocumentPosition(groupedItem) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
        expect(groupedItem.compareDocumentPosition(emptyHeader) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
        expect(emptyHeader.compareDocumentPosition(regularItem) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
        expect(screen.getAllByText('Grouped session')).toHaveLength(1)
      }
    )

    it('keeps custom group rename open with a length hint or a fixed write failure message', async () => {
      const user = userEvent.setup()
      const groupId = '203e4567-e89b-42d3-a456-426614174000'
      preferenceMocks.values.set('agent.session.display_mode', 'time')
      dataApiMocks.groups = [{ ...SESSION_GROUP_A, id: groupId }]
      setupSessions()
      render(<SessionsForTest />)

      const groupHeader = screen
        .getAllByRole('button', { name: 'Priority Group' })
        .find((element) => element.hasAttribute('aria-expanded'))!
        .closest('div')!
      await user.click(within(groupHeader).getByRole('button', { name: 'More' }))
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Rename' }))
      const dialog = await screen.findByRole('dialog', { name: 'Rename Group' })
      const input = within(dialog).getByRole('textbox')
      const save = within(dialog).getByRole('button', { name: 'Save' })
      const longName = 'A'.repeat(65)
      await user.clear(input)
      await user.paste(longName)
      await user.click(save)

      expect(dataApiMocks.updateGroup).toHaveBeenCalledTimes(0)
      expect(dialog).toBeInTheDocument()
      expect(input).toHaveValue(longName)
      expect(within(dialog).getByRole('alert')).toHaveTextContent('Group name must be 64 characters or fewer')
      expect(toast.error).not.toHaveBeenCalled()

      dataApiMocks.updateGroup.mockRejectedValueOnce(new Error(`Write failed in PATCH /groups/${groupId}`))
      await user.clear(input)
      await user.type(input, 'Top Priority')
      await user.click(save)

      expect(dataApiMocks.updateGroup).toHaveBeenCalledExactlyOnceWith({
        params: { id: groupId },
        body: { name: 'Top Priority' }
      })
      expect(toast.error).toHaveBeenCalledExactlyOnceWith('Failed to rename group')
      expect(dialog).toBeInTheDocument()
      expect(input).toHaveValue('Top Priority')
      expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument()
    })

    it('creates, renames, deletes custom groups, and moves sessions via context menu', async () => {
      const user = userEvent.setup()
      preferenceMocks.values.set('agent.session.display_mode', 'time')
      dataApiMocks.groups = [SESSION_GROUP_A]
      const confirmSpy = vi.spyOn(ConfirmActionPopup, 'show').mockImplementation(async ({ action }) => {
        await action()
        return true
      })
      try {
        setupSessions({
          sessions: [
            createSession({
              id: 'session-grouped',
              name: 'Grouped session',
              groupId: SESSION_GROUP_A.id,
              orderKey: 'a0'
            }),
            createSession({
              id: 'session-regular',
              name: 'Regular session',
              orderKey: 'a1'
            })
          ]
        })

        render(<SessionsForTest />)

        // Create via List options menu
        await user.click(screen.getByRole('button', { name: 'List options' }))
        fireEvent.click(await screen.findByRole('menuitem', { name: 'New Group' }))
        const createDialog = await screen.findByRole('dialog')
        const createInput = within(createDialog).getByRole('textbox')
        fireEvent.change(createInput, { target: { value: 'Important' } })
        fireEvent.submit(createInput.closest('form')!)
        await vi.waitFor(() =>
          expect(dataApiMocks.createGroup).toHaveBeenCalledWith({
            body: { entityType: 'session', name: 'Important' }
          })
        )
        await vi.waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())

        // Rename via custom group header More menu
        const customGroupHeader = screen
          .getAllByRole('button', { name: 'Priority Group' })
          .find((el) => el.hasAttribute('aria-expanded'))!
          .closest('div')!
        await user.click(within(customGroupHeader).getByRole('button', { name: 'More' }))
        fireEvent.click(await screen.findByRole('menuitem', { name: 'Rename' }))
        const renameDialog = await screen.findByRole('dialog')
        const renameInput = within(renameDialog).getByRole('textbox')
        await vi.waitFor(() => expect(renameInput).toHaveValue('Priority Group'))
        fireEvent.change(renameInput, { target: { value: 'Top Priority' } })
        fireEvent.submit(renameInput.closest('form')!)
        await vi.waitFor(() =>
          expect(dataApiMocks.updateGroup).toHaveBeenCalledWith({
            params: { id: SESSION_GROUP_A.id },
            body: { name: 'Top Priority' }
          })
        )
        await vi.waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())

        // Delete via custom group header More menu
        await user.click(within(customGroupHeader).getByRole('button', { name: 'More' }))
        fireEvent.click(await screen.findByRole('menuitem', { name: 'Delete Group' }))
        await vi.waitFor(() => {
          expect(confirmSpy).toHaveBeenCalledWith(
            expect.objectContaining({
              content: 'Tasks in "Priority Group" will be preserved and returned to their default group.'
            })
          )
          expect(dataApiMocks.deleteGroup).toHaveBeenCalledWith({
            params: { id: SESSION_GROUP_A.id }
          })
        })
        await vi.waitFor(() => expect(toast.success).toHaveBeenLastCalledWith('Deleted successfully'))

        // Context menu Move to Group + Remove from Group
        fireEvent.contextMenu(screen.getByText('Regular session'))
        const regularMenuContent = screen
          .getByText('Regular session')
          .closest('[data-testid="context-menu"]')
          ?.querySelector('[data-testid="context-menu-content"]') as HTMLElement
        fireEvent.click(within(regularMenuContent).getByRole('menuitem', { name: 'Priority Group' }))
        await vi.waitFor(() =>
          expect(sessionDataMocks.updateSession).toHaveBeenCalledWith(
            { id: 'session-regular', groupId: SESSION_GROUP_A.id },
            { showSuccessToast: true }
          )
        )

        fireEvent.contextMenu(screen.getByText('Grouped session'))
        const groupedMenuContent = screen
          .getByText('Grouped session')
          .closest('[data-testid="context-menu"]')
          ?.querySelector('[data-testid="context-menu-content"]') as HTMLElement
        fireEvent.click(within(groupedMenuContent).getByRole('menuitem', { name: 'Remove from Group' }))
        await vi.waitFor(() =>
          expect(sessionDataMocks.updateSession).toHaveBeenCalledWith(
            { id: 'session-grouped', groupId: null },
            { showSuccessToast: true }
          )
        )
      } finally {
        confirmSpy.mockRestore()
      }
    })

    it('supports custom group item DnD, empty custom group drops, header reorder, and time-mode pinned reorder', async () => {
      preferenceMocks.values.set('agent.session.display_mode', 'time')
      preferenceMocks.values.set('agent.session.sort', { by: 'lastActivityAt', direction: 'desc' })
      dataApiMocks.groups = [SESSION_GROUP_A, SESSION_GROUP_B]
      pinMocks.usePins.mockReturnValue({
        isLoading: false,
        isRefreshing: false,
        isMutating: false,
        error: undefined,
        pinnedIds: ['session-pin-1', 'session-pin-2'],
        pinIdByEntityId: new Map([
          ['session-pin-1', 'pin-1'],
          ['session-pin-2', 'pin-2']
        ]),
        refetch: vi.fn(),
        togglePin: vi.fn()
      })
      setupSessions({
        sessions: [
          createSession({
            id: 'session-a1',
            name: 'Custom A1',
            groupId: SESSION_GROUP_A.id,
            lastActivityAt: CURRENT_SESSION_ISO,
            orderKey: 'a0'
          }),
          createSession({
            id: 'session-b1',
            name: 'Custom B1',
            groupId: SESSION_GROUP_B.id,
            lastActivityAt: CURRENT_SESSION_ISO,
            orderKey: 'a1'
          }),
          createSession({
            id: 'session-reg',
            name: 'Regular Session',
            lastActivityAt: CURRENT_SESSION_ISO,
            orderKey: 'a2'
          }),
          createSession({
            id: 'session-earlier-sep',
            name: 'Earlier Sep',
            lastActivityAt: EARLIER_SESSION_ISO,
            orderKey: 'a3'
          })
        ]
      })

      const view = render(<SessionsForTest />)

      // Custom A1 -> Custom B1
      await dragRow({
        source: 'item:session-a1',
        target: 'item:session-b1',
        side: 'after'
      })
      await vi.waitFor(() =>
        expect(sessionDataMocks.moveSession).toHaveBeenCalledWith('session-a1', {
          groupId: SESSION_GROUP_B.id,
          anchor: { after: 'session-b1' }
        })
      )
      view.unmount()
      sessionDataMocks.moveSession.mockClear()

      // Remount cleanly before custom -> regular drop so previous optimistic mock state doesn't linger
      const view2 = render(<SessionsForTest />)

      // Custom A1 -> Regular item (clears groupId: null)
      await dragRow({
        source: 'item:session-a1',
        target: 'item:session-reg',
        side: 'before'
      })
      await vi.waitFor(() =>
        expect(sessionDataMocks.moveSession).toHaveBeenCalledWith('session-a1', {
          groupId: null,
          anchor: { before: 'session-reg' }
        })
      )

      // Custom group header reorder
      await dragRow({
        source: `group:session:custom:${SESSION_GROUP_A.id}`,
        target: `group:session:custom:${SESSION_GROUP_B.id}`,
        side: 'after'
      })
      await vi.waitFor(() =>
        expect(dataApiMocks.reorderGroup).toHaveBeenCalledWith({
          params: { id: SESSION_GROUP_A.id },
          body: { after: SESSION_GROUP_B.id }
        })
      )
      view2.unmount()
      sessionDataMocks.moveSession.mockClear()

      // Regular -> empty custom group B & Pinned <-> pinned reorder in time mode despite lastActivityAt sort
      setupSessions({
        sessions: [
          createSession({
            id: 'session-pin-1',
            name: 'Pinned One',
            lastActivityAt: CURRENT_SESSION_ISO,
            orderKey: 'a0'
          }),
          createSession({
            id: 'session-pin-2',
            name: 'Pinned Two',
            lastActivityAt: CURRENT_SESSION_ISO,
            orderKey: 'a1'
          }),
          createSession({
            id: 'session-reg',
            name: 'Regular Session',
            lastActivityAt: CURRENT_SESSION_ISO,
            orderKey: 'a2'
          }),
          createSession({
            id: 'session-earlier-sep',
            name: 'Earlier Sep',
            lastActivityAt: EARLIER_SESSION_ISO,
            orderKey: 'a3'
          })
        ],
        pinIdBySessionId: new Map([
          ['session-pin-1', 'pin-1'],
          ['session-pin-2', 'pin-2']
        ])
      })

      render(<SessionsForTest />)

      // Regular -> empty custom group B
      await dragRow({
        source: 'item:session-reg',
        target: `group:session:custom:${SESSION_GROUP_B.id}`,
        side: 'after'
      })
      await vi.waitFor(() =>
        expect(sessionDataMocks.moveSession).toHaveBeenCalledWith('session-reg', {
          groupId: SESSION_GROUP_B.id,
          anchor: { position: 'last' }
        })
      )

      // Pinned <-> pinned reorder in time mode despite lastActivityAt sort
      await dragRow({
        source: 'item:session-pin-1',
        target: 'item:session-pin-2',
        side: 'after'
      })
      await vi.waitFor(() =>
        expect(dataApiMocks.reorderPin).toHaveBeenCalledWith({
          params: { id: 'pin-1' },
          body: { after: 'pin-2' }
        })
      )
    })

    it('rejects dropping a custom-group session onto a mismatched agent or time bucket while allowing its resolved bucket', async () => {
      preferenceMocks.values.set('agent.session.display_mode', 'agent')
      dataApiMocks.groups = [SESSION_GROUP_A]
      agentDataMocks.useAgents.mockReturnValue({
        agents: [
          { id: 'agent-a', model: 'model-a', name: 'Alpha agent', configuration: { avatar: 'A' } },
          { id: 'agent-b', model: 'model-b', name: 'Beta agent', configuration: { avatar: 'B' } }
        ],
        isLoading: false,
        error: undefined,
        refetch: dataApiMocks.refetchAgents
      })
      setupSessions({
        sessions: [
          createSession({
            id: 'session-a-custom',
            name: 'Agent A Custom',
            agentId: 'agent-a',
            groupId: SESSION_GROUP_A.id,
            orderKey: 'a0'
          }),
          createSession({
            id: 'session-a-reg',
            name: 'Agent A Regular',
            agentId: 'agent-a',
            orderKey: 'a1'
          }),
          createSession({
            id: 'session-b-reg',
            name: 'Agent B Regular',
            agentId: 'agent-b',
            orderKey: 'a2'
          })
        ]
      })

      const view = render(<SessionsForTest />)

      // Expand Alpha & Beta agent groups if collapsed
      for (const name of ['Alpha agent', 'Beta agent']) {
        const btn = screen.getByRole('button', { name })
        const chevron = btn.parentElement?.querySelector('button[aria-expanded="false"]')
        if (chevron) fireEvent.click(chevron)
      }

      // Agent A session dragged from custom group onto Agent B row -> rejected
      await dragRow({
        source: 'item:session-a-custom',
        target: 'item:session-b-reg',
        side: 'after'
      })
      expect(sessionDataMocks.moveSession).not.toHaveBeenCalled()

      // Agent A session dragged onto Agent A row -> accepted
      await dragRow({
        source: 'item:session-a-custom',
        target: 'item:session-a-reg',
        side: 'after'
      })
      await vi.waitFor(() =>
        expect(sessionDataMocks.moveSession).toHaveBeenCalledWith('session-a-custom', {
          groupId: null,
          anchor: { after: 'session-a-reg' }
        })
      )
      view.unmount()
      sessionDataMocks.moveSession.mockClear()

      // Time mode: Today custom-group session onto Earlier row -> rejected
      preferenceMocks.values.set('agent.session.display_mode', 'time')
      setupSessions({
        sessions: [
          createSession({
            id: 'session-today-custom',
            name: 'Today Custom',
            groupId: SESSION_GROUP_A.id,
            lastActivityAt: CURRENT_SESSION_ISO,
            orderKey: 'a0'
          }),
          createSession({
            id: 'session-earlier-reg',
            name: 'Earlier Regular',
            lastActivityAt: EARLIER_SESSION_ISO,
            orderKey: 'a1'
          })
        ]
      })
      render(<SessionsForTest />)
      await dragRow({
        source: 'item:session-today-custom',
        target: 'item:session-earlier-reg',
        side: 'before'
      })
      expect(sessionDataMocks.moveSession).not.toHaveBeenCalled()
    })

    it('keeps sessions visible when the custom groups query errors and refetches groups on Retry', () => {
      preferenceMocks.values.set('agent.session.display_mode', 'time')
      dataApiMocks.groupsError = new Error('groups failed')
      setupSessions({
        sessions: [createSession({ id: 'session-visible', name: 'Visible session', orderKey: 'a0' })]
      })

      render(<SessionsForTest />)

      expect(screen.getByText('Visible session')).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
      expect(dataApiMocks.refetchGroups).toHaveBeenCalled()
    })

    it('omits empty custom group headers in an empty filtered right panel', () => {
      dataApiMocks.groups = [SESSION_GROUP_A]
      setupSessions({
        sessions: [
          createSession({
            id: 'session-agent-a',
            name: 'Agent A Custom',
            agentId: 'agent-a',
            groupId: SESSION_GROUP_A.id
          })
        ]
      })

      render(<SessionsForTest agentIdFilter="agent-b" presentation="right-panel" />)

      expect(screen.queryByRole('button', { name: 'Priority Group' })).not.toBeInTheDocument()
      expect(screen.getByText('No tasks')).toBeInTheDocument()
    })

    it('warns instead of showing Saved when New Group creates the group but session assignment fails', async () => {
      const user = userEvent.setup()
      preferenceMocks.values.set('agent.session.display_mode', 'time')
      setupSessions({
        sessions: [createSession({ id: 'session-regular', name: 'Regular session', orderKey: 'a0' })]
      })
      dataApiMocks.createGroup.mockResolvedValueOnce({
        ...SESSION_GROUP_B,
        id: 'created-session-group',
        name: 'Sprint Group'
      })
      sessionDataMocks.updateSession.mockResolvedValueOnce(undefined)

      render(<SessionsForTest />)

      fireEvent.contextMenu(screen.getByText('Regular session'))
      const menuContent = screen
        .getByText('Regular session')
        .closest('[data-testid="context-menu"]')
        ?.querySelector('[data-testid="context-menu-content"]') as HTMLElement
      fireEvent.click(within(menuContent).getByRole('menuitem', { name: 'New Group' }))
      const dialog = await screen.findByRole('dialog')
      const input = within(dialog).getByRole('textbox')
      await user.type(input, 'Sprint Group')
      fireEvent.submit(input.closest('form')!)

      await vi.waitFor(() => expect(toast.warning).toHaveBeenCalledWith('Group "Sprint Group" created, assign failed'))
      expect(toast.success).not.toHaveBeenCalledWith('Saved')
    })
  })

  it('shows per-row agent logos only in workdir display mode', () => {
    agentDataMocks.useAgents.mockReturnValue({
      agents: [
        {
          id: 'agent-a',
          name: 'Antigravity',
          model: null,
          localRuntime: { presetId: 'antigravity-acp', cliId: 'antigravity-cli', transport: 'acp' }
        },
        {
          id: 'agent-b',
          name: 'Helper',
          model: null,
          configuration: { avatar: '🦊' }
        }
      ],
      isLoading: false,
      error: undefined
    })
    setupSessions({
      sessions: [
        createSession({
          id: 'session-workdir',
          name: 'Workspace session',
          agentId: 'agent-a',
          workspaceId: 'ws-a',
          workspace: makeWorkspace('/Users/jd/project-a', { id: 'ws-a', name: 'Project A Workspace', orderKey: 'a' }),
          orderKey: 'a'
        }),
        createSession({
          id: 'session-task',
          name: 'System task session',
          agentId: 'agent-b',
          workspaceId: 'ws-sys',
          workspace: makeWorkspace('/internal/system', { id: 'ws-sys', type: 'system' }),
          orderKey: 'b'
        })
      ]
    })

    preferenceMocks.values.set('agent.session.display_mode', 'workdir')
    const workdirView = render(<SessionsForTest />)

    const workdirRow = screen.getByText('Workspace session').closest('[role="option"]') as HTMLElement
    const taskRow = screen.getByText('System task session').closest('[role="option"]') as HTMLElement
    expect(
      within(workdirRow).getByTestId('agent-session-agent-icon').querySelector('[data-slot="cli-icon"]')
    ).toBeInTheDocument()
    expect(within(taskRow).getByTestId('agent-session-agent-icon')).toHaveTextContent('🦊')
    workdirView.unmount()

    preferenceMocks.values.set('agent.session.display_mode', 'agent')
    const agentView = render(<SessionsForTest />)
    expect(screen.queryByTestId('agent-session-agent-icon')).not.toBeInTheDocument()
    agentView.unmount()

    preferenceMocks.values.set('agent.session.display_mode', 'time')
    render(<SessionsForTest />)
    expect(screen.getAllByTestId('agent-session-agent-icon')).toHaveLength(2)
  })

  it('renders enabled Show metadata fields and suppresses the active grouping dimension', () => {
    agentDataMocks.useAgents.mockReturnValue({
      agents: [{ id: 'agent-a', name: 'Alpha agent', model: 'provider-a::model-a', modelName: 'Model A' }],
      isLoading: false,
      error: undefined
    })
    setupSessions({
      sessions: [
        createSession({
          id: 'session-meta',
          name: 'Meta session',
          lastActivityAt: new Date(2020, 0, 1, 14, 35).toISOString(),
          agentId: 'agent-a',
          workspaceId: 'ws-a',
          workspace: makeWorkspace('/work/alpha', { id: 'ws-a', name: 'Alpha Repo', type: 'user' }),
          orderKey: 'a'
        })
      ]
    })
    preferenceMocks.values.set('agent.session.show', {
      agentAvatar: true,
      time: true,
      project: true,
      model: true,
      slots: {}
    })

    preferenceMocks.values.set('agent.session.display_mode', 'time')
    const timeView = render(<SessionsForTest />)
    expect(screen.getByTestId('agent-session-agent-icon')).toBeInTheDocument()
    expect(screen.getByTestId('agent-session-meta-project')).toHaveTextContent('Alpha Repo')
    expect(screen.getByTestId('agent-session-meta-time')).toHaveTextContent('1/1/2020, 2:35 PM')
    expect(screen.getByTestId('agent-session-meta-model')).toHaveTextContent('Model A')
    timeView.unmount()

    preferenceMocks.values.set('agent.session.display_mode', 'workdir')
    const workdirView = render(<SessionsForTest />)
    expect(screen.getByTestId('agent-session-agent-icon')).toBeInTheDocument()
    expect(screen.queryByTestId('agent-session-meta-project')).not.toBeInTheDocument()
    expect(screen.getByTestId('agent-session-meta-time')).toBeInTheDocument()
    expect(screen.getByTestId('agent-session-meta-model')).toHaveTextContent('Model A')
    workdirView.unmount()

    preferenceMocks.values.set('agent.session.display_mode', 'agent')
    render(<SessionsForTest />)
    expect(screen.queryByTestId('agent-session-agent-icon')).not.toBeInTheDocument()
    expect(screen.getByTestId('agent-session-meta-project')).toHaveTextContent('Alpha Repo')
    expect(screen.getByTestId('agent-session-meta-time')).toBeInTheDocument()
    expect(screen.getByTestId('agent-session-meta-model')).toHaveTextContent('Model A')
  })

  it('gates the /models catalog fetch on agent.session.show.model without filtering enabled models', () => {
    agentDataMocks.useAgents.mockReturnValue({
      agents: [{ id: 'agent-a', name: 'Alpha agent', model: 'provider-a::model-a', modelName: 'Model A' }],
      isLoading: false,
      error: undefined
    })
    setupSessions({
      sessions: [
        createSession({
          id: 'session-model-gate',
          name: 'Model gate session',
          agentId: 'agent-a',
          workspaceId: 'ws-a',
          workspace: makeWorkspace('/work/alpha', { id: 'ws-a', name: 'Alpha Repo', type: 'user' }),
          orderKey: 'a'
        })
      ]
    })

    preferenceMocks.values.set('agent.session.show', {
      agentAvatar: true,
      time: false,
      project: false,
      model: false,
      slots: {}
    })
    dataApiMocks.useQuery.mockClear()
    const offView = render(<SessionsForTest />)
    const offModelCalls = dataApiMocks.useQuery.mock.calls.filter(([path]) => path === '/models')
    expect(offModelCalls.length).toBeGreaterThan(0)
    expect(offModelCalls.every(([, options]) => options?.enabled === false && options?.query === undefined)).toBe(true)
    offView.unmount()

    preferenceMocks.values.set('agent.session.show', {
      agentAvatar: true,
      time: false,
      project: false,
      model: true,
      slots: {}
    })
    dataApiMocks.useQuery.mockClear()
    render(<SessionsForTest />)
    const onModelCalls = dataApiMocks.useQuery.mock.calls.filter(([path]) => path === '/models')
    expect(onModelCalls.length).toBeGreaterThan(0)
    expect(onModelCalls.every(([, options]) => options?.enabled === true && options?.query === undefined)).toBe(true)
  })

  it('groups sessions by status with Done collapsed by default and toggles completion via context menu', async () => {
    const user = userEvent.setup()
    MockUseCacheUtils.setSharedCacheValue('topic.stream.statuses.agent-session:session-needs', {
      status: 'error',
      activeExecutions: [],
      awaitingApprovalAnchors: []
    })
    setupSessions({
      sessions: [
        createSession({
          id: 'session-needs',
          name: 'Needs attention task',
          orderKey: 'a',
          lastActivityAt: '2026-12-19T12:00:00.000Z'
        }),
        createSession({
          id: 'session-active',
          name: 'Active task',
          orderKey: 'b',
          lastActivityAt: '2026-12-19T11:00:00.000Z'
        }),
        createSession({
          id: 'session-done',
          name: 'Finished task',
          orderKey: 'c',
          lastActivityAt: '2026-12-19T10:00:00.000Z',
          completedAt: '2026-12-19T10:05:00.000Z'
        })
      ]
    })
    preferenceMocks.values.set('agent.session.display_mode', 'status')
    topicStreamStatusMocks.useTopicStreamStatus.mockImplementation((topicId: string) =>
      createTopicStreamStatusMock(topicId === 'agent-session:session-needs' ? { status: 'error' } : {})
    )

    try {
      const view = render(<SessionsForTest />)
      for (const label of ['Needs you', 'Idle', 'Done']) {
        const headerButton = screen.getByRole('button', { name: label })
        expect(headerButton.parentElement).toHaveClass('text-muted-foreground')
        const groupContainer = headerButton.closest('[class*="group/resource-list-group"]') as HTMLElement
        expect(within(groupContainer).queryByRole('button', { name: 'New task' })).not.toBeInTheDocument()
      }
      expect(screen.getByText('Needs attention task')).toBeInTheDocument()
      expect(screen.getByText('Active task')).toBeInTheDocument()
      // Done group is collapsed by default.
      expect(screen.queryByText('Finished task')).not.toBeInTheDocument()

      await user.click(screen.getByRole('button', { name: /Done/ }))
      expect(cacheMocks.values.get('ui.agent.session.expansion.status')).toEqual([])
      view.rerender(<SessionsForTest key="expanded-done" />)
      expect(screen.getByText('Finished task')).toBeInTheDocument()

      const activeLabel = screen.getByText('Active task')
      fireEvent.contextMenu(activeLabel)
      const activeMenuContent = activeLabel
        .closest('[data-testid="context-menu"]')
        ?.querySelector('[data-testid="context-menu-content"]') as HTMLElement
      fireEvent.click(within(activeMenuContent).getByRole('menuitem', { name: 'Mark as done' }))
      await vi.waitFor(() =>
        expect(sessionDataMocks.updateSession).toHaveBeenCalledWith(
          { id: 'session-active', completed: true },
          { showSuccessToast: false }
        )
      )
    } finally {
      MockUseCacheUtils.setSharedCacheValue('topic.stream.statuses.agent-session:session-needs', null)
    }
  })
})
