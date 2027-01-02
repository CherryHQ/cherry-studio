import { basename } from 'node:path'

import { MockCacheUtils } from '@test-mocks/renderer/CacheService'
import { createFollowupQueueHarness } from '@test-mocks/renderer/followupQueue'
import { MockUseCacheUtils } from '@test-mocks/renderer/useCache'
import { MockUseDataApiUtils } from '@test-mocks/renderer/useDataApi'
import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createInstance } from 'i18next'
import { type ComponentProps, type ReactNode, useEffect, useRef, useState } from 'react'
import type * as ReactI18nextModule from 'react-i18next'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import { MODALITY } from '@cherrystudio/provider-registry'
import * as ui from '@cherrystudio/ui'
import { Button } from '@cherrystudio/ui/components/primitives/button'
import { Popover, PopoverContent, PopoverTrigger } from '@cherrystudio/ui/components/primitives/popover'
import { RadioGroup, RadioGroupItem } from '@cherrystudio/ui/components/primitives/radio-group'
import { cacheService } from '@data/CacheService'
import { dataApiService } from '@data/DataApiService'
import { ChatSidePaddingProvider } from '@renderer/components/chat/layout/ChatLayoutModeContext'
import { KeepAliveActivity } from '@renderer/components/layout/KeepAliveActivity'
import type * as ModelSpeedControlModule from '@renderer/components/ModelSpeedControl'
import SendMessageButton from '@renderer/components/SendMessageButton'
import { TabIdContext } from '@renderer/hooks/tab'
import type { CherryCloudQuotaExhaustion } from '@renderer/hooks/useCherryCloudQuotaExhaustion'
import { MinimalModeContext } from '@renderer/hooks/useMinimalMode'
import enUs from '@renderer/i18n/locales/en-us.json'
import zhCn from '@renderer/i18n/locales/zh-cn.json'
import { handOffAgentDraft } from '@renderer/services/agentDraftHandoff'
import { agentWorkspaceProvisioningService } from '@renderer/services/AgentWorkspaceProvisioningService'
import { composerDraftService } from '@renderer/services/ComposerDraftService'
import { attachGeneratedText, EVENT_NAMES, EventEmitter } from '@renderer/services/EventService'
import { popup } from '@renderer/services/popup'
import { toast } from '@renderer/services/toast'
import { dictationService, voiceTargetManager } from '@renderer/services/voice'
import type { FileMetadata } from '@renderer/types/file'
import { anyFileExt, excludeFileExt, isSupportedExtension } from '@renderer/utils/file'
import type { ComposerAttachment } from '@renderer/utils/message/composerAttachment'
import {
  AGENT_SESSION_RUNTIME_CONTROLS_CACHE_KEY,
  type AgentSessionRuntimeControls
} from '@shared/ai/agentSessionRuntimeControls'
import { AGENT_SESSION_SLASH_COMMANDS_CACHE_KEY } from '@shared/ai/agentSessionSlashCommands'
import { COMPOSER_FOLLOWUP_ACCEPTANCE_CACHE_KEY } from '@shared/ai/composerFollowups'
import type { LocalAgentSelection } from '@shared/ai/localAgent'
import type { AgentConfiguration } from '@shared/data/api/schemas/agents'
import type { ContextUsageDisplayFormat } from '@shared/data/preference/preferenceTypes'
import { getDefaultValue } from '@shared/data/preference/preferenceUtils'
import type { KnowledgeBase } from '@shared/data/types/knowledge'
import type { FileUIPart } from '@shared/data/types/message'
import { createUniqueModelId, type Model, MODEL_CAPABILITY } from '@shared/data/types/model'
import { type AbsoluteFilePath, FILE_TYPE } from '@shared/types/file'
import type { LocalSkill } from '@shared/types/skill'

import { installSyncRafMock } from '../../../../../../tests/__mocks__/requestAnimationFrame'
import * as ComposerDraftModule from '../../composerDraft'
import type { ComposerSurfaceProps } from '../../ComposerSurface'
import { COMPOSER_TOKEN_NODE_NAME } from '../../ComposerTokenNode'
import type { ComposerSerializedToken } from '../../tokens'
import type { ComposerToolLauncher } from '../../toolLauncher'
import type { ComposerToolFooterAction } from '../../toolLauncher'
import {
  ComposerToolProvider,
  useComposerToolProviderDispatch,
  useComposerToolProviderState
} from '../../tools/ComposerToolProvider'
import { AgentComposerStateProvider } from '../agent/AgentComposerStateContext'
import { useAgentResourceMentionSource } from '../agent/useAgentResourceMentionSource'
import AgentComposerImpl, {
  AgentHomeComposer as AgentHomeComposerImpl,
  MissingAgentHomeComposer
} from '../AgentComposer'

type SpeedControlProps = ComponentProps<typeof ModelSpeedControlModule.ModelSpeedControl> &
  Required<
    Pick<ComponentProps<typeof ModelSpeedControlModule.ModelSpeedControl>, 'onServiceTierChange' | 'onFastModeChange'>
  >

const mocks = vi.hoisted(() => ({
  translate: undefined as ((key: string, fallback?: string) => string) | undefined,
  contextUsageFormat: undefined as ContextUsageDisplayFormat | undefined,
  quotaExhaustion: null as CherryCloudQuotaExhaustion | null,
  exhaustedTargets: new Set<string>(),
  availabilityRevision: 1,
  screenshotEnabled: false,
  renderAsMarkdown: false,
  promptSuggestionsEnabled: false,
  screenshotListeners: new Map<string, (payload: any) => void>(),
  draftText: 'hello',
  useRealToolState: false,
  draftTokens: undefined as ComposerSerializedToken[] | undefined,
  files: [] as (FileMetadata | ComposerAttachment)[],
  selectedKnowledgeBases: [] as KnowledgeBase[],
  knowledgeBases: [] as KnowledgeBase[],
  knowledgeBasesLoading: false,
  agentKnowledgeBaseIds: [] as string[],
  agentConfiguration: {} as AgentConfiguration,
  modelResult: undefined as Model | undefined,
  sendMessage: vi.fn(),
  stop: vi.fn(),
  listDirectory: vi.fn(),
  listDirectoryEntries: vi.fn(),
  createInternalEntry: vi.fn(),
  getPhysicalPath: vi.fn(),
  ipcApiRequest: vi.fn(),
  updateAgent: vi.fn(),
  updateModel: vi.fn(),
  updateSession: vi.fn(),
  reassignSessionAgent: vi.fn(),
  executeCommand: vi.fn(),
  setFiles: vi.fn(),
  setSelectedKnowledgeBases: vi.fn(),
  inputAdapterFocus: vi.fn(),
  surfaceFocus: vi.fn(),
  quickPanelOpen: vi.fn(),
  pinnedToolIds: ['composer:new-session', 'skills'] as string[],
  pinnedLauncherIds: [] as readonly string[],
  toolLaunchers: [] as ComposerToolLauncher[],
  toolLaunchersVersion: 0,
  reconcileTokens: vi.fn(),
  insertToken: vi.fn(),
  replaceDraft: vi.fn(),
  toggleExpanded: vi.fn(),
  availableSkills: [] as LocalSkill[],
  availableSkillsLoading: false,
  availableSkillsError: null as string | null,
  availableSkillsRefresh: vi.fn(),
  openResourceEditDialog: vi.fn(),
  registeredLaunchers: new Map<string, ComposerToolLauncher[]>(),
  registeredFooterActions: new Map<string, ComposerToolFooterAction[]>(),
  optionalQuickPanel: null as { isVisible: boolean; symbol: string; updateList: (items: unknown) => void } | null,
  surfaceProps: undefined as ComposerSurfaceProps | undefined,
  getDraft: vi.fn(),
  derivedToolState: undefined as
    | { couldAddImageFile: boolean; extensions: string[]; selectableKnowledgeBases?: KnowledgeBase[] }
    | undefined,
  shortcutHandlers: new Map<string, () => void>(),
  shortcutOptions: new Map<string, Record<string, unknown> | undefined>(),
  topicFulfilled: false,
  markTopicSeen: vi.fn(),
  ipcListeners: new Map<string, (payload: unknown) => void>(),
  ipcOn: vi.fn(),
  sessionLayout: undefined as string | undefined,
  runtimeHostProps: undefined as
    | {
        assistant?: { modelId?: string | null }
        model?: Model
        session?: {
          agentId?: string
          localPermission?: { mode?: unknown; disabled?: boolean }
        }
      }
    | undefined,
  useRealSpeedControl: false,
  speedControlProps: undefined as SpeedControlProps | undefined,
  sessionWorkspaceId: 'workspace-1',
  sessionWorkspaceName: 'Workspace 1',
  sessionWorkspacePath: '/workspace',
  runtimeProviderMounts: 0,
  runtimeProviderUnmounts: 0,
  providerNames: {} as Record<string, string>
}))

const followupQueue = createFollowupQueueHarness()
const wireFollowupQueueToAgentSend = (send: (...args: any[]) => unknown) => {
  followupQueue.setDispatcher(
    async (_topicId, item) =>
      (await send({ text: item.payload.text }, { body: { agentId: 'agent-1', sessionId: 'session-1' } })) !== false
  )
}

const originalResizeObserver = globalThis.ResizeObserver
let restoreRequestAnimationFrame: (() => void) | undefined

const seedInputHistory = (items: string[]) => {
  MockUseCacheUtils.setPersistCacheValue('ui.composer.input_history', items)
}

function createDeferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise
  })
  return { promise, resolve }
}

const createSerializedFolderToken = (folderPath: string): ComposerSerializedToken => ({
  id: `folder:${folderPath}`,
  kind: 'folder',
  label: basename(folderPath),
  description: folderPath,
  promptText: folderPath,
  index: 0,
  textOffset: 0
})

/** Fixture helper — these are shape-valid absolute paths, so the brand is safe to assert. */
const ps = (...values: string[]) => values as AbsoluteFilePath[]

const renderAgentResourceMentionSource = (
  accessiblePaths: readonly string[] = ['/workspace'],
  supportedExts?: readonly string[]
) =>
  renderHook<
    ReturnType<typeof useAgentResourceMentionSource>,
    { paths: readonly AbsoluteFilePath[]; exts?: readonly string[] }
  >(
    ({ paths, exts }) =>
      useAgentResourceMentionSource({
        accessiblePaths: paths,
        files: mocks.files as unknown as ComposerAttachment[],
        setFiles: mocks.setFiles,
        supportedExts: exts,
        enabled: true
      }),
    { initialProps: { paths: accessiblePaths as readonly AbsoluteFilePath[], exts: supportedExts } }
  )

const requireFirstResourceMentionSource = (
  sources: ReturnType<typeof useAgentResourceMentionSource>
): NonNullable<ReturnType<typeof useAgentResourceMentionSource>[number]> => {
  const source = sources[0]
  if (!source) throw new Error('Expected an agent resource mention source')
  return source
}

interface ResizeObserverMockInstance {
  callback: ResizeObserverCallback
  targets: Set<Element>
  observe: ReturnType<typeof vi.fn<(...args: any[]) => any>>
  unobserve: ReturnType<typeof vi.fn<(...args: any[]) => any>>
  disconnect: ReturnType<typeof vi.fn<(...args: any[]) => any>>
}

const resizeObserverMockInstances: ResizeObserverMockInstance[] = []

const model = {
  id: 'anthropic::claude-sonnet-4-5',
  providerId: 'anthropic',
  apiModelId: 'claude-sonnet-4-5',
  name: 'Claude Sonnet 4.5',
  capabilities: [],
  supportsStreaming: true,
  isEnabled: true,
  isHidden: false
} satisfies Model

type ControlledComposerProps = ComponentProps<typeof AgentComposerImpl>
type TestComposerProps = Omit<
  ControlledComposerProps,
  'sessionOverride' | 'resolvedAgent' | 'resolvedModel' | 'resolvedWorkspaceWarning'
> &
  Partial<
    Pick<ControlledComposerProps, 'sessionOverride' | 'resolvedAgent' | 'resolvedModel' | 'resolvedWorkspaceWarning'>
  >

const createControlledSession = (): ControlledComposerProps['sessionOverride'] => ({
  workspaceId: mocks.sessionWorkspaceId,
  workspace: {
    id: mocks.sessionWorkspaceId,
    type: 'user',
    name: mocks.sessionWorkspaceName,
    path: mocks.sessionWorkspacePath
  }
})

const createControlledAgent = (): NonNullable<ControlledComposerProps['resolvedAgent']> =>
  ({
    id: 'agent-1',
    name: 'Agent',
    type: 'claude-code',
    model: 'anthropic::claude-sonnet-4-5',
    modelName: 'Claude Sonnet 4.5',
    instructions: 'Follow instructions',
    knowledgeBaseIds: mocks.agentKnowledgeBaseIds,
    configuration: mocks.agentConfiguration
  }) as unknown as NonNullable<ControlledComposerProps['resolvedAgent']>

const AgentComposer = (props: TestComposerProps) => (
  <AgentComposerImpl
    sessionOverride={createControlledSession()}
    resolvedAgent={createControlledAgent()}
    resolvedModel={mocks.modelResult}
    resolvedWorkspaceWarning={null}
    {...props}
  />
)

const AgentHomeComposer = (props: TestComposerProps) => (
  <AgentHomeComposerImpl
    sessionOverride={createControlledSession()}
    resolvedAgent={createControlledAgent()}
    resolvedModel={mocks.modelResult}
    resolvedWorkspaceWarning={null}
    {...props}
  />
)

const file = {
  id: 'file-1',
  fileTokenSourceId: 'source-file-1',
  name: 'notes.md',
  origin_name: 'notes.md',
  path: '/tmp/notes.md'
} as FileMetadata

const pdfSkill = {
  name: 'pdf',
  description: 'Read and analyze PDFs',
  filename: 'pdf'
} satisfies LocalSkill
const reviewSkill = {
  name: 'Review (fast)',
  description: 'Review changed files',
  filename: 'review-fast'
} satisfies LocalSkill
const knowledgeBaseOne = { id: 'kb-1', name: 'Knowledge One' } as KnowledgeBase
const knowledgeBaseTwo = { id: 'kb-2', name: 'Knowledge Two' } as KnowledgeBase

const knowledgeBaseToken = (base: KnowledgeBase): ComposerSerializedToken => ({
  id: `knowledge:${base.id}`,
  kind: 'knowledge',
  label: base.name,
  payload: base,
  index: 0,
  textOffset: 0
})

const pdfSkillToken = {
  id: 'skill:pdf',
  kind: 'skill',
  label: 'pdf',
  description: 'Read and analyze PDFs',
  promptText: 'Use the pdf skill.',
  payload: pdfSkill
} as const

vi.mock('@renderer/hooks/tab', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useIsActiveTab: () => true,
  useCurrentTabId: () => 'agent-tab'
}))
vi.mock('@renderer/ipc', () => ({
  useIpcOn: (event: string, callback: (payload: any) => void) => {
    useEffect(() => {
      mocks.screenshotListeners.set(event, callback)
      return () => {
        mocks.screenshotListeners.delete(event)
      }
    }, [event, callback])
  },
  ipcApi: {
    request: (route: string, input: unknown) => {
      if (route === 'file.create_internal_entry') return mocks.createInternalEntry(input)
      if (route === 'file.get_physical_path') return mocks.getPhysicalPath(input)
      return mocks.ipcApiRequest(route, input)
    },
    on: (event: string, listener: (payload: unknown) => void) => mocks.ipcOn(event, listener)
  }
}))

vi.mock('@renderer/components/OpenTarget', () => ({
  OpenTargetButton: ({ targetPath, primaryContent }: { targetPath: string; primaryContent?: ReactNode }) => (
    <div data-testid="workspace-open-button" data-workdir={targetPath}>
      <button type="button">{primaryContent}</button>
    </div>
  )
}))

vi.mock('@renderer/components/composer/ComposerSurface', () => {
  function MockComposerSurface(props: ComposerSurfaceProps) {
    useEffect(() => {
      props.onActionsChange?.({
        focus: mocks.surfaceFocus,
        onTextChange: (updater) => {
          const nextText = typeof updater === 'function' ? updater(props.text) : updater
          props.onTextChange(nextText)
        },
        toggleExpanded: mocks.toggleExpanded,
        removeToken: vi.fn(),
        insertToken: mocks.insertToken,
        replaceDraft: mocks.replaceDraft,
        appendText: (text) => {
          const next = text ? (props.text ? `${props.text}\n${text}` : text) : props.text
          if (next.length > 40000) return false
          props.onTextChange(next)
          return true
        },
        getDraft: () => {
          // Default: mirror the live composer state. Individual tests override via
          // mocks.getDraft.mockImplementation to inject specific tokens.
          if (mocks.getDraft.mock.calls.length > 0 || mocks.getDraft.getMockImplementation()) {
            return mocks.getDraft()
          }
          return { text: props.text, tokens: [...(props.draftTokens ?? [])] }
        }
      })
    }, [props])
    const { targetId, sourceEntityId } = props.voiceTarget ?? {}
    // Binds like the real surface: once per target, not again when another composer closes.
    useEffect(() => {
      if (!targetId || !sourceEntityId) return
      return voiceTargetManager.bind({
        targetId,
        sourceEntityId,
        owner: window,
        captureReplaceRange: () => ({ from: 0, to: 0 }),
        replaceRange: () => true
      })
    }, [targetId, sourceEntityId])

    mocks.surfaceProps = props
    const inputAdapter = {
      focus: mocks.inputAdapterFocus,
      getText: () => props.text,
      insertText: vi.fn(),
      insertToken: mocks.insertToken,
      deleteTriggerRange: vi.fn()
    }
    const unifiedPanelControl = {
      available: true,
      open: mocks.quickPanelOpen
    }
    const sendAccessory =
      typeof props.sendAccessory === 'function'
        ? props.sendAccessory(inputAdapter, unifiedPanelControl)
        : props.sendAccessory
    return (
      <div>
        <div data-testid="composer-left-controls">{props.renderLeftControls?.(inputAdapter, unifiedPanelControl)}</div>
        <div data-testid="composer-compact-controls">
          {props.compactWhenSingleLine ? props.renderCompactControls?.(inputAdapter, unifiedPanelControl) : null}
        </div>
        <div data-testid="composer-below-controls">
          {props.renderBelowControls?.(inputAdapter, unifiedPanelControl)}
        </div>
        <div data-testid="composer-send-accessory">{sendAccessory}</div>
        <button
          type="button"
          onClick={() =>
            props.onSendDraft({
              text: mocks.draftText,
              tokens:
                mocks.draftTokens ??
                mocks.files.map((currentFile, index) => ({
                  id: `file:${currentFile.fileTokenSourceId}`,
                  kind: 'file',
                  label: currentFile.name,
                  payload: currentFile,
                  index,
                  textOffset: mocks.draftText.length
                }))
            })
          }>
          send
        </button>
        <button type="button" onClick={() => props.onPause()}>
          pause
        </button>
      </div>
    )
  }

  return {
    default: MockComposerSurface
  }
})

// #20766: Vitest 4 still loads AgentComposer when useAgent is missing from the mock.
// Evaluating mcpStatusTool must fail the suite until that static import is gone.
vi.mock('@renderer/components/composer/tools/definitions/mcpStatusTool', () => {
  throw new Error('AgentComposer evaluated mcpStatusTool')
})

vi.mock('@renderer/components/composer/ComposerToolRuntime', () => ({
  ComposerToolRuntimeProvider: ({ children, initialState, actions }: ComponentProps<typeof ComposerToolProvider>) => {
    // The real provider seeds its selection state from `initialState` before children render, which is
    // what lets a cached knowledge chip survive the surface's managed-token sync. Mirror that here or
    // the seed is invisible to these tests. An EMPTY seed has to reset too — the real `useState` does,
    // and treating it as a no-op would let one agent's selection survive a switch to another.
    const seededRef = useRef(false)
    if (!seededRef.current && !mocks.useRealToolState) {
      seededRef.current = true
      mocks.selectedKnowledgeBases = initialState?.selectedKnowledgeBases ?? []
      if ((initialState?.files?.length ?? 0) > 0 || mocks.runtimeProviderMounts > 0) {
        mocks.files = initialState?.files ?? []
      }
    }
    useEffect(() => {
      mocks.runtimeProviderMounts += 1
      return () => {
        mocks.runtimeProviderUnmounts += 1
      }
    }, [])
    return (
      <ComposerToolProvider initialState={initialState} actions={actions}>
        {children}
      </ComposerToolProvider>
    )
  },
  ComposerToolDerivedStateProvider: ({
    children,
    couldAddImageFile,
    extensions,
    selectableKnowledgeBases
  }: {
    children: ReactNode
    couldAddImageFile: boolean
    extensions: string[]
    selectableKnowledgeBases?: KnowledgeBase[]
  }) => {
    mocks.derivedToolState = { couldAddImageFile, extensions, selectableKnowledgeBases }
    return <>{children}</>
  },
  ComposerToolRuntimeHost: (props: {
    assistant?: { modelId?: string | null }
    model?: Model
    session?: { agentId?: string }
  }) => {
    mocks.runtimeHostProps = props
    return null
  },
  ComposerToolMenu: () => <button type="button">tool menu</button>,
  ComposerActiveToolControls: () => null,
  ComposerPinnedToolsProvider: ({ children, value }: { children: ReactNode; value: readonly string[] }) => {
    mocks.pinnedLauncherIds = value
    return children
  },
  useComposerToolState: () => {
    const real = useComposerToolProviderState()
    return mocks.useRealToolState
      ? real
      : {
          files: mocks.files,
          mentionedModels: [],
          selectedKnowledgeBases: mocks.selectedKnowledgeBases,
          isExpanded: false,
          couldAddImageFile: false,
          extensions: []
        }
  },
  useComposerToolDispatch: () => {
    const real = useComposerToolProviderDispatch()
    return {
      setFiles: mocks.useRealToolState ? real.setFiles : mocks.setFiles,
      setSelectedKnowledgeBases: mocks.useRealToolState
        ? real.setSelectedKnowledgeBases
        : mocks.setSelectedKnowledgeBases,
      setIsExpanded: vi.fn(),
      addNewTopic: vi.fn(),
      onTextChange: vi.fn(),
      toolsRegistry: {
        registerLaunchers: (
          key: string,
          entries: ComposerToolLauncher[],
          footerActions: ComposerToolFooterAction[] = []
        ) => {
          mocks.registeredLaunchers.set(key, entries)
          mocks.registeredFooterActions.set(key, footerActions)
          return vi.fn()
        }
      },
      triggers: {
        getLaunchers: vi.fn(() => mocks.toolLaunchers),
        version: mocks.toolLaunchersVersion
      }
    }
  },
  useComposerToolLauncherController: () => ({
    getLaunchers: vi.fn(() => mocks.toolLaunchers),
    dispatchLauncher: vi.fn()
  }),
  useComposerToolLauncherActions: () => ({
    getLaunchers: vi.fn(() => mocks.toolLaunchers),
    dispatchLauncher: (
      launcher: ComposerToolLauncher,
      options: Parameters<NonNullable<ComposerToolLauncher['action']>>[0]
    ) => launcher.action?.(options)
  }),
  useComposerToolLauncherVersion: () => mocks.toolLaunchersVersion,
  useComposerTokenReconcile: () => mocks.reconcileTokens
}))

vi.mock('@renderer/components/ModelSpeedControl', async (importOriginal) => {
  const actual = await importOriginal<typeof ModelSpeedControlModule>()
  return {
    ...actual,
    ModelSpeedControl: (props: SpeedControlProps) => {
      mocks.speedControlProps = props
      if (mocks.useRealSpeedControl) return <actual.ModelSpeedControl {...props} />
      return <div data-testid="agent-speed-control" />
    },
    ModelSpeedControlPanel: (props: SpeedControlProps) => {
      mocks.speedControlProps = props
      if (mocks.useRealSpeedControl) return <actual.ModelSpeedControlPanel {...props} />
      return <div data-testid="agent-speed-control" />
    }
  }
})

vi.mock('@renderer/hooks/agent/useAgent', () => ({
  useUpdateAgent: () => ({ updateAgent: mocks.updateAgent, updateModel: mocks.updateModel })
}))

vi.mock('@renderer/hooks/agent/useAgentModelFilter', () => ({
  useAgentModelFilter: () => undefined
}))

vi.mock('@renderer/hooks/agent/useSession', () => ({
  useUpdateSession: () => ({ updateSession: mocks.updateSession, reassignSessionAgent: mocks.reassignSessionAgent })
}))

vi.mock('@renderer/hooks/useKnowledgeBase', () => ({
  useKnowledgeBases: () => ({ bases: mocks.knowledgeBases, isLoading: mocks.knowledgeBasesLoading })
}))

vi.mock('@renderer/hooks/useSkills', () => ({
  useAvailableSkills: () => ({
    skills: mocks.availableSkills,
    loading: mocks.availableSkillsLoading,
    error: mocks.availableSkillsError,
    refresh: mocks.availableSkillsRefresh
  })
}))

vi.mock('@renderer/hooks/useTopicStreamStatus', () => ({
  useTopicStreamStatus: () => ({
    isPending: false,
    status: mocks.topicFulfilled ? 'done' : 'streaming',
    lastCompletedAt: mocks.topicFulfilled ? 100 : null,
    isFulfilled: mocks.topicFulfilled,
    markSeen: mocks.markTopicSeen
  })
}))

vi.mock('@renderer/hooks/useProvider', () => ({
  useProviders: () => ({ providers: [] }),
  useProviderDisplayName: (providerId?: string) => (providerId ? mocks.providerNames[providerId] : '')
}))

vi.mock('@renderer/hooks/useCherryCloudModelAvailability', () => ({
  useCherryCloudModelAvailability: () => ({
    availabilityFreshness: 'fresh',
    scopeId: 'account-scope',
    revision: mocks.availabilityRevision,
    isModelUnavailable: (model: Pick<Model, 'id' | 'providerId'>) => mocks.exhaustedTargets.has(model.id)
  })
}))

vi.mock('../../ProviderQuotaNotice', () => ({
  ProviderQuotaNotice: () => <div data-testid="provider-quota-notice" />
}))

vi.mock('@renderer/hooks/useCherryCloudPlans', () => ({
  useCherryCloudPlans: () => ({ plansQuery: { data: undefined } })
}))

vi.mock('@renderer/hooks/useCherryCloudQuotaExhaustion', () => ({
  useCherryCloudQuotaExhaustion: () => mocks.quotaExhaustion
}))

vi.mock('@renderer/hooks/command', () => ({
  useCommandRuntime: () => ({ execute: mocks.executeCommand }),
  useCommandHandler: (key: string, handler: () => void, options?: Record<string, unknown>) => {
    mocks.shortcutHandlers.set(key, handler)
    mocks.shortcutOptions.set(key, options)
  }
}))

vi.mock('@renderer/components/Avatar/ModelAvatar', () => ({
  default: ({ size }: { size?: number }) => <span data-testid="model-avatar" data-size={size} />,
  ModelAvatar: ({ size }: { size?: number }) => <span data-testid="model-avatar" data-size={size} />
}))

vi.mock('@renderer/hooks/cherryCloud/useHasCurrentPaidPlan', () => ({
  useHasCurrentPaidPlan: (enabled: boolean) => enabled
}))

vi.mock('@renderer/components/cherryCloud/CherryCloudModelSelector', async () => {
  const selector = await import('@renderer/components/ModelSelector')
  return {
    CherryCloudModelSelector: selector.ModelSelector
  }
})

vi.mock('@renderer/components/ModelSelector', () => ({
  ModelSelector: ({ onSelect, trigger, open, onOpenChange, shortcut }: any) => (
    <div data-testid="agent-model-selector" data-open={String(Boolean(open))} data-shortcut={shortcut ?? ''}>
      {trigger}
      {onOpenChange ? (
        <>
          <button type="button" onClick={() => onOpenChange(true)}>
            open agent model selector popup
          </button>
          <button type="button" onClick={() => onOpenChange(false)}>
            close agent model selector popup
          </button>
        </>
      ) : null}
      <button
        type="button"
        onClick={() =>
          onSelect({
            id: 'anthropic::claude-opus-4',
            providerId: 'anthropic',
            apiModelId: 'claude-opus-4',
            name: 'Claude Opus 4',
            capabilities: [],
            supportsStreaming: true,
            isEnabled: true,
            isHidden: false
          })
        }>
        select model 2
      </button>
      <button
        type="button"
        onClick={() =>
          onSelect({
            id: 'anthropic::claude-reasoning',
            providerId: 'anthropic',
            apiModelId: 'claude-reasoning',
            name: 'Claude Reasoning',
            capabilities: [],
            supportsStreaming: true,
            isEnabled: true,
            isHidden: false,
            reasoning: {
              controls: [{ kind: 'effort', values: ['low', 'high'] }],
              selectableEfforts: ['low', 'high']
            }
          })
        }>
        select reasoning model
      </button>
    </div>
  )
}))

vi.mock('@renderer/components/LocalAgentModelSelector', () => ({
  LocalAgentModelSelector: ({ trigger }: { trigger: ReactNode }) => trigger
}))

vi.mock('@renderer/components/resourceCatalog/selectors', () => ({
  AgentSelector: ({ autoSelectOnCreate, onChange, trigger }: any) => (
    <div data-testid="agent-selector" data-auto-select-on-create={String(Boolean(autoSelectOnCreate))}>
      {trigger}
      <button type="button" onClick={() => onChange('agent-2')}>
        select agent 2
      </button>
    </div>
  )
}))

vi.mock('@renderer/components/resourceCatalog/WorkspaceSelector', () => ({
  WorkspaceSelector: ({ onChange, trigger }: any) => (
    <div>
      {trigger}
      <button type="button" onClick={() => onChange('workspace-2')}>
        select workspace 2
      </button>
    </div>
  )
}))

vi.mock('@renderer/components/resourceCatalog/dialogs/edit', () => ({
  ResourceEditDialogHost: ({ target, onOpenChange }: any) => (
    <div data-testid="resource-edit-dialog-host" data-kind={target?.kind ?? ''} data-id={target?.id ?? ''}>
      <button type="button" onClick={() => onOpenChange(false)}>
        close edit dialog
      </button>
    </div>
  )
}))

vi.mock('@renderer/components/resourceCatalog/dialogs/ResourceEditDialogEventHost', () => ({
  ResourceEditDialogEventHost: () => null,
  openResourceEditDialog: (target: any) => mocks.openResourceEditDialog(target)
}))

vi.mock('@renderer/pages/agents/AgentSettings/shared', () => ({
  AgentLabel: ({ agent }: any) => <span>{agent.name}</span>
}))

vi.mock('@renderer/hooks/useApiGatewayProvider', () => ({ useApiGatewayProvider: () => null }))

vi.mock('@renderer/data/hooks/usePreference', () => ({
  usePreference: (key: string) => {
    const values: Record<string, unknown> = {
      'feature.screenshot.enabled': mocks.screenshotEnabled,
      'app.spell_check.enabled': true,
      'chat.message.font_size': 14,
      'chat.narrow_mode': false,
      'chat.input.send_message_shortcut': 'Enter',
      'chat.input.context_usage_format': mocks.contextUsageFormat,
      'agent.input.toolbar.pinned_tools': mocks.pinnedToolIds,
      'agent.input.suggestions.enabled': mocks.promptSuggestionsEnabled,
      'chat.message.render_as_markdown': mocks.renderAsMarkdown,
      'agent.session.display_mode': mocks.sessionLayout === 'classic' ? 'agent' : (mocks.sessionLayout ?? 'workdir')
    }
    return [values[key]]
  }
}))

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof ReactI18nextModule>()
  // Real i18next returns a referentially stable `t`; keep it stable here so memoized
  // consumers (e.g. the @ mention suggestion source) don't churn across rerenders.
  const t = (key: string, fallback?: string) => mocks.translate?.(key, fallback) ?? key
  return {
    ...actual,
    useTranslation: () => ({ t, i18n: { resolvedLanguage: 'en-US' } })
  }
})

// The @ mention command inserts a token via the editor chain and dedupes against the live document;
// stub the serializer so the command runs against a lightweight chain mock.
vi.mock('@renderer/components/composer/composerDraft', async (importOriginal) => ({
  ...(await importOriginal<typeof ComposerDraftModule>()),
  serializeComposerDocument: vi.fn(() => ({ text: '', tokens: [] }))
}))

// AgentComposer reads the quick panel to refresh an open skills submenu; drive it from the mock.
vi.mock('@renderer/components/QuickPanel/useQuickPanel', () => ({
  useOptionalQuickPanelSession: () =>
    mocks.optionalQuickPanel && { ...mocks.optionalQuickPanel, getSnapshot: () => mocks.optionalQuickPanel },
  useQuickPanel: () => mocks.optionalQuickPanel
}))

// Mirrors just enough of the editor for token commands: the chain records inserted tokens as
// document nodes so the async reference settle path can find (or miss) them afterwards.
function buildComposerEditorMock() {
  const nodes: Array<{ type: { name: string }; attrs: Record<string, unknown>; nodeSize: number }> = []
  const chain = {
    focus: vi.fn(() => chain),
    insertComposerToken: vi.fn((token: Record<string, unknown>) => {
      nodes.push({ type: { name: COMPOSER_TOKEN_NODE_NAME }, attrs: { ...token }, nodeSize: 1 })
      return chain
    }),
    insertContent: vi.fn(() => chain),
    run: vi.fn()
  }
  const transaction = { setNodeMarkup: vi.fn(), delete: vi.fn() }
  const editor = {
    isDestroyed: false,
    chain: () => chain,
    state: {
      doc: {
        descendants: (visit: (node: unknown, position: number) => void) =>
          nodes.forEach((node, index) => visit(node, index))
      },
      tr: transaction
    },
    view: { dispatch: vi.fn() }
  } as any
  return { editor, chain, transaction, nodes }
}

// Skills live in the registered `agent-skills` launcher submenu; invoke its action with a capturing
// quickPanel to read the list it opens (skill rows followed by the pinned "manage skills" footer).
function getAgentSkillsPanelOptions() {
  const launcher = mocks.registeredLaunchers.get('agent-skills')?.[0]
  if (!launcher) throw new Error('agent-skills launcher not registered')
  let options: any = {}
  launcher.action?.({
    source: 'root-panel',
    quickPanel: { open: (nextOptions: unknown) => (options = nextOptions) }
  } as any)
  return options
}

function getAgentSkillsPanelItems() {
  return getAgentSkillsPanelOptions().list ?? []
}

// `queueContent` is the whole above-input slot, so dock assertions locate the dock child instead of
// assuming the slot IS the dock.
function getQueueDock(): any {
  const slot = mocks.surfaceProps?.queueContent as any
  if (!slot) return undefined
  const children = Array.isArray(slot.props?.children) ? slot.props.children : [slot.props?.children]
  return children.flat().find((child: any) => child?.props?.items)
}

const originalFetch = globalThis.fetch

describe('AgentComposer', () => {
  beforeEach(() => {
    mocks.translate = undefined
    mocks.contextUsageFormat = getDefaultValue('chat.input.context_usage_format')
    mocks.quotaExhaustion = null
    mocks.exhaustedTargets.clear()
    mocks.availabilityRevision = 1
    MockCacheUtils.resetMocks()
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      blob: async () => new Blob([new Uint8Array(42)], { type: 'image/png' })
    })) as unknown as typeof fetch
    // The `@` panel's entity-reference merge hits these paths; the mock factory has no
    // canned data for them, so default both to empty results.
    const dataApiGetBase = vi.mocked(dataApiService.get).getMockImplementation()
    vi.mocked(dataApiService.get).mockImplementation((async (path: string, options?: unknown) => {
      if (path === '/agent-sessions') return { items: [] }
      if (path === '/search/entities') return { query: '', groups: [] }
      return dataApiGetBase?.(path as never, options as never)
    }) as never)
    mocks.openResourceEditDialog.mockReset()
    mocks.registeredLaunchers.clear()
    mocks.registeredFooterActions.clear()
    mocks.optionalQuickPanel = null
    resizeObserverMockInstances.length = 0
    globalThis.ResizeObserver = vi.fn(function ResizeObserverMock(callback: ResizeObserverCallback) {
      const instance: ResizeObserverMockInstance = {
        callback,
        targets: new Set(),
        observe: vi.fn((target: Element) => {
          instance.targets.add(target)
        }),
        unobserve: vi.fn((target: Element) => {
          instance.targets.delete(target)
        }),
        disconnect: vi.fn(() => {
          instance.targets.clear()
        })
      }
      resizeObserverMockInstances.push(instance)

      return {
        observe: instance.observe,
        unobserve: instance.unobserve,
        disconnect: instance.disconnect
      }
    })

    mocks.useRealToolState = false
    mocks.draftText = 'hello'
    mocks.draftTokens = undefined
    mocks.files = []
    mocks.selectedKnowledgeBases = []
    mocks.knowledgeBases = []
    mocks.knowledgeBasesLoading = false
    mocks.agentKnowledgeBaseIds = []
    mocks.agentConfiguration = {}
    mocks.modelResult = model
    mocks.sendMessage.mockReset()
    mocks.sendMessage.mockResolvedValue(undefined)
    mocks.stop.mockReset()
    mocks.stop.mockResolvedValue(undefined)
    mocks.topicFulfilled = false
    mocks.markTopicSeen.mockReset()
    mocks.listDirectory.mockReset()
    mocks.listDirectory.mockResolvedValue([])
    mocks.listDirectoryEntries.mockReset()
    mocks.listDirectoryEntries.mockResolvedValue([])
    vi.mocked(ComposerDraftModule.serializeComposerDocument).mockReset()
    vi.mocked(ComposerDraftModule.serializeComposerDocument).mockReturnValue({ text: '', tokens: [] })
    vi.mocked(cacheService.get).mockReset()
    vi.mocked(cacheService.has).mockReset()
    vi.mocked(cacheService.has).mockReturnValue(false)
    vi.mocked(cacheService.set).mockReset()
    vi.mocked(cacheService.getCasual).mockReset()
    vi.mocked(cacheService.hasCasual).mockReset()
    vi.mocked(cacheService.hasCasual).mockReturnValue(false)
    vi.mocked(cacheService.setCasual).mockReset()
    mocks.createInternalEntry.mockReset()
    mocks.createInternalEntry.mockResolvedValue({ id: 'fe-1', ext: 'png' })
    mocks.getPhysicalPath.mockReset()
    mocks.getPhysicalPath.mockResolvedValue('/p/fe-1.png')
    mocks.ipcApiRequest.mockReset()
    mocks.screenshotEnabled = false
    mocks.renderAsMarkdown = false
    followupQueue.reset()
    mocks.ipcApiRequest.mockImplementation(
      async (route: string, input: { items?: { key: string }[]; kind?: string; path?: string }) => {
        const followup = await followupQueue.handle(route, input)
        if (followup.handled) return followup.result
        if (route === 'file.get_metadata') {
          // The session workspace-status preflight stays pending so it never flips the composer into a
          // blocking warning (mirrors the former hanging `isDirectory` default). Send-path physical files
          // (from buildFileParts) resolve to a real file MIME instead.
          if (input.kind === 'path' && input.path === mocks.sessionWorkspacePath) {
            return new Promise(() => undefined)
          }
          return { kind: 'file', mime: 'text/markdown', size: 1, mtime: 0 }
        }
        if (route !== 'file.batch_get_metadata') return {}
        return Object.fromEntries(
          (input.items ?? []).map((item) => [item.key, { kind: 'file', mime: 'text/markdown', size: 1, mtime: 0 }])
        )
      }
    )
    window.api = {
      ...window.api,
      file: {
        ...window.api.file,
        listDirectory: mocks.listDirectory,
        listDirectoryEntries: mocks.listDirectoryEntries
      }
    }
    mocks.updateModel.mockReset()
    mocks.updateModel.mockResolvedValue({})
    mocks.updateAgent.mockReset()
    mocks.updateAgent.mockImplementation(async (form) => {
      mocks.agentConfiguration = { ...mocks.agentConfiguration, ...form.configuration }
      return { configuration: mocks.agentConfiguration }
    })
    mocks.updateSession.mockReset()
    mocks.updateSession.mockResolvedValue({ id: 'session-1' })
    mocks.reassignSessionAgent.mockReset()
    mocks.reassignSessionAgent.mockResolvedValue({ id: 'session-1' })
    mocks.setFiles.mockReset()
    mocks.setSelectedKnowledgeBases.mockReset()
    mocks.inputAdapterFocus.mockReset()
    mocks.surfaceFocus.mockReset()
    mocks.quickPanelOpen.mockReset()
    mocks.pinnedToolIds = ['composer:new-session', 'skills']
    mocks.pinnedLauncherIds = []
    mocks.toolLaunchers = []
    mocks.toolLaunchersVersion = 0
    mocks.setFiles.mockImplementation((value) => {
      mocks.files = typeof value === 'function' ? value(mocks.files) : value
    })
    mocks.setSelectedKnowledgeBases.mockImplementation((value) => {
      mocks.selectedKnowledgeBases = typeof value === 'function' ? value(mocks.selectedKnowledgeBases) : value
    })
    mocks.insertToken.mockReset()
    mocks.replaceDraft.mockReset()
    mocks.toggleExpanded.mockReset()
    mocks.availableSkills = []
    mocks.availableSkillsLoading = false
    mocks.availableSkillsError = null
    mocks.availableSkillsRefresh.mockReset()
    mocks.availableSkillsRefresh.mockResolvedValue(undefined)
    mocks.surfaceProps = undefined
    mocks.useRealSpeedControl = false
    mocks.speedControlProps = undefined
    mocks.derivedToolState = undefined
    mocks.runtimeHostProps = undefined
    mocks.sessionWorkspaceId = 'workspace-1'
    mocks.sessionWorkspaceName = 'Workspace 1'
    mocks.sessionWorkspacePath = '/workspace'
    mocks.runtimeProviderMounts = 0
    mocks.runtimeProviderUnmounts = 0
    mocks.providerNames = {}
    mocks.sessionLayout = undefined
    mocks.getDraft.mockReset()
    mocks.shortcutHandlers.clear()
    mocks.shortcutOptions.clear()
    mocks.ipcListeners.clear()
    mocks.ipcOn.mockReset()
    mocks.ipcOn.mockImplementation((channel: string, listener: (payload: unknown) => void) => {
      mocks.ipcListeners.set(channel, listener)
      return () => mocks.ipcListeners.delete(channel)
    })
    MockUseCacheUtils.resetMocks()
    Object.defineProperty(window, 'electron', {
      configurable: true,
      value: {
        ipcRenderer: {
          on: mocks.ipcOn
        }
      }
    })
    restoreRequestAnimationFrame = installSyncRafMock()
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    globalThis.ResizeObserver = originalResizeObserver
    restoreRequestAnimationFrame?.()
    restoreRequestAnimationFrame = undefined
  })

  it.each([true, false])('renders Markdown in place only while user messages render as Markdown (%s)', (enabled) => {
    mocks.renderAsMarkdown = enabled
    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    expect(mocks.surfaceProps?.markdownLivePreview).toBe(enabled)
  })

  it('refreshes the idle placeholder in both language directions with a stable translator', () => {
    const key = 'agent.input.placeholder'
    let catalog = enUs
    mocks.translate = (translationKey) => (translationKey === key ? catalog[key] : translationKey)
    const props = {
      agentId: 'agent-1',
      sessionId: 'session-1',
      sendMessage: mocks.sendMessage,
      stop: mocks.stop,
      isStreaming: false
    }
    const { rerender } = render(<AgentComposer {...props} />)
    expect(mocks.surfaceProps?.placeholder).toBe(enUs[key])

    catalog = zhCn
    rerender(<AgentComposer {...props} />)
    expect(mocks.surfaceProps?.placeholder).toBe(zhCn[key])

    catalog = enUs
    rerender(<AgentComposer {...props} />)
    expect(mocks.surfaceProps?.placeholder).toBe(enUs[key])
  })

  it.each([
    ['', false],
    [' after editing a message was cancelled', true]
  ])('shows a failed dictation above the input and retries into the same composer%s', async (_, afterEditing) => {
    mocks.optionalQuickPanel = { isVisible: false, symbol: '', updateList: vi.fn() }
    const snapshot = vi.spyOn(dictationService, 'getSnapshot').mockReturnValue({
      phase: 'failed',
      error: 'locale_limit_reached',
      elapsedMs: 0,
      recoveryAvailable: false
    })
    const start = vi.spyOn(dictationService, 'startScoped').mockReturnValue({
      result: Promise.resolve(),
      stop: async () => {},
      cancel: async () => {}
    })
    onTestFinished(() => [snapshot, start].forEach((spy) => spy.mockRestore()))
    const composer = (launchOptions?: ComponentProps<typeof AgentComposer>['launchOptions']) => (
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
        launchOptions={launchOptions}
      />
    )
    // The session composer stays mounted under the one that edits a message.
    const view = render(<>{composer()}</>)
    if (afterEditing) {
      view.rerender(
        <>
          {composer()}
          {composer({
            initialDraft: { text: 'Earlier message', tokens: [] },
            editing: { messageId: 'message-1', onCancel: vi.fn() }
          })}
        </>
      )
      view.rerender(<>{composer()}</>)
    }

    const { container } = render(<>{mocks.surfaceProps?.queueContent}</>)
    const notice = within(container).getByRole('status')
    expect(notice).toHaveTextContent('settings.voice.status.locale_limit_reached')

    await userEvent.setup().click(within(notice).getByRole('button', { name: 'common.retry' }))

    expect(start).toHaveBeenCalledOnce()
    expect(voiceTargetManager.captureCurrent()).toMatchObject({ sourceEntityId: 'session-1' })
  })

  it('blocks sending and shows the quota notice while the current model is out of quota', () => {
    mocks.quotaExhaustion = { reason: 'quota_exhausted', isFreeModel: true, isSubscribed: false }

    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    expect(mocks.surfaceProps?.sendDisabled).toBe(true)
    // The notice explains the block; a send-blocked toast would repeat it.
    expect(mocks.surfaceProps?.sendBlockedReason).toBeUndefined()
    render(<>{mocks.surfaceProps?.queueContent}</>)
    expect(screen.getByRole('button', { name: 'settings.subscription.go_to_subscribe' })).toBeInTheDocument()
  })

  it('does not flash the quota notice banner while Cherry Cloud availability is unknown or stale', () => {
    mocks.quotaExhaustion = { reason: 'unknown', state: 'loading', isFreeModel: false, isSubscribed: undefined }

    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )
    act(() => {
      mocks.surfaceProps?.onTextChange('hello')
    })

    expect(mocks.surfaceProps?.sendDisabled).toBe(false)
    render(<>{mocks.surfaceProps?.queueContent}</>)
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })

  it('switches the session model from the notice offered for a failed reply', async () => {
    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        canChangeModel
        isStreaming={false}
        suggestSubscriptionModel
      />
    )
    render(<>{mocks.surfaceProps?.queueContent}</>)
    const notice = screen.getByRole('status')
    fireEvent.click(within(notice).getByRole('button', { name: 'chat.input.subscription_notice.switch' }))
    fireEvent.click(await within(notice).findByText('select model 2'))

    expect(mocks.updateSession).toHaveBeenCalledWith(
      { id: 'session-1', model: 'anthropic::claude-opus-4' },
      { showSuccessToast: false }
    )
  })

  it('hides the subscription notice while the session cannot change models', () => {
    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        canChangeModel={false}
        isStreaming={false}
        suggestSubscriptionModel
      />
    )
    render(<>{mocks.surfaceProps?.queueContent}</>)
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })

  describe('Work image input', () => {
    const image = {
      ...file,
      id: 'png',
      fileTokenSourceId: 'png',
      name: 'photo.png',
      origin_name: 'photo.png',
      path: '/tmp/photo.png',
      ext: '.png',
      type: FILE_TYPE.IMAGE
    }
    const composer = (props: Partial<TestComposerProps> = {}) => (
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
        resolvedAgent={{ ...createControlledAgent(), type: 'pi-durable' }}
        {...props}
      />
    )
    const send = async (steer = false) => {
      const { text, tokens, onSendDraft } = mocks.surfaceProps!
      await act(async () => {
        await onSendDraft(
          { text, tokens: tokens.map((token, index) => ({ ...token, index, textOffset: text.length })) },
          { steer }
        )
      })
    }
    const notice = () => <>{mocks.surfaceProps?.queueContent}</>
    const noticeText = 'agent.input.non_vision_image.blocked'
    const switchModel = 'chat.input.quota_notice.switch_model'
    const remove = 'agent.input.non_vision_image.remove_image'

    beforeEach(() => {
      mocks.files = [image]
      const request = mocks.ipcApiRequest.getMockImplementation()!
      mocks.ipcApiRequest.mockImplementation((route, input) =>
        route === 'file.get_metadata' && input.path === '/p/fe-1.png'
          ? Promise.resolve({ kind: 'file', mime: 'image/png', size: 42, mtime: 0 })
          : request(route, input)
      )
      mocks.executeCommand.mockClear()
    })

    it('sends a workspace PNG selected through @ for a checksum', async () => {
      mocks.files = []
      const path = '/workspace/probe.png'
      mocks.listDirectoryEntries.mockResolvedValue([{ path, isDirectory: false }])
      const request = mocks.ipcApiRequest.getMockImplementation()!
      mocks.ipcApiRequest.mockImplementation((route, input) =>
        route === 'file.batch_get_metadata'
          ? Promise.resolve({ [path]: { kind: 'file', mime: 'image/png', size: 42, mtime: 0 } })
          : request(route, input)
      )
      const view = render(composer())
      const source = mocks.surfaceProps!.suggestionSources![0]
      const { editor } = buildComposerEditorMock()
      const items = await source.items({ query: 'probe', editor })
      const item = items.find((candidate) => candidate.label === 'probe.png')
      if (!item?.id) throw new Error('Expected a PNG suggestion')
      item.command?.({ editor, range: { from: 0, to: 0 }, item, query: 'probe' })
      view.rerender(composer())
      const text = 'Compute the SHA-256 checksum of this file'
      act(() => mocks.surfaceProps?.onTextChange(text))
      render(notice())
      expect(mocks.surfaceProps?.tokens).toMatchObject([
        { kind: 'file', label: 'probe.png', payload: { type: FILE_TYPE.IMAGE } }
      ])
      expect(screen.getByText(noticeText)).toBeVisible()
      expect.soft(mocks.surfaceProps?.sendDisabled).toBe(false)
      expect.soft(mocks.surfaceProps?.sendBlockedReason).toBeUndefined()

      await send()
      expect(mocks.sendMessage).toHaveBeenCalledTimes(1)
      expect(mocks.sendMessage.mock.calls[0][1].body.userMessageParts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: 'text', text }),
          expect.objectContaining({
            type: 'file',
            url: 'file:///workspace/probe.png',
            filename: 'probe.png',
            mediaType: 'image/png'
          })
        ])
      )
      expect(mocks.createInternalEntry).not.toHaveBeenCalled()
    })

    it('offers model selection and sends an uploaded image by managed path', async () => {
      render(composer())
      act(() => mocks.surfaceProps?.onTextChange('hello'))
      render(<SendMessageButton disabled={mocks.surfaceProps!.sendDisabled} sendMessage={send} shortcutLabel="Enter" />)
      expect(screen.getByRole('button', { name: 'chat.input.send' })).toHaveAttribute('aria-disabled', 'false')
      expect(mocks.surfaceProps?.sendBlockedReason).toBeUndefined()
      render(notice())
      expect(screen.getByText(noticeText).closest('[role="status"]')).toHaveAttribute(
        'data-ui',
        'agent.composer.non-vision-image-notice'
      )
      fireEvent.click(screen.getByRole('button', { name: switchModel }))
      expect(mocks.executeCommand).toHaveBeenCalledWith('chat.model.select')
      await send()
      expect(mocks.sendMessage).toHaveBeenCalledTimes(1)
      expect(mocks.sendMessage.mock.calls[0][1].body.userMessageParts).toContainEqual(
        expect.objectContaining({
          type: 'file',
          url: 'file:///p/fe-1.png',
          filename: 'photo.png',
          mediaType: 'image/png'
        })
      )
    })

    it.each([
      { text: 'hello', mixed: false },
      { text: 'hello', mixed: true },
      { text: '', mixed: false }
    ])(
      'removes only images when model selection is unavailable (text "$text", mixed $mixed)',
      async ({ text, mixed }) => {
        const notes = { ...file, type: FILE_TYPE.TEXT, path: '/workspace/notes.md' }
        if (mixed) {
          mocks.files = [image, notes, { ...image, id: 'second', fileTokenSourceId: 'second', path: '/tmp/second.png' }]
        }
        const props = {
          canChangeModel: false,
          launchOptions: {
            initialDraft: { text, tokens: [] },
            editing: { messageId: 'message-1', onCancel: vi.fn() }
          }
        }
        const view = render(composer(props))
        act(() => mocks.surfaceProps?.onTextChange(text))
        const slot = render(notice())
        expect(screen.queryByRole('button', { name: switchModel })).toBeNull()
        fireEvent.click(screen.getByRole('button', { name: remove }))
        view.rerender(composer(props))
        slot.rerender(notice())
        expect(screen.queryByText(noticeText)).toBeNull()
        expect(mocks.surfaceProps?.tokens.map((token) => token.label)).toEqual(mixed ? ['notes.md'] : [])
        expect(mocks.surfaceProps?.text).toBe(text)
        expect(mocks.surfaceProps?.sendDisabled).toBe(!text)
        if (text) {
          await send()
          expect(mocks.sendMessage).toHaveBeenCalledTimes(1)
          if (mixed) {
            expect(mocks.sendMessage.mock.calls[0][1].body.userMessageParts).toContainEqual(
              expect.objectContaining({ filename: 'notes.md' })
            )
          }
        }
      }
    )

    it.each([
      { capabilities: [MODEL_CAPABILITY.IMAGE_RECOGNITION] },
      { capabilities: [], inputModalities: [MODALITY.IMAGE] }
    ])('keeps the image when switching to a vision model %j', async (vision) => {
      const view = render(composer())
      const slot = render(notice())
      expect(screen.getByText(noticeText)).toBeInTheDocument()
      view.rerender(composer({ resolvedModel: { ...model, ...vision } }))
      slot.rerender(notice())
      expect(screen.queryByText(noticeText)).toBeNull()
      expect(mocks.surfaceProps?.sendDisabled).toBe(false)
      await send()
      expect(mocks.sendMessage.mock.calls[0][1].body.userMessageParts).toContainEqual(
        expect.objectContaining({ filename: 'photo.png', mediaType: 'image/png' })
      )
    })

    it('allows text alone on the same non-vision model', async () => {
      mocks.files = []
      render(composer())
      act(() => mocks.surfaceProps?.onTextChange('hello'))
      render(notice())
      expect(screen.queryByText(noticeText)).toBeNull()
      expect(mocks.surfaceProps?.sendDisabled).toBe(false)
      await send()
      expect(mocks.sendMessage).toHaveBeenCalledTimes(1)
    })

    it('queues a busy image draft', async () => {
      render(composer({ isStreaming: true }))
      await send()
      expect(mocks.sendMessage).not.toHaveBeenCalled()
      expect(getQueueDock()?.props.items).toHaveLength(1)
    })

    it('steers a busy image draft immediately', async () => {
      render(composer({ isStreaming: true }))
      await send(true)
      expect(getQueueDock()).toBeFalsy()
      expect(mocks.sendMessage).toHaveBeenCalledTimes(1)
      expect(mocks.sendMessage.mock.calls[0][1].body.userMessageParts).toContainEqual(
        expect.objectContaining({ filename: 'photo.png', mediaType: 'image/png' })
      )
    })

    it.each(['claude-code', 'local'] as const)('allows images for %s', async (type) => {
      render(
        composer({
          resolvedAgent: {
            ...createControlledAgent(),
            type,
            localRuntime:
              type === 'local'
                ? { presetId: 'cursor', enabled: true, args: [], env: {}, providerId: 'cursor' }
                : undefined
          }
        })
      )
      render(notice())
      expect(screen.queryByText(noticeText)).toBeNull()
      expect(mocks.surfaceProps?.sendDisabled).toBe(false)
      await send()
      expect(mocks.sendMessage).toHaveBeenCalledTimes(1)
    })
  })

  it('suggests a subscription after a provider ran out of quota, until the user sends or moves to Cherry Cloud', () => {
    const queueHasNotice = () => {
      const { unmount } = render(<>{mocks.surfaceProps?.queueContent}</>)
      const shown = screen.queryByTestId('provider-quota-notice') !== null
      unmount()
      return shown
    }
    const composer = (props: { isStreaming: boolean; resolvedModel?: Model }) => (
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        providerQuotaExhausted
        {...props}
      />
    )

    const { rerender } = render(composer({ isStreaming: false, resolvedModel: model }))
    expect(queueHasNotice()).toBe(true)

    rerender(composer({ isStreaming: true, resolvedModel: model }))
    expect(queueHasNotice()).toBe(false)

    const cloudModel = {
      ...model,
      id: createUniqueModelId('cherryai-subscription', 'qwen'),
      providerId: 'cherryai-subscription'
    }
    rerender(composer({ isStreaming: false, resolvedModel: cloudModel }))
    expect(queueHasNotice()).toBe(false)
  })
  it('receives a screenshot and optional text into the Agent draft without sending', async () => {
    mocks.screenshotEnabled = true
    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )
    act(() => mocks.surfaceProps?.onTextChange('Agent draft'))
    expect(mocks.surfaceProps?.rootPanelLeadingItems).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: 'composer:screenshot' })])
    )
    const scopeKey = mocks.ipcApiRequest.mock.calls.findLast(([route]) => route === 'chat.screenshot.target')?.[1]
      .scopeKey
    expect(scopeKey).toBeTruthy()
    const capture = {
      deliveryId: 'agent-capture',
      scopeKey,
      imageUrl: 'cherry-media://image/capture',
      name: 'capture.png',
      size: 42,
      text: 'Explain this'
    }
    await act(async () => mocks.screenshotListeners.get('chat.screenshot.attachment')?.(capture))
    expect(mocks.surfaceProps?.text).toBe('Agent draft\nExplain this')
    expect(mocks.files).toEqual([expect.objectContaining({ blob: expect.any(Blob), type: 'image' })])
    expect(mocks.sendMessage).not.toHaveBeenCalled()
    await act(async () => mocks.screenshotListeners.get('chat.screenshot.attachment')?.(capture))
    expect(mocks.files).toHaveLength(1)
    expect(mocks.ipcApiRequest).toHaveBeenCalledWith('chat.screenshot.received', {
      deliveryId: 'agent-capture',
      accepted: true
    })
  })

  it('keeps the composer aligned with a message column a compact window narrows', () => {
    render(
      <ChatSidePaddingProvider sidePaddingPx={12}>
        <AgentComposer
          agentId="agent-1"
          sessionId="session-1"
          sendMessage={mocks.sendMessage}
          stop={mocks.stop}
          isStreaming={false}
        />
      </ChatSidePaddingProvider>
    )

    expect(mocks.surfaceProps?.sidePaddingPx).toBe(12)
  })

  it('limits Session knowledge choices to the Agent static binding', () => {
    mocks.knowledgeBases = [knowledgeBaseOne, knowledgeBaseTwo]
    mocks.agentKnowledgeBaseIds = [knowledgeBaseOne.id]
    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    expect(mocks.derivedToolState?.selectableKnowledgeBases).toEqual([knowledgeBaseOne])
    expect(mocks.runtimeHostProps?.session).toMatchObject({ knowledgeBaseIds: [knowledgeBaseOne.id] })
    expect(mocks.surfaceProps?.resolveKnowledgeBaseMarker?.(knowledgeBaseOne.name)).toMatchObject({
      id: `knowledge:${knowledgeBaseOne.id}`,
      kind: 'knowledge'
    })
    expect(mocks.surfaceProps?.resolveKnowledgeBaseMarker?.(knowledgeBaseTwo.name)).toBeNull()
  })

  it('sends the selected knowledge scope on consecutive Agent turns without clearing it', async () => {
    mocks.knowledgeBases = [knowledgeBaseOne]
    const view = render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    void act(() => mocks.setSelectedKnowledgeBases([knowledgeBaseOne]))
    view.rerender(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )
    mocks.draftTokens = [knowledgeBaseToken(knowledgeBaseOne)]

    fireEvent.click(screen.getByText('send'))
    await waitFor(() => expect(mocks.sendMessage).toHaveBeenCalledTimes(1))
    expect(mocks.sendMessage.mock.calls[0][1].body.userMessageParts).toContainEqual({
      type: 'data-knowledge-scope',
      data: { baseIds: [knowledgeBaseOne.id] }
    })

    mocks.draftText = 'second question'
    fireEvent.click(screen.getByText('send'))
    await waitFor(() => expect(mocks.sendMessage).toHaveBeenCalledTimes(2))
    expect(mocks.sendMessage.mock.calls[1][1].body.userMessageParts).toContainEqual({
      type: 'data-knowledge-scope',
      data: { baseIds: [knowledgeBaseOne.id] }
    })
    expect(mocks.selectedKnowledgeBases).toEqual([knowledgeBaseOne])
  })

  it('omits the Agent scope part after the knowledge selection is cleared', async () => {
    mocks.knowledgeBases = [knowledgeBaseOne]
    const view = render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    void act(() => mocks.setSelectedKnowledgeBases([knowledgeBaseOne]))
    view.rerender(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )
    void act(() => mocks.setSelectedKnowledgeBases([]))
    mocks.draftTokens = []
    view.rerender(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    fireEvent.click(screen.getByText('send'))
    await waitFor(() => expect(mocks.sendMessage).toHaveBeenCalledOnce())
    expect(mocks.sendMessage.mock.calls[0][1].body.userMessageParts).not.toContainEqual(
      expect.objectContaining({ type: 'data-knowledge-scope' })
    )
  })

  it('restores a queued Agent message knowledge scope when editing it', async () => {
    mocks.knowledgeBases = [knowledgeBaseOne, knowledgeBaseTwo]
    const view = render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming
      />
    )

    void act(() => mocks.setSelectedKnowledgeBases([knowledgeBaseOne]))
    mocks.draftTokens = [knowledgeBaseToken(knowledgeBaseOne)]
    view.rerender(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming
      />
    )
    fireEvent.click(screen.getByText('send'))
    await waitFor(() => expect(getQueueDock()).toBeTruthy())
    const queued = getQueueDock()
    expect(queued.props.items[0].payload.userMessageParts).toContainEqual({
      type: 'data-knowledge-scope',
      data: { baseIds: [knowledgeBaseOne.id] }
    })

    void act(() => mocks.setSelectedKnowledgeBases([knowledgeBaseTwo]))
    await act(async () => queued.props.onEdit(queued.props.items[0].id))
    expect(mocks.selectedKnowledgeBases).toEqual([knowledgeBaseOne])
    expect(composerDraftService.hasEdit('agent.composer_draft.session_session-1')).toBe(true)
    view.unmount()
    expect(composerDraftService.hasEdit('agent.composer_draft.session_session-1')).toBe(false)
  })

  it('consumes queued items without swapping the edited message into the queue', async () => {
    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming
        launchOptions={{
          initialDraft: { text: 'message under edit', tokens: [] },
          editing: { messageId: 'message-1', onCancel: vi.fn() }
        }}
      />
    )
    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text: 'queued A', tokens: [] })
    })
    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text: 'queued B', tokens: [] })
    })
    const [queuedA, queuedB] = getQueueDock().props.items

    await act(async () => getQueueDock().props.onEdit(queuedA.id))
    await act(async () => getQueueDock().props.onEdit(queuedB.id))

    expect(mocks.surfaceProps?.text).toBe('queued B')
    expect(getQueueDock()).toBeUndefined()
  })

  it('lets a historical message edit submit the selected reasoning, service tier and Fast options', async () => {
    const user = userEvent.setup()
    const realControls = [
      vi.spyOn(ui, 'Button').mockImplementation(Button),
      vi.spyOn(ui, 'Popover').mockImplementation(Popover),
      vi.spyOn(ui, 'PopoverContent').mockImplementation(PopoverContent),
      vi.spyOn(ui, 'PopoverTrigger').mockImplementation(PopoverTrigger),
      vi.spyOn(ui, 'RadioGroup').mockImplementation(RadioGroup),
      vi.spyOn(ui, 'RadioGroupItem').mockImplementation(RadioGroupItem)
    ]
    mocks.useRealSpeedControl = true
    mocks.agentConfiguration = { reasoning_effort: 'low' }
    mocks.modelResult = {
      ...model,
      supportsFastMode: true,
      capabilities: [MODEL_CAPABILITY.REASONING],
      reasoning: {
        controls: [{ kind: 'effort', values: ['low', 'high'] }],
        selectableEfforts: ['low', 'high']
      },
      requestControls: { serviceTier: { default: 'standard', options: ['standard', 'flex'] } }
    }
    const props: TestComposerProps = {
      agentId: 'agent-1',
      sessionId: 'session-1',
      sendMessage: mocks.sendMessage,
      stop: mocks.stop,
      isStreaming: false,
      canChangeModel: false,
      launchOptions: {
        initialDraft: { text: 'Original message', tokens: [] },
        editing: { messageId: 'message-1', onCancel: vi.fn() }
      }
    }
    const view = render(<AgentComposer {...props} />)

    try {
      expect(screen.getByRole('button', { name: /Claude Sonnet 4\.5/ })).toBeDisabled()
      await user.click(screen.getByRole('button', { name: 'agent.speed.title' }))
      await user.click(screen.getByRole('radio', { name: 'assistants.settings.reasoning_effort.high' }))
      await user.click(screen.getByRole('radio', { name: 'agent.speed.service_tier.flex' }))
      // Publish the saved Agent configuration as the owning page would.
      view.rerender(<AgentComposer {...props} />)
      await user.click(screen.getByRole('radio', { name: 'agent.speed.fast' }))
      await user.click(screen.getByRole('button', { name: 'send' }))

      expect(mocks.sendMessage).toHaveBeenCalledWith(
        { text: 'hello' },
        {
          body: expect.objectContaining({
            agentId: 'agent-1',
            sessionId: 'session-1',
            reasoningEffort: 'high',
            serviceTier: 'flex',
            fastMode: true
          })
        }
      )
    } finally {
      view.unmount()
      realControls.forEach((control) => control.mockRestore())
    }
  })

  it('captures Fast in the submitted Work Agent turn', async () => {
    mocks.modelResult = { ...model, supportsFastMode: true }
    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    act(() => mocks.speedControlProps?.onFastModeChange(true))
    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text: 'Use Fast', tokens: [] })
    })

    expect(mocks.sendMessage).toHaveBeenCalledWith(
      { text: 'Use Fast' },
      {
        body: expect.objectContaining({
          agentId: 'agent-1',
          sessionId: 'session-1',
          fastMode: true
        })
      }
    )
  })

  it('keeps the saved Default choice when editing a queued middle-effort request', async () => {
    mocks.modelResult = {
      ...model,
      capabilities: [MODEL_CAPABILITY.REASONING],
      reasoning: {
        controls: [{ kind: 'effort', values: ['none', 'low', 'high'] }],
        selectableEfforts: ['none', 'low', 'high']
      }
    }
    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming
      />
    )
    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text: 'queued with Default', tokens: [] })
    })

    const dock = getQueueDock()
    expect(dock.props.items[0].payload.reasoningEffort).toBe('low')
    mocks.updateAgent.mockClear()
    await act(async () => dock.props.onEdit(dock.props.items[0].id))

    expect(mocks.speedControlProps?.reasoningEffort).toBe('default')
    expect(mocks.updateAgent).not.toHaveBeenCalledWith(
      expect.objectContaining({ configuration: expect.objectContaining({ reasoning_effort: expect.anything() }) }),
      expect.anything()
    )
    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text: 'edited text only', tokens: [] })
    })
    expect(getQueueDock().props.items[0].payload).toMatchObject({
      reasoningEffort: 'low',
      reasoningEffortSelection: 'default'
    })
  })

  it('restores queued reasoning and Fast controls when editing the item', async () => {
    mocks.updateAgent.mockReturnValue(new Promise(() => undefined))
    mocks.modelResult = {
      ...model,
      supportsFastMode: true,
      capabilities: [MODEL_CAPABILITY.REASONING],
      reasoning: {
        controls: [{ kind: 'effort', values: ['low', 'high'] }],
        selectableEfforts: ['low', 'high']
      },
      requestControls: { serviceTier: { default: 'standard', options: ['standard', 'fast', 'flex'] } }
    }
    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming
      />
    )

    act(() => {
      mocks.speedControlProps?.onReasoningEffortChange('high')
      mocks.speedControlProps?.onServiceTierChange('flex')
      mocks.speedControlProps?.onFastModeChange(true)
    })
    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text: 'queued controls', tokens: [] })
    })

    act(() => {
      mocks.speedControlProps?.onReasoningEffortChange('low')
      mocks.speedControlProps?.onServiceTierChange('standard')
      mocks.speedControlProps?.onFastModeChange(false)
    })
    const dock = getQueueDock()
    await act(async () => {
      await dock.props.onEdit(dock.props.items[0].id)
    })

    expect(mocks.speedControlProps?.reasoningEffort).toBe('high')
    expect(mocks.speedControlProps?.serviceTier).toBe('flex')
    expect(mocks.speedControlProps?.fastMode).toBe(true)
  })

  it('submits the lower middle application tier when the model has no declared default', async () => {
    mocks.modelResult = {
      ...model,
      capabilities: [MODEL_CAPABILITY.REASONING],
      reasoning: {
        controls: [{ kind: 'effort', values: ['none', 'low', 'high'] }],
        selectableEfforts: ['none', 'low', 'high']
      }
    }

    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )
    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text: 'match the UI', tokens: [] })
    })

    expect(mocks.sendMessage).toHaveBeenCalledWith(
      { text: 'match the UI' },
      { body: expect.objectContaining({ reasoningEffort: 'low' }) }
    )
  })

  it('clears Fast when the current provider-model pair loses support', async () => {
    mocks.modelResult = { ...model, supportsFastMode: true }
    const view = render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    act(() => mocks.speedControlProps?.onFastModeChange(true))
    expect(mocks.speedControlProps?.fastMode).toBe(true)

    mocks.modelResult = { ...model, supportsFastMode: false }
    view.rerender(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    await waitFor(() => expect(mocks.speedControlProps?.fastMode).toBe(false))
  })

  it('blocks the send button with a model-required prompt when the agent has no configured model', async () => {
    mocks.modelResult = undefined

    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    expect(mocks.surfaceProps?.sendDisabled).toBe(true)
    expect(mocks.surfaceProps?.sendBlockedReason).toBe('code.model_required')
    expect(mocks.runtimeHostProps).toMatchObject({
      model: undefined,
      session: expect.objectContaining({ agentId: 'agent-1', sessionId: 'session-1' })
    })

    await mocks.surfaceProps?.onSendDraft({ text: 'hello', tokens: [] })

    expect(mocks.sendMessage).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledWith('code.model_required')
  })

  it('sends directly via the steer option while streaming, bypassing the queue', async () => {
    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming
      />
    )

    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text: 'hello', tokens: [] }, { steer: true })
    })

    expect(mocks.sendMessage).toHaveBeenCalledTimes(1)
    expect(getQueueDock()).toBeFalsy()
  })

  it('steers every busy send without queueing when the host cannot keep a queue', async () => {
    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming
        steerWhileBusy
      />
    )

    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text: 'hello', tokens: [] })
    })

    expect(mocks.sendMessage).toHaveBeenCalledTimes(1)
    expect(getQueueDock()).toBeFalsy()
    expect(mocks.surfaceProps?.steerShortcut).toBeUndefined()
  })

  it('treats the steer option as a plain send when idle', async () => {
    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text: 'hello', tokens: [] }, { steer: true })
    })

    expect(mocks.sendMessage).toHaveBeenCalledTimes(1)
    expect(getQueueDock()).toBeFalsy()
  })

  it('clears the originating session on acceptance even after the submitting editor closes', async () => {
    const pending = createDeferred<boolean>()
    mocks.sendMessage.mockReturnValueOnce(pending.promise)
    const composer = (
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )
    const view = render(composer)
    act(() => mocks.surfaceProps?.onTextChange('sent once'))
    let submitted!: Promise<void>
    act(() => {
      submitted = mocks.surfaceProps!.onSendDraft({ text: 'sent once', tokens: [] }) as Promise<void>
    })
    await waitFor(() => expect(mocks.sendMessage).toHaveBeenCalledOnce())
    view.unmount()
    await act(async () => {
      pending.resolve(true)
      await submitted
    })
    render(composer)
    expect(mocks.surfaceProps?.text).toBe('')
  })

  it('keeps the draft and leaves the queue empty when a steer send fails while streaming', async () => {
    mocks.sendMessage.mockRejectedValueOnce(new Error('send failed'))
    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming
      />
    )

    act(() => {
      mocks.surfaceProps?.onTextChange('hello')
    })
    await waitFor(() => expect(mocks.surfaceProps?.text).toBe('hello'))

    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text: 'hello', tokens: [] }, { steer: true })
    })

    expect(mocks.sendMessage).toHaveBeenCalledTimes(1)
    expect(getQueueDock()).toBeFalsy()
    expect(toast.errorFromException).toHaveBeenCalledWith(expect.objectContaining({ message: 'send failed' }))
    expect(mocks.surfaceProps?.text).toBe('hello')
    expect(vi.mocked(cacheService.set)).toHaveBeenLastCalledWith(
      'agent.composer_draft.session_session-1',
      expect.objectContaining({ text: 'hello' }),
      undefined
    )
  })

  it('dispatches the same Plan Only launcher for a local Shift+Tab shortcut', async () => {
    mocks.pinnedToolIds = ['permission-mode']
    const togglePlan = vi.fn()
    mocks.optionalQuickPanel = { isVisible: false } as typeof mocks.optionalQuickPanel
    mocks.toolLaunchers = [
      { id: 'permission-mode', kind: 'group', sources: ['popover'], label: 'Permission Mode', icon: null, submenu: [] },
      { id: 'plan-mode', kind: 'command', sources: ['root-panel'], label: 'Plan Only', icon: null, action: togglePlan }
    ]
    const info = {
      models: [],
      images: false,
      resume: true,
      configOptions: [
        {
          id: 'allow_all',
          name: 'Allow All',
          type: 'boolean' as const,
          currentValue: false
        },
        {
          id: 'detail',
          name: 'Answer detail',
          type: 'select' as const,
          currentValue: 'brief',
          options: [
            { value: 'brief', name: 'Brief' },
            { value: 'full', name: 'Detailed' }
          ]
        }
      ],
      mode: {
        id: 'mode',
        currentValue: 'default',
        options: [
          { value: 'default', name: 'Always Ask', permissionMode: 'default' },
          { value: 'plan', name: 'Plan', permissionMode: 'plan' },
          { value: 'yolo', name: 'YOLO', permissionMode: 'bypassPermissions' }
        ]
      }
    }
    mocks.ipcApiRequest.mockImplementation(async (route) => (route === 'ai.local_agents.session_info' ? { info } : {}))
    const props = {
      agentId: 'agent-1',
      sessionId: 'session-1',
      resolvedAgent: { ...createControlledAgent(), type: 'local' as const },
      resolvedModel: undefined,
      sendMessage: mocks.sendMessage,
      stop: mocks.stop,
      isStreaming: false
    }
    const view = render(<AgentComposer {...props} />)
    const getControls = () => within(screen.getByTestId('composer-send-accessory'))
    await waitFor(() => expect(mocks.runtimeHostProps?.session?.localPermission?.mode).toEqual(info.mode))
    expect(screen.getByRole('button', { name: /agent\.settings\.permissionMode\.title/ })).toBeEnabled()
    expect(getControls().queryByLabelText('code.adv.permission_mode')).toBeNull()
    expect(getControls().queryByLabelText('local_agents.configuration')).not.toBeInTheDocument()

    act(() => mocks.surfaceProps?.onShiftTab?.())
    expect(togglePlan).toHaveBeenCalledWith(
      expect.objectContaining({ source: 'root-panel', quickPanel: mocks.optionalQuickPanel })
    )

    for (const isStreaming of [true, false]) {
      view.rerender(<AgentComposer {...props} isStreaming={isStreaming} />)
      expect(mocks.runtimeHostProps?.session?.localPermission?.disabled).toBe(isStreaming)
    }
  })

  it.each<{ name: string; mode: LocalAgentSelection }>([
    {
      name: 'OpenCode',
      mode: {
        id: 'mode',
        application: 'session',
        currentValue: 'build',
        options: [
          { value: 'build', name: 'Build', permissionMode: 'default' },
          { value: 'plan', name: 'Plan', permissionMode: 'plan' }
        ]
      }
    },
    {
      name: 'Antigravity',
      mode: {
        id: 'mode',
        application: 'session',
        currentValue: 'default',
        options: [
          { value: 'default', name: 'Default', permissionMode: 'default' },
          { value: 'acceptEdits', name: 'Accept Edits' },
          { value: 'auto', name: 'Auto' },
          { value: 'plan', name: 'Plan', restrictHost: true }
        ]
      }
    }
  ])('shows the shared permission menu for $name without a separate session mode selector', async ({ mode }) => {
    mocks.pinnedToolIds = ['permission-mode']
    mocks.toolLaunchers = [
      { id: 'permission-mode', kind: 'group', sources: ['popover'], label: 'Permission Mode', icon: null, submenu: [] }
    ]
    const hostPermission: LocalAgentSelection = {
      id: 'cherry:host-permissions',
      currentValue: mode.currentValue === 'plan' ? 'plan' : 'default',
      application: 'session',
      hostManaged: true,
      options: [
        { value: 'default', name: 'Ask Before Acting', permissionMode: 'default' },
        { value: 'acceptEdits', name: 'Auto-accept Edits', permissionMode: 'acceptEdits' },
        { value: 'bypassPermissions', name: 'Full Access', permissionMode: 'bypassPermissions' },
        ...(mode.options.some(({ permissionMode }) => permissionMode === 'plan')
          ? [{ value: 'plan', name: 'Plan', permissionMode: 'plan' as const }]
          : [])
      ]
    }
    mocks.ipcApiRequest.mockResolvedValue({
      info: { models: [], images: true, resume: true, mode, hostPermission }
    })
    render(
      <AgentComposer
        sessionId="session-1"
        agentId="agent-1"
        resolvedAgent={{ ...createControlledAgent(), type: 'local' }}
        resolvedModel={undefined}
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )
    expect(await screen.findByRole('button', { name: /agent\.settings\.permissionMode\.title/ })).toBeEnabled()
    expect(
      within(screen.getByTestId('composer-send-accessory')).queryByLabelText('local_agents.configuration')
    ).toBeNull()
  })

  it('displays runtime permission choices alongside pinned Cherry resource controls', async () => {
    mocks.pinnedToolIds = ['permission-mode', 'knowledge-base', 'skills', 'mcp-status']
    mocks.toolLaunchers = [
      { id: 'permission-mode', kind: 'group', sources: ['popover'], label: 'Permission Mode', icon: null, submenu: [] }
    ]
    mocks.ipcApiRequest.mockResolvedValue({
      info: null,
      idleMode: {
        id: 'mode',
        currentValue: 'manual',
        options: [
          { value: 'manual', name: 'Manual review', permissionMode: 'default' },
          { value: 'edit', name: 'Review edits', permissionMode: 'acceptEdits' }
        ]
      }
    })
    render(
      <AgentComposer
        sessionId="session-1"
        agentId="agent-1"
        resolvedAgent={{ ...createControlledAgent(), type: 'local' }}
        resolvedModel={undefined}
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )
    expect(mocks.runtimeHostProps?.session?.localPermission?.disabled).toBe(false)
    expect(await screen.findByRole('button', { name: /agent\.settings\.permissionMode\.title/ })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'chat.input.knowledge_base' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'plugins.skills' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'MCP' })).toBeInTheDocument()
  })

  it('renders Pi effort without treating it as a permission mode', async () => {
    MockUseDataApiUtils.mockQueryData('/models', [])
    mocks.ipcApiRequest.mockResolvedValue({
      info: {
        models: [],
        images: true,
        resume: true,
        thoughtLevel: {
          id: 'legacy-mode',
          application: 'session',
          currentValue: 'medium',
          options: [
            { value: 'off', name: 'Thinking: off' },
            { value: 'minimal', name: 'Thinking: minimal' },
            { value: 'low', name: 'Thinking: low' },
            { value: 'medium', name: 'Thinking: medium' }
          ]
        }
      }
    })
    render(
      <AgentComposer
        sessionId="session-pi"
        agentId="agent-pi"
        resolvedAgent={{
          ...createControlledAgent(),
          type: 'local',
          localRuntime: { presetId: 'pi-acp' } as any
        }}
        resolvedModel={undefined}
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    const getControls = () => within(screen.getByTestId('composer-send-accessory'))
    expect(getControls().queryByRole('button', { name: 'code.adv.permission_mode' })).not.toBeInTheDocument()
    expect(getControls().queryByRole('button', { name: 'local_agents.configuration' })).not.toBeInTheDocument()
    expect(getControls().getByRole('button', { name: 'button.select_model' })).toBeInTheDocument()
    const effortBtn = await getControls().findByRole('button', { name: 'agent.speed.title' })
    expect(effortBtn).toHaveTextContent('assistants.settings.reasoning_effort.medium')
  })

  it('keeps native execution options available without adding an input control', async () => {
    const permissionsOption = {
      id: 'permissions',
      application: 'session',
      name: 'Permissions',
      type: 'select' as const,
      currentValue: 'default',
      options: [
        { value: 'default', name: 'Default', permissionMode: 'default' },
        { value: 'bypass', name: 'Bypass', permissionMode: 'bypassPermissions' }
      ]
    }
    const reasoningOption = {
      id: 'reasoning',
      name: 'Model default',
      category: 'model_config',
      type: 'select' as const,
      currentValue: 'medium',
      options: [
        { value: 'off', name: 'Off' },
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
        { value: 'max', name: 'Max' }
      ]
    }
    const executionMode = {
      id: 'execution-environment',
      name: 'Execution environment',
      category: 'mode',
      type: 'select' as const,
      currentValue: 'local',
      options: [
        { value: 'local', name: 'Local' },
        { value: 'orb', name: 'Orb' }
      ]
    }
    const workflow = {
      id: 'mode',
      name: 'Workflow',
      role: 'mode',
      type: 'select' as const,
      currentValue: 'agent',
      options: [
        { value: 'agent', name: 'Agent' },
        { value: 'autopilot', name: 'Autopilot' }
      ]
    }
    mocks.ipcApiRequest.mockResolvedValue({
      info: {
        models: [],
        images: true,
        resume: true,
        mode: permissionsOption,
        configOptions: [executionMode, workflow, reasoningOption]
      }
    })
    mocks.runtimeHostProps = undefined

    render(
      <AgentComposer
        sessionId="session-config-routing"
        agentId="agent-amp"
        resolvedAgent={{
          ...createControlledAgent(),
          type: 'local',
          localRuntime: { presetId: 'amp-acp' } as any
        }}
        resolvedModel={undefined}
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    await waitFor(() =>
      expect(mocks.runtimeHostProps?.session?.localPermission).toMatchObject({
        mode: { id: 'permissions', currentValue: 'default' },
        options: [executionMode, workflow]
      })
    )

    const getControls = () => within(screen.getByTestId('composer-send-accessory'))
    expect(getControls().queryByRole('button', { name: 'agent.speed.title' })).not.toBeInTheDocument()
    expect(getControls().queryByRole('button', { name: 'local_agents.configuration' })).not.toBeInTheDocument()
  })

  it('displays negotiated ACP effort and omits the unsupported context meter', async () => {
    const thinkingOption = {
      id: 'reasoning-budget',
      application: 'session',
      currentValue: 'high',
      options: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' }
      ]
    }
    const extraBool = {
      id: 'notifications',
      name: 'Notifications',
      type: 'boolean' as const,
      currentValue: true
    }
    mocks.ipcApiRequest.mockResolvedValue({
      info: { models: [], images: true, resume: true, thoughtLevel: thinkingOption, configOptions: [extraBool] }
    })
    MockUseCacheUtils.setSharedCacheValue('agent.session.context_usage.session-thinking-role', {
      result: {
        status: 'unsupported',
        error: { operation: 'contextUsage', code: 'unsupported', message: 'Not supported' }
      }
    })
    mocks.sessionLayout = 'time'

    render(
      <AgentComposer
        sessionId="session-thinking-role"
        agentId="agent-acp-thinking"
        resolvedAgent={{
          ...createControlledAgent(),
          type: 'local',
          localRuntime: { presetId: 'antigravity-acp' } as any
        }}
        resolvedModel={undefined}
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    const accessory = within(screen.getByTestId('composer-send-accessory'))
    expect(accessory.getByRole('button', { name: 'button.select_model' })).toBeInTheDocument()
    await waitFor(() =>
      expect(accessory.getByRole('button', { name: 'agent.speed.title' })).toHaveTextContent(
        'assistants.settings.reasoning_effort.high'
      )
    )
    expect(accessory.queryByRole('menuitemradio', { name: 'High' })).not.toBeInTheDocument()
    expect(accessory.queryByRole('button', { name: 'local_agents.configuration' })).not.toBeInTheDocument()
    expect(accessory.queryByRole('meter')).not.toBeInTheDocument()
    expect(accessory.queryByRole('status')).not.toBeInTheDocument()
    expect(accessory.queryByLabelText(/context_usage/)).not.toBeInTheDocument()
  })

  it('allows arbitrary workspace files including images and audio for local agents even when ACP capabilities are false', async () => {
    mocks.ipcApiRequest.mockImplementation(async (route) =>
      route === 'ai.local_agents.session_info'
        ? { info: { models: [], images: false, audio: false, resume: false, supportsEmbeddedContext: false } }
        : null
    )

    const renderComposer = (props: { sessionId: string; agentId: string; presetId: string }) => (
      <AgentComposer
        sessionId={props.sessionId}
        agentId={props.agentId}
        resolvedAgent={{
          ...createControlledAgent(),
          type: 'local',
          localRuntime: { presetId: props.presetId, enabled: true } as any
        }}
        resolvedModel={undefined}
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    const { rerender } = render(
      renderComposer({ sessionId: 'session-acp-caps', agentId: 'agent-acp', presetId: 'pi-acp' })
    )

    await waitFor(() =>
      expect(mocks.ipcApiRequest).toHaveBeenCalledWith('ai.local_agents.session_info', expect.anything())
    )
    expect(mocks.derivedToolState?.couldAddImageFile).toBe(true)
    const acpExts = mocks.surfaceProps?.supportedExts ?? []
    expect(acpExts).toContain(anyFileExt)
    expect(isSupportedExtension('.sqlite', acpExts)).toBe(true)
    expect(isSupportedExtension('.png', acpExts)).toBe(true)
    expect(isSupportedExtension('.mp3', acpExts)).toBe(true)

    // File-pane attach allows images and audio for local agents (transport degrades to local paths).
    await act(async () => {
      await EventEmitter.emit(EVENT_NAMES.ATTACH_AGENT_COMPOSER_PATH, {
        topicId: 'agent-session:session-acp-caps',
        path: '/ws/photo.png',
        kind: 'file'
      })
    })
    rerender(renderComposer({ sessionId: 'session-acp-caps', agentId: 'agent-acp', presetId: 'pi-acp' }))
    await act(async () => {
      await EventEmitter.emit(EVENT_NAMES.ATTACH_AGENT_COMPOSER_PATH, {
        topicId: 'agent-session:session-acp-caps',
        path: '/ws/voice.mp3',
        kind: 'file'
      })
    })
    expect(mocks.files).toEqual([
      expect.objectContaining({ path: '/ws/photo.png' }),
      expect.objectContaining({ path: '/ws/voice.mp3' })
    ])
    expect(toast.info).not.toHaveBeenCalledWith('chat.input.file_not_supported')

    // Native protocols (Claude/Codex) attach arbitrary files including images and audio by path.
    rerender(renderComposer({ sessionId: 'session-claude-files', agentId: 'agent-claude', presetId: 'claude' }))
    const claudeExts = mocks.surfaceProps?.supportedExts ?? []
    expect(claudeExts).toContain(anyFileExt)
    expect(isSupportedExtension('.png', claudeExts)).toBe(true)
    expect(isSupportedExtension('.mp3', claudeExts)).toBe(true)
    expect(isSupportedExtension('.sqlite', claudeExts)).toBe(true)
  })

  it('uses the controlled session, agent, and model context', () => {
    const resolvedAgent = {
      id: 'agent-1',
      name: 'Agent',
      type: 'claude-code',
      model: model.id,
      configuration: {}
    } as any
    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sessionOverride={{
          workspaceId: 'workspace-1',
          workspace: { id: 'workspace-1', type: 'user', name: 'Workspace 1', path: '/workspace' }
        }}
        resolvedAgent={resolvedAgent}
        resolvedModel={model}
        resolvedWorkspaceWarning={null}
        externalContextControls
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    expect(mocks.runtimeHostProps?.model).toBe(model)
    expect(mocks.runtimeHostProps?.session?.agentId).toBe('agent-1')
  })

  it('loads and persists the agent reasoning effort without replacing other configuration', () => {
    mocks.agentConfiguration = { permission_mode: 'plan', reasoning_effort: 'high' }
    mocks.modelResult = {
      ...model,
      reasoning: {
        controls: [{ kind: 'effort', values: ['low', 'high'] }],
        selectableEfforts: ['low', 'high']
      }
    }

    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    expect(mocks.speedControlProps?.reasoningEffort).toBe('high')

    act(() => mocks.speedControlProps?.onReasoningEffortChange('low'))

    expect(mocks.updateAgent).toHaveBeenCalledWith(
      {
        id: 'agent-1',
        configuration: { reasoning_effort: 'low' },
        reasoningValidationModelId: model.id
      },
      { showSuccessToast: false }
    )
    expect(mocks.speedControlProps?.reasoningEffort).toBe('low')
  })

  it('persists and snapshots the selected Agent service tier', async () => {
    mocks.modelResult = {
      ...model,
      requestControls: { serviceTier: { default: 'standard', options: ['standard', 'fast', 'flex'] } }
    }

    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    act(() => mocks.speedControlProps?.onServiceTierChange('flex'))
    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text: 'use flex', tokens: [] })
    })

    expect(mocks.updateAgent).toHaveBeenCalledWith(
      { id: 'agent-1', configuration: { service_tier: 'flex' } },
      { showSuccessToast: false }
    )
    expect(mocks.sendMessage).toHaveBeenCalledWith(
      { text: 'use flex' },
      { body: expect.objectContaining({ serviceTier: 'flex' }) }
    )
  })

  it('updates the session model from the inline model selector when model changes are allowed', () => {
    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        canChangeModel
        isStreaming={false}
      />
    )

    fireEvent.click(screen.getByText('select model 2'))

    expect(mocks.updateSession).toHaveBeenCalledWith(
      { id: 'session-1', model: 'anthropic::claude-opus-4' },
      { showSuccessToast: false }
    )
    expect(mocks.updateModel).not.toHaveBeenCalled()
  })

  it('carries a local reasoning edit into a model update only while that edit is pending', () => {
    mocks.updateAgent.mockImplementationOnce(() => new Promise(() => undefined))

    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        canChangeModel
        isStreaming={false}
      />
    )

    act(() => mocks.speedControlProps?.onReasoningEffortChange('high'))
    fireEvent.click(screen.getByText('select model 2'))

    expect(mocks.updateSession).toHaveBeenCalledWith(
      { id: 'session-1', model: 'anthropic::claude-opus-4' },
      { showSuccessToast: false }
    )
    expect(mocks.updateAgent).toHaveBeenCalledWith(
      {
        id: 'agent-1',
        configuration: { reasoning_effort: 'high' },
        // The effort save validates against the session-effective model, not
        // the agent default (inv_98911732422a84bf).
        reasoningValidationModelId: model.id
      },
      { showSuccessToast: false }
    )
    expect(mocks.updateModel).not.toHaveBeenCalled()
  })

  it('does not replay a captured reasoning edit over a newer external save (inv_b84ca94ae8d72b50)', async () => {
    // The high edit's own save is still in flight when the model switch
    // starts; before the switch finishes, another surface (agent settings,
    // another window) persists low. The component's refs cannot see that
    // save, so the replay must re-read the agent and stand down.
    const dataApiGetBase = vi.mocked(dataApiService.get).getMockImplementation()
    vi.mocked(dataApiService.get).mockImplementation((async (path: string, options?: unknown) => {
      if (path === '/agents/agent-1') return { id: 'agent-1', configuration: { reasoning_effort: 'low' } }
      return dataApiGetBase?.(path as never, options as never)
    }) as never)
    mocks.updateAgent.mockImplementation(() => new Promise(() => undefined))

    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        canChangeModel
        isStreaming={false}
      />
    )

    act(() => mocks.speedControlProps?.onReasoningEffortChange('high'))
    fireEvent.click(screen.getByText('select model 2'))

    await waitFor(() =>
      expect(mocks.updateSession).toHaveBeenCalledWith(
        { id: 'session-1', model: 'anthropic::claude-opus-4' },
        { showSuccessToast: false }
      )
    )
    await waitFor(() => expect(mocks.speedControlProps?.reasoningEffort).toBe('default'))
    // Only the user's own high save ran: the captured edit must not replay
    // over the newer external low.
    expect(mocks.updateAgent).toHaveBeenCalledTimes(1)
  })

  it('never replays a captured reasoning edit after a model switch, even when the persisted value equals the start (inv_58f93a93e82c4393)', async () => {
    // Same race as inv_b84ca94ae8d72b50, but the intervening external save
    // re-persisted the SAME value the edit started from (default). Value
    // equality cannot identify that save and the API has no conditional
    // write, so the switch must not replay at all: the selection-time save
    // is the only write (cherry-pr-review inv_58f93a93e82c4393#f1).
    const dataApiGetBase = vi.mocked(dataApiService.get).getMockImplementation()
    vi.mocked(dataApiService.get).mockImplementation((async (path: string, options?: unknown) => {
      if (path === '/agents/agent-1') return { id: 'agent-1', configuration: { reasoning_effort: 'default' } }
      return dataApiGetBase?.(path as never, options as never)
    }) as never)
    mocks.updateAgent.mockImplementation(() => new Promise(() => undefined))

    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        canChangeModel
        isStreaming={false}
      />
    )

    act(() => mocks.speedControlProps?.onReasoningEffortChange('high'))
    fireEvent.click(screen.getByText('select model 2'))

    await waitFor(() =>
      expect(mocks.updateSession).toHaveBeenCalledWith(
        { id: 'session-1', model: 'anthropic::claude-opus-4' },
        { showSuccessToast: false }
      )
    )
    await waitFor(() => expect(mocks.speedControlProps?.reasoningEffort).toBe('default'))
    // Only the user's own high save ran: no replay, however a freshness
    // read would have answered.
    expect(mocks.updateAgent).toHaveBeenCalledTimes(1)
  })

  it('does not replay a captured reasoning edit superseded during the model switch (inv_749a7063976e49cf)', async () => {
    // The user picks low through the same composer while the model switch is
    // still in flight. No replay exists anymore (inv_58f93a93e82c4393), so
    // the two selection-time saves are the only writes.
    mocks.updateAgent.mockImplementation(() => new Promise(() => undefined))

    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        canChangeModel
        isStreaming={false}
      />
    )

    act(() => mocks.speedControlProps?.onReasoningEffortChange('high'))
    fireEvent.click(screen.getByText('select model 2'))

    await waitFor(() =>
      expect(mocks.updateSession).toHaveBeenCalledWith(
        { id: 'session-1', model: 'anthropic::claude-opus-4' },
        { showSuccessToast: false }
      )
    )
    act(() => mocks.speedControlProps?.onReasoningEffortChange('low'))

    // Only the user's own high and low saves ran: the captured high edit
    // must not replay over the newer low selection (cherry-pr-review
    // inv_749a7063976e49cf#f1).
    expect(mocks.updateAgent).toHaveBeenCalledTimes(2)
    expect(mocks.updateAgent).not.toHaveBeenCalledWith(
      expect.objectContaining({ reasoningValidationModelId: 'anthropic::claude-opus-4' }),
      expect.anything()
    )
  })

  it('does not re-assert a captured reasoning edit against the new model after the switch (inv_58f93a93e82c4393)', async () => {
    // The replay that re-validated the captured edit against nextModel was
    // removed: without a conditional write it could overwrite a newer
    // same-value external save (cherry-pr-review inv_58f93a93e82c4393#f1).
    // The selection-time save is the only write.
    mocks.updateAgent.mockImplementation(() => new Promise(() => undefined))

    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        canChangeModel
        isStreaming={false}
      />
    )

    act(() => mocks.speedControlProps?.onReasoningEffortChange('high'))
    fireEvent.click(screen.getByText('select model 2'))

    await waitFor(() =>
      expect(mocks.updateSession).toHaveBeenCalledWith(
        { id: 'session-1', model: 'anthropic::claude-opus-4' },
        { showSuccessToast: false }
      )
    )
    expect(mocks.updateAgent).toHaveBeenCalledTimes(1)
    expect(mocks.updateAgent).not.toHaveBeenCalledWith(
      expect.objectContaining({ reasoningValidationModelId: 'anthropic::claude-opus-4' }),
      expect.anything()
    )
  })

  it('does not mistake an in-flight model update for a pending reasoning edit', () => {
    mocks.updateSession.mockImplementation(() => new Promise(() => undefined))

    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        canChangeModel
        isStreaming={false}
      />
    )

    fireEvent.click(screen.getByText('select model 2'))
    fireEvent.click(screen.getByText('select reasoning model'))

    expect(mocks.updateSession).toHaveBeenLastCalledWith(
      { id: 'session-1', model: 'anthropic::claude-reasoning' },
      { showSuccessToast: false }
    )
  })

  it('reconciles the session reasoning selection after the model update succeeds', async () => {
    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        canChangeModel
        isStreaming={false}
      />
    )

    act(() => mocks.speedControlProps?.onReasoningEffortChange('high'))
    expect(mocks.speedControlProps?.reasoningEffort).toBe('high')

    fireEvent.click(screen.getByText('select model 2'))

    // Two-session outcome (inv_58f93a93e82c4393): the M1 session keeps the
    // selection-time save of E agent-wide - the model switch must not issue
    // a second write re-normalizing the shared setting against M2 - while
    // this session on M2 shows the normalized effective default.
    await waitFor(() => expect(mocks.speedControlProps?.reasoningEffort).toBe('default'))
    expect(mocks.updateAgent).toHaveBeenCalledTimes(1)
    expect(mocks.updateAgent).toHaveBeenCalledWith(
      {
        id: 'agent-1',
        configuration: { reasoning_effort: 'high' },
        reasoningValidationModelId: model.id
      },
      { showSuccessToast: false }
    )
  })

  it('keeps the session reasoning selection when the model update fails', async () => {
    mocks.modelResult = {
      ...model,
      reasoning: {
        controls: [{ kind: 'effort', values: ['low', 'high'] }],
        selectableEfforts: ['low', 'high']
      }
    }
    mocks.updateSession.mockResolvedValueOnce(undefined)

    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        canChangeModel
        isStreaming={false}
      />
    )

    act(() => mocks.speedControlProps?.onReasoningEffortChange('high'))

    await act(async () => {
      fireEvent.click(screen.getByText('select model 2'))
      await Promise.resolve()
    })

    expect(mocks.speedControlProps?.reasoningEffort).toBe('high')
  })

  it('reconciles from the latest reasoning selection when it changes while the model update is pending', async () => {
    mocks.modelResult = {
      ...model,
      reasoning: {
        controls: [{ kind: 'effort', values: ['low', 'high'] }],
        selectableEfforts: ['low', 'high']
      }
    }
    let finishModelUpdate!: (value: object) => void
    mocks.updateSession.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishModelUpdate = resolve
        })
    )

    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        canChangeModel
        isStreaming={false}
      />
    )

    act(() => mocks.speedControlProps?.onReasoningEffortChange('high'))
    fireEvent.click(screen.getByText('select reasoning model'))
    act(() => mocks.speedControlProps?.onReasoningEffortChange('low'))

    await act(async () => finishModelUpdate({}))

    expect(mocks.speedControlProps?.reasoningEffort).toBe('low')
  })

  it('reveals an external canonical reasoning update after the pending mutation settles', async () => {
    const reasoningUpdate = createDeferred<{ configuration: AgentConfiguration }>()
    mocks.agentConfiguration = { reasoning_effort: 'low' }
    mocks.modelResult = {
      ...model,
      reasoning: {
        controls: [{ kind: 'effort', values: ['low', 'medium', 'high'] }],
        selectableEfforts: ['low', 'medium', 'high']
      }
    }
    mocks.updateAgent.mockReturnValueOnce(reasoningUpdate.promise)
    const props = {
      agentId: 'agent-1',
      sessionId: 'session-1',
      sendMessage: mocks.sendMessage,
      stop: mocks.stop,
      isStreaming: false
    }

    const { rerender } = render(<AgentComposer {...props} />)

    act(() => mocks.speedControlProps?.onReasoningEffortChange('high'))
    expect(mocks.speedControlProps?.reasoningEffort).toBe('high')

    mocks.agentConfiguration = { reasoning_effort: 'medium' }
    rerender(<AgentComposer {...props} />)

    expect(mocks.speedControlProps?.reasoningEffort).toBe('high')

    await act(async () => {
      reasoningUpdate.resolve({ configuration: { reasoning_effort: 'high' } })
      await reasoningUpdate.promise
    })

    expect(mocks.speedControlProps?.reasoningEffort).toBe('medium')
  })

  describe('when saving a reasoning edit fails', () => {
    const props = {
      agentId: 'agent-1',
      sessionId: 'session-1',
      sendMessage: mocks.sendMessage,
      stop: mocks.stop,
      canChangeModel: true,
      isStreaming: false
    }

    beforeEach(() => {
      mocks.agentConfiguration = { reasoning_effort: 'low' }
      mocks.modelResult = {
        ...model,
        reasoning: {
          controls: [{ kind: 'effort', values: ['low', 'medium', 'high'] }],
          selectableEfforts: ['low', 'medium', 'high']
        }
      }
    })

    it('sends the next message with the saved effort', async () => {
      mocks.updateAgent.mockResolvedValueOnce(undefined)
      render(<AgentComposer {...props} />)

      await act(async () => mocks.speedControlProps?.onReasoningEffortChange('high'))

      expect(mocks.speedControlProps?.reasoningEffort).toBe('low')
      await act(async () => {
        await mocks.surfaceProps?.onSendDraft({ text: 'hello', tokens: [] })
      })
      expect(mocks.sendMessage).toHaveBeenCalledWith(
        { text: 'hello' },
        { body: expect.objectContaining({ reasoningEffort: 'low' }) }
      )
    })

    it('does not write the failed effort through the next model update', async () => {
      mocks.updateAgent.mockResolvedValueOnce(undefined)
      render(<AgentComposer {...props} />)

      await act(async () => mocks.speedControlProps?.onReasoningEffortChange('high'))
      fireEvent.click(screen.getByText('select model 2'))

      expect(mocks.updateSession).toHaveBeenCalledWith(
        { id: 'session-1', model: 'anthropic::claude-opus-4' },
        { showSuccessToast: false }
      )
      expect(mocks.updateModel).not.toHaveBeenCalled()
    })

    it('keeps a newer edit when an older one fails', async () => {
      const olderUpdate = createDeferred<undefined>()
      mocks.updateAgent.mockReturnValueOnce(olderUpdate.promise)
      mocks.updateAgent.mockReturnValueOnce(new Promise(() => undefined))
      render(<AgentComposer {...props} />)

      act(() => mocks.speedControlProps?.onReasoningEffortChange('high'))
      act(() => mocks.speedControlProps?.onReasoningEffortChange('medium'))
      await act(async () => {
        olderUpdate.resolve(undefined)
        await olderUpdate.promise
      })

      expect(mocks.speedControlProps?.reasoningEffort).toBe('medium')
      fireEvent.click(screen.getByText('select model 2'))
      expect(mocks.updateSession).toHaveBeenCalledWith(
        { id: 'session-1', model: 'anthropic::claude-opus-4' },
        { showSuccessToast: false }
      )
      expect(mocks.updateModel).not.toHaveBeenCalled()
    })

    it('does not restore the failed effort when an overlapping model update fails afterwards', async () => {
      const reasoningUpdate = createDeferred<undefined>()
      const modelUpdate = createDeferred<undefined>()
      mocks.updateAgent.mockReturnValueOnce(reasoningUpdate.promise)
      mocks.updateModel.mockReturnValueOnce(modelUpdate.promise)
      render(<AgentComposer {...props} />)

      act(() => mocks.speedControlProps?.onReasoningEffortChange('high'))
      fireEvent.click(screen.getByText('select model 2'))
      await act(async () => {
        reasoningUpdate.resolve(undefined)
        await reasoningUpdate.promise
      })
      await act(async () => {
        modelUpdate.resolve(undefined)
        await modelUpdate.promise
      })

      expect(mocks.speedControlProps?.reasoningEffort).toBe('low')
    })
  })

  it('keeps the inline model selector read-only when model changes are locked', () => {
    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        canChangeModel={false}
        isStreaming={false}
      />
    )

    const modelLabel = screen.getByTitle('Claude Sonnet 4.5 | Anthropic')

    expect(modelLabel).toHaveTextContent('Claude Sonnet 4.5')
    expect(modelLabel.closest('button')).toBeDisabled()

    fireEvent.click(screen.getByText('select model 2'))

    expect(mocks.updateSession).not.toHaveBeenCalled()
    expect(mocks.updateModel).not.toHaveBeenCalled()
  })

  it('shows the configured custom provider name in the inline model label', async () => {
    const customModel: Model = {
      ...model,
      id: 'my-custom::custom-model',
      providerId: 'my-custom',
      apiModelId: 'custom-model',
      name: 'Custom Model'
    }
    mocks.providerNames['my-custom'] = 'My Custom Provider'
    mocks.modelResult = customModel

    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    const modelLabel = await screen.findByTitle('Custom Model | My Custom Provider')
    expect(modelLabel).toHaveTextContent('Custom Model')
  })

  it.each([
    { enabled: true, label: 'chat.add.topic.title' },
    { enabled: false, label: 'agent.session.new' }
  ])('routes the shortcut and $label action through the empty session handler', ({ enabled, label }) => {
    const onCreateEmptySession = vi.fn()

    render(
      <MinimalModeContext value={{ enabled, homeTabId: 'agent-tab' }}>
        <TabIdContext value="agent-tab">
          <AgentComposer
            agentId="agent-1"
            sessionId="session-1"
            sendMessage={mocks.sendMessage}
            stop={mocks.stop}
            onCreateEmptySession={onCreateEmptySession}
            isStreaming={false}
          />
        </TabIdContext>
      </MinimalModeContext>
    )

    if (enabled) {
      expect(mocks.pinnedLauncherIds).toEqual([])
      expect(mocks.registeredFooterActions.has('composer-toolbar-settings')).toBe(false)
    } else {
      expect(mocks.pinnedLauncherIds).toContain('composer:new-session')
      expect(mocks.registeredFooterActions.get('composer-toolbar-settings')).toHaveLength(1)
    }

    mocks.shortcutHandlers.get('topic.create')?.()

    expect(onCreateEmptySession).toHaveBeenCalledTimes(1)

    const sessionItem = mocks.surfaceProps?.rootPanelLeadingItems?.find((item) => item.label === label)
    sessionItem?.action?.({ context: {} as any, action: 'enter', item: sessionItem })
    expect(onCreateEmptySession).toHaveBeenCalledTimes(2)
  })

  it('opens a classic-layout empty session through the toolbar, slash action, and shortcut', () => {
    mocks.sessionLayout = 'classic'
    const onCreateEmptySession = vi.fn()

    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        onCreateEmptySession={onCreateEmptySession}
        isStreaming={false}
      />
    )

    const leftControls = screen.getByTestId('composer-left-controls')
    const newSessionButton = within(leftControls).getByRole('button', { name: 'agent.session.new' })

    fireEvent.click(newSessionButton)
    expect(onCreateEmptySession).toHaveBeenCalledTimes(1)

    const newSessionItem = mocks.surfaceProps?.rootPanelLeadingItems?.[0]

    render(<div data-testid="new-session-panel-icon">{newSessionItem?.icon}</div>)

    newSessionItem?.action?.({
      context: {} as any,
      action: 'enter',
      item: newSessionItem
    })

    expect(onCreateEmptySession).toHaveBeenCalledTimes(2)

    mocks.shortcutHandlers.get('topic.create')?.()
    expect(onCreateEmptySession).toHaveBeenCalledTimes(3)

    act(() => {
      mocks.registeredFooterActions.get('composer-toolbar-settings')?.[0]?.action?.({} as any)
    })
  })

  // #20766: first paint highlights MCP from the agent's current bindings, before the panel opens.
  it('highlights MCP from the agent bindings on first render before the panel opens', () => {
    mocks.pinnedToolIds = ['mcp-status']

    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
        resolvedAgent={{ ...createControlledAgent(), mcps: ['server-1'] }}
      />
    )

    expect(mocks.runtimeHostProps?.session).toMatchObject({ mcpServerIds: ['server-1'] })
    expect(within(screen.getByTestId('composer-left-controls')).getByRole('button', { name: 'MCP' })).toHaveAttribute(
      'data-active',
      'true'
    )
  })

  it.each(['keep open', 'close'] as const)(
    'restores the cancelled turn alongside new edits during workspace creation (%s)',
    async (action) => {
      const acceptance = createDeferred<boolean>()
      mocks.sendMessage.mockImplementationOnce(() => acceptance.promise)
      agentWorkspaceProvisioningService.setPendingProvision('session-1', 'workspace-1', {
        pluginId: 'example',
        provisionerId: 'example',
        labelKey: 'label',
        options: {}
      })
      try {
        const composer = (
          <AgentComposer
            agentId="agent-1"
            sessionId="session-1"
            sendMessage={mocks.sendMessage}
            stop={mocks.stop}
            isStreaming={false}
          />
        )
        const view = render(composer)
        act(() => mocks.surfaceProps?.onTextChange('first'))
        let submitted!: Promise<void>
        act(() => {
          submitted = mocks.surfaceProps!.onSendDraft({ text: 'first', tokens: [] }) as Promise<void>
        })
        await waitFor(() => expect(mocks.sendMessage).toHaveBeenCalledOnce())
        expect(mocks.surfaceProps?.editable).toBe(true)
        expect(mocks.surfaceProps?.text).toBe('')
        act(() => mocks.surfaceProps?.onTextChange('new edits'))
        if (action === 'close') view.unmount()
        await act(async () => {
          acceptance.resolve(false)
          await submitted
        })
        if (action === 'close') render(composer)
        expect(mocks.surfaceProps?.text).toBe('new edits\nfirst')
      } finally {
        agentWorkspaceProvisioningService.reset()
      }
    }
  )

  it('wires input history navigation into the composer surface', async () => {
    seedInputHistory(['previous agent prompt'])

    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    act(() => {
      expect(mocks.surfaceProps?.onInputHistoryNavigate?.('up')).toBe(true)
    })

    await waitFor(() => {
      expect(mocks.surfaceProps?.text).toBe('previous agent prompt')
    })
  })

  it('replaces the full composer draft when recalling history with the same text', () => {
    seedInputHistory(['hello'])
    mocks.getDraft.mockReturnValue({
      text: 'hello',
      tokens: [
        {
          id: 'skill:pdf',
          kind: 'skill',
          label: 'pdf',
          promptText: 'hello',
          index: 0,
          textOffset: 0
        }
      ]
    })

    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    act(() => {
      expect(mocks.surfaceProps?.onInputHistoryNavigate?.('up')).toBe(true)
    })

    expect(mocks.replaceDraft).toHaveBeenCalledWith({ text: 'hello', tokens: [] })
  })

  it.each(['agent says hi', '/tmp/example.txt'])(
    'saves ordinary input %s after a successful agent send',
    async (text) => {
      mocks.sendMessage.mockResolvedValue(undefined)
      mocks.ipcApiRequest.mockResolvedValue({ accepted: false, unrecognized: true })

      render(
        <AgentComposer
          agentId="agent-1"
          sessionId="session-1"
          sendMessage={mocks.sendMessage}
          stop={mocks.stop}
          isStreaming={false}
        />
      )

      await act(async () => {
        await mocks.surfaceProps?.onSendDraft({ text, tokens: [] })
      })

      await waitFor(() => {
        expect(mocks.sendMessage).toHaveBeenCalled()
        expect(MockUseCacheUtils.getPersistCacheValue('ui.composer.input_history')).toEqual([text])
      })
    }
  )

  it.each([
    { runtime: 'pi-durable', cataloged: false },
    { runtime: 'pi-durable', cataloged: true },
    { runtime: 'local', cataloged: true }
  ] as const)(
    'submits a $runtime Skill as a user message and recalls it (cataloged=$cataloged)',
    async ({ runtime, cataloged }) => {
      seedInputHistory(['previous message'])
      mocks.sendMessage.mockResolvedValue(undefined)
      if (cataloged) {
        MockUseCacheUtils.setSharedCacheValue(AGENT_SESSION_SLASH_COMMANDS_CACHE_KEY('session-1'), [
          { name: 'skill:review', description: 'Review changes', argumentHint: '' }
        ])
      }
      render(
        <AgentComposer
          agentId="agent-1"
          sessionId="session-1"
          resolvedAgent={{
            ...createControlledAgent(),
            type: runtime,
            ...(runtime === 'local' && {
              localRuntime: { presetId: 'cursor', enabled: true, args: [], env: {}, providerId: 'cursor' }
            })
          }}
          sendMessage={mocks.sendMessage}
          stop={mocks.stop}
          isStreaming={false}
        />
      )
      const text = '/skill:review changes'
      act(() => mocks.surfaceProps?.onTextChange(text))
      await act(async () => {
        await mocks.surfaceProps?.onSendDraft({ text, tokens: [] })
      })

      expect(mocks.ipcApiRequest.mock.calls.some(([action]) => action === 'ai.agent.session.run_slash_command')).toBe(
        false
      )
      expect(mocks.sendMessage).toHaveBeenCalledWith(
        { text },
        expect.objectContaining({
          body: expect.objectContaining({
            userMessageParts: expect.arrayContaining([expect.objectContaining({ type: 'text', text })])
          })
        })
      )
      expect(MockUseCacheUtils.getPersistCacheValue('ui.composer.input_history')).toEqual([text, 'previous message'])
      expect(mocks.surfaceProps?.text).toBe('')
    }
  )

  it('sends a completed Antigravity Skill as one user message and recalls the original input', async () => {
    seedInputHistory(['previous message'])
    MockUseCacheUtils.setSharedCacheValue(AGENT_SESSION_SLASH_COMMANDS_CACHE_KEY('session-1'), [
      {
        name: 'poteto-mode',
        description: 'Apply the workspace skill',
        argumentHint: '',
        skill: true
      }
    ])
    mocks.ipcApiRequest.mockResolvedValue({ accepted: false, submitAsMessage: true })
    mocks.sendMessage.mockResolvedValue(undefined)
    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        resolvedAgent={{
          ...createControlledAgent(),
          type: 'local',
          localRuntime: { presetId: 'antigravity-acp', enabled: true, args: [], env: {}, providerId: 'antigravity-acp' }
        }}
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    const text = '/poteto-mode  review changes'
    const token = {
      id: 'skill:/poteto-mode',
      kind: 'skill' as const,
      label: 'poteto-mode',
      promptText: '/poteto-mode',
      index: 0,
      textOffset: 0
    }
    act(() => {
      mocks.surfaceProps?.onTextChange(text)
      mocks.surfaceProps?.onTokensChange([token])
    })
    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text, tokens: [token] })
    })

    expect(mocks.sendMessage).toHaveBeenCalledExactlyOnceWith(
      { text },
      expect.objectContaining({
        body: expect.objectContaining({
          userMessageParts: [
            { type: 'text', text, providerMetadata: { cherry: { composer: { version: 1, tokens: [token] } } } }
          ]
        })
      })
    )
    expect(MockUseCacheUtils.getPersistCacheValue('ui.composer.input_history')).toEqual([text, 'previous message'])
    expect(mocks.surfaceProps?.text).toBe('')
  })

  it('configures command completion at composer mount before the first agent catalog resolves', () => {
    const props = {
      agentId: 'agent-1',
      sessionId: 'session-1',
      sendMessage: mocks.sendMessage,
      stop: mocks.stop,
      isStreaming: false
    }
    const view = render(<AgentComposer {...props} resolvedAgent={undefined} />)
    expect(mocks.surfaceProps?.agentSlashCommands).toEqual([])
    view.rerender(<AgentComposer {...props} resolvedAgent={{ ...createControlledAgent(), type: 'pi-durable' }} />)
    expect(mocks.surfaceProps?.agentSlashCommands?.find(({ command }) => command === '/goal')?.subcommands).toContain(
      'pause'
    )
  })

  describe('slash command descriptions', () => {
    const props = {
      agentId: 'agent-1',
      sessionId: 'session-1',
      sendMessage: mocks.sendMessage,
      stop: mocks.stop,
      isStreaming: false
    }
    const usage = { name: 'usage', description: 'Show session token usage', argumentHint: '', builtin: true }
    const securityReview = {
      name: 'security-review',
      description: 'Review pending changes',
      argumentHint: '',
      builtin: true
    }

    beforeEach(async () => {
      const chinese = createInstance()
      await chinese.init({ lng: 'zh-CN', keySeparator: false, resources: { 'zh-CN': { translation: zhCn } } })
      mocks.translate = (key, fallback) => chinese.t(key, { defaultValue: fallback ?? key })
    })

    it('localizes the Pi builtin fallback before the session catalog arrives', () => {
      render(<AgentComposer {...props} resolvedAgent={{ ...createControlledAgent(), type: 'pi-durable' }} />)

      expect(mocks.surfaceProps?.agentSlashCommands).toContainEqual(
        expect.objectContaining({
          command: '/compact',
          description: zhCn['chat.input.slash_commands.commands.compact']
        })
      )
    })

    it.each(['pi-durable', 'claude-code'] as const)(
      'localizes mapped %s builtins and keeps custom descriptions',
      (type) => {
        const customCommands = [
          { name: 'deploy', description: 'Deploy the app', argumentHint: '' },
          { name: 'clear', description: 'Clear project files', argumentHint: '' },
          { name: 'clear', description: 'Clear local build output', argumentHint: '', builtin: false }
        ]
        MockUseCacheUtils.setSharedCacheValue(AGENT_SESSION_SLASH_COMMANDS_CACHE_KEY('session-1'), [
          usage,
          securityReview,
          ...customCommands
        ])
        render(<AgentComposer {...props} resolvedAgent={{ ...createControlledAgent(), type }} />)

        expect(mocks.surfaceProps?.agentSlashCommands).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ command: '/usage', description: '显示会话成本、套餐用量上限与活动统计' }),
            expect.objectContaining({
              command: '/security-review',
              description: zhCn['chat.input.slash_commands.commands.security_review']
            }),
            ...customCommands.map(({ name, description }) =>
              expect.objectContaining({ command: `/${name}`, description })
            )
          ])
        )
      }
    )

    it.each(['local', undefined] as const)('keeps builtin catalog text when the runtime is %s', (type) => {
      MockUseCacheUtils.setSharedCacheValue(AGENT_SESSION_SLASH_COMMANDS_CACHE_KEY('session-1'), [usage])
      render(<AgentComposer {...props} resolvedAgent={type ? { ...createControlledAgent(), type } : undefined} />)

      expect(mocks.surfaceProps?.agentSlashCommands).toContainEqual(
        expect.objectContaining({ command: '/usage', description: usage.description })
      )
    })
  })

  it.each([
    { goalEntries: [] },
    { goalEntries: [{ name: 'goal', description: 'Goal mode', argumentHint: '', builtin: true }] }
  ])(
    'keeps native goal controls discoverable after an incomplete Pi Durable catalog replaces the fallback',
    ({ goalEntries }) => {
      MockUseCacheUtils.setSharedCacheValue(AGENT_SESSION_SLASH_COMMANDS_CACHE_KEY('session-1'), [
        ...goalEntries,
        { name: 'skill:review', description: 'Review changes', argumentHint: '' }
      ])
      render(
        <AgentComposer
          agentId="agent-1"
          sessionId="session-1"
          resolvedAgent={{ ...createControlledAgent(), type: 'pi-durable' }}
          sendMessage={mocks.sendMessage}
          stop={mocks.stop}
          isStreaming
        />
      )
      expect(mocks.surfaceProps?.agentSlashCommands).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ command: '/skill:review' }),
          expect.objectContaining({
            command: '/goal',
            subcommands: ['pause', 'resume', 'clear', 'edit', 'rounds', 'budget']
          })
        ])
      )
    }
  )

  it('routes a goal control outside the message queue and input history while streaming', async () => {
    seedInputHistory(['previous message'])
    mocks.ipcApiRequest.mockResolvedValue({ accepted: true })
    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        resolvedAgent={{ ...createControlledAgent(), type: 'pi-durable' }}
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming
      />
    )
    const text = '/goal pause'
    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text, tokens: [] })
    })
    expect(mocks.ipcApiRequest).toHaveBeenCalledWith('ai.agent.session.run_slash_command', {
      sessionId: 'session-1',
      text,
      commandName: 'goal'
    })
    expect(mocks.sendMessage).not.toHaveBeenCalled()
    expect(MockUseCacheUtils.getPersistCacheValue('ui.composer.input_history')).toEqual(['previous message'])
  })

  it('refreshes a cached /compact generation after the runtime reconnects', async () => {
    const controls: AgentSessionRuntimeControls = {
      generation: 'generation-1',
      compact: true,
      compactionSummary: 'available',
      promptSuggestion: { source: 'sdk' },
      durableFollowUp: true
    }
    MockUseCacheUtils.setSharedCacheValue(AGENT_SESSION_RUNTIME_CONTROLS_CACHE_KEY('session-1'), controls)
    mocks.ipcApiRequest.mockResolvedValue({
      accepted: false,
      notice: { severity: 'warning', title: 'Try again.' }
    })
    const props = {
      agentId: 'agent-1',
      sessionId: 'session-1',
      sendMessage: mocks.sendMessage,
      stop: mocks.stop,
      isStreaming: false
    }
    render(<AgentComposer {...props} resolvedAgent={{ ...createControlledAgent(), type: 'pi-durable' }} />)

    act(() => mocks.surfaceProps?.onTextChange('/compact'))
    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text: '/compact', tokens: [] })
    })
    expect(mocks.ipcApiRequest).toHaveBeenLastCalledWith('ai.agent.session.run_slash_command', {
      sessionId: 'session-1',
      text: '/compact',
      commandName: 'compact',
      generation: 'generation-1'
    })

    await act(async () => {
      MockUseCacheUtils.setSharedCacheValue(AGENT_SESSION_RUNTIME_CONTROLS_CACHE_KEY('session-1'), {
        ...controls,
        generation: 'generation-2'
      })
    })
    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text: '/compact', tokens: [] })
    })
    expect(mocks.ipcApiRequest).toHaveBeenLastCalledWith('ai.agent.session.run_slash_command', {
      sessionId: 'session-1',
      text: '/compact',
      commandName: 'compact',
      generation: 'generation-2'
    })
  })

  it('strips the knowledge sentence from input history but keeps a skill sentence', async () => {
    // Input history is the one composer path backed by localStorage, so it is the only place a
    // knowledge token's prompt text could outlive its `data-knowledge-scope` part across a restart —
    // replayed as prose it would claim a base the kb_* tools were never authorized for. A skill's
    // sentence needs no accompanying part, so it must survive verbatim.
    const knowledgePrompt = `The user attached knowledge base "${knowledgeBaseOne.name}" (id: ${knowledgeBaseOne.id}).`
    mocks.sendMessage.mockResolvedValue(undefined)

    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({
        text: `summarize ${knowledgePrompt} ${pdfSkillToken.promptText} now`,
        tokens: [
          { ...knowledgeBaseToken(knowledgeBaseOne), promptText: knowledgePrompt, textOffset: 'summarize '.length },
          {
            ...pdfSkillToken,
            index: 1,
            textOffset: `summarize ${knowledgePrompt} `.length
          }
        ]
      })
    })

    await waitFor(() => expect(mocks.sendMessage).toHaveBeenCalled())
    const [saved = ''] = MockUseCacheUtils.getPersistCacheValue('ui.composer.input_history') ?? []
    expect(saved).not.toContain(knowledgeBaseOne.id)
    expect(saved).not.toContain(knowledgePrompt)
    expect(saved).toContain(pdfSkillToken.promptText)
    expect(saved).toContain('summarize')
  })

  it('resets input history navigation after a successful agent send, so a subsequent ArrowDown does not restore the recalled draft', async () => {
    // Regression: clearCurrentDraft must also drop useInputHistory's nav state.
    // Without that, recalling a history item, sending it, then pressing ArrowDown
    // would restore the already-sent draft instead of staying on the fresh empty
    // composer; ArrowUp would also resume from the stale index.
    seedInputHistory(['sent history entry'])
    mocks.getDraft.mockImplementation(() => ({
      text: mocks.surfaceProps?.text ?? '',
      tokens: []
    }))
    mocks.sendMessage.mockResolvedValue(undefined)

    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    // Recall the history entry.
    act(() => {
      expect(mocks.surfaceProps?.onInputHistoryNavigate?.('up')).toBe(true)
    })
    await waitFor(() => expect(mocks.surfaceProps?.text).toBe('sent history entry'))

    // Send the recalled draft without any further edits.
    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text: 'sent history entry', tokens: [] })
    })
    await waitFor(() => expect(mocks.surfaceProps?.text).toBe(''))

    // ArrowDown after a successful send must NOT restore the recalled draft.
    act(() => {
      mocks.surfaceProps?.onInputHistoryNavigate?.('down')
    })
    expect(mocks.surfaceProps?.text).toBe('')

    // ArrowUp from the fresh composer should re-enter history at the latest entry.
    act(() => {
      expect(mocks.surfaceProps?.onInputHistoryNavigate?.('up')).toBe(true)
    })
    await waitFor(() => expect(mocks.surfaceProps?.text).toBe('sent history entry'))
  })

  it('does NOT save input history when an agent send rejects', async () => {
    mocks.sendMessage.mockRejectedValue(new Error('agent send failed'))

    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text: 'doomed agent send', tokens: [] })
    })

    expect(mocks.sendMessage).toHaveBeenCalled()
    expect(MockUseCacheUtils.getPersistCacheValue('ui.composer.input_history')).toEqual([])
  })

  it('does NOT save input history when the follow-up is enqueued during streaming (only on real drain)', async () => {
    mocks.sendMessage.mockResolvedValue(undefined)

    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming
      />
    )

    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text: 'queued agent follow-up', tokens: [] })
    })

    // Enqueue path: sendMessage is NOT called directly — it goes through the dock.
    expect(mocks.sendMessage).not.toHaveBeenCalled()
    expect(MockUseCacheUtils.getPersistCacheValue('ui.composer.input_history')).toEqual([])
    expect(getQueueDock()).toBeTruthy()

    // Manual steering crosses the main-owned queue IPC boundary rather than invoking
    // the renderer's direct-send callback, so renderer input history remains unchanged.
    const dock = getQueueDock()
    const itemId = dock.props.items[0].id
    await act(async () => {
      await dock.props.onSteer(itemId)
    })

    expect(mocks.ipcApiRequest).toHaveBeenCalledWith('ai.followups.send', {
      topicId: 'agent-session:session-1',
      id: itemId
    })
    expect(mocks.sendMessage).not.toHaveBeenCalled()
    expect(MockUseCacheUtils.getPersistCacheValue('ui.composer.input_history')).toEqual([])
  })

  it('round-trips in-progress skill tokens through agent input history navigation', async () => {
    seedInputHistory(['history entry'])

    const inProgressSkillToken = {
      id: 'skill:pdf',
      kind: 'skill' as const,
      label: 'pdf',
      index: 0,
      textOffset: 0
    }
    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    act(() => mocks.surfaceProps?.onDraftChange?.({ text: '', tokens: [inProgressSkillToken] }))

    // Enter history.
    act(() => {
      expect(mocks.surfaceProps?.onInputHistoryNavigate?.('up')).toBe(true)
    })
    await waitFor(() => expect(mocks.surfaceProps?.text).toBe('history entry'))

    // Exit history — entry draft's skill token must come back as a live selectedSkill.
    act(() => {
      expect(mocks.surfaceProps?.onInputHistoryNavigate?.('down')).toBe(true)
    })
    await waitFor(() => {
      const tokens = mocks.surfaceProps?.tokens ?? []
      expect(tokens).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'skill:pdf' })]))
    })
  })

  it('does not overwrite the persisted agent draft when dependencies change during input history preview', async () => {
    seedInputHistory(['history entry'])
    const draftCacheKey = 'agent.composer_draft.session_session-1'
    const drafts = new Map<string, unknown>([
      [
        draftCacheKey,
        {
          text: 'long in-progress agent draft',
          tokens: [],
          files: [],
          knowledgeBaseIds: [],
          workspaceKey: 'workspace-1\0/workspace',
          agentId: 'agent-1'
        }
      ]
    ])
    vi.mocked(cacheService.get).mockImplementation((key: string) => drafts.get(key))
    vi.mocked(cacheService.set).mockImplementation((key: string, value: unknown) => {
      drafts.set(key, value)
    })
    mocks.getDraft.mockImplementation(() => ({
      text: mocks.surfaceProps?.text ?? '',
      tokens: []
    }))

    const view = render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )
    vi.mocked(cacheService.set).mockClear()

    act(() => {
      expect(mocks.surfaceProps?.onInputHistoryNavigate?.('up')).toBe(true)
    })
    await waitFor(() => expect(mocks.surfaceProps?.text).toBe('history entry'))

    mocks.files = [file]
    view.rerender(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    expect(cacheService.set).not.toHaveBeenCalledWith(
      draftCacheKey,
      expect.objectContaining({ text: 'history entry' }),
      undefined
    )

    act(() => {
      expect(mocks.surfaceProps?.onInputHistoryNavigate?.('down')).toBe(true)
    })
    await waitFor(() => expect(mocks.surfaceProps?.text).toBe('long in-progress agent draft'))
    expect(drafts.get(draftCacheKey)).toMatchObject({ text: 'long in-progress agent draft' })
  })

  describe('draft handed over from another window', () => {
    const draftCacheKey = 'agent.composer_draft.session_session-1'
    const quote = {
      id: 'quote:1',
      kind: 'quote' as const,
      label: 'Quote',
      promptText: '<blockquote>x</blockquote>',
      index: 0,
      textOffset: 0
    }
    const handedOver = {
      text: '<blockquote>x</blockquote>\nAnd the tests?',
      tokens: [quote],
      files: [
        {
          fileTokenSourceId: 'pasted-1',
          bytes: new Uint8Array([1, 2, 3]),
          mimeType: 'image/png',
          name: 'shot.png',
          origin_name: 'shot.png',
          ext: '.png',
          size: 3,
          type: 'image' as const
        }
      ],
      knowledgeBaseIds: []
    }
    beforeEach(() => {
      MockCacheUtils.setInitialState({
        memory: [
          [
            draftCacheKey,
            {
              text: 'Already here',
              tokens: [],
              files: [],
              knowledgeBaseIds: [],
              workspaceKey: 'workspace-1\0/workspace',
              agentId: 'agent-1'
            }
          ]
        ]
      })
      mocks.getDraft.mockImplementation(() => ({ text: mocks.surfaceProps?.text ?? '', tokens: [] }))
    })

    const renderComposer = () =>
      render(
        <AgentComposer
          agentId="agent-1"
          sessionId="session-1"
          sendMessage={mocks.sendMessage}
          stop={mocks.stop}
          isStreaming={false}
        />
      )

    it('appends it after the draft already in an open composer', async () => {
      const view = renderComposer()

      act(() => handOffAgentDraft('session-1', handedOver))

      await waitFor(() => expect(mocks.surfaceProps?.text).toBe(`Already here\n${handedOver.text}`))
      expect(mocks.surfaceProps?.draftTokens).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: 'quote:1', textOffset: 'Already here\n'.length })])
      )
      expect(mocks.surfaceProps?.tokens).toEqual([expect.objectContaining({ id: 'file:pasted-1' })])
      const saved = cacheService.get(draftCacheKey)!
      expect(saved.text).toBe(`Already here\n${handedOver.text}`)
      expect(saved.files[0].blob).toMatchObject({ size: 3, type: 'image/png' })

      act(() => mocks.surfaceProps?.onTextChange('final draft after handoff'))
      view.unmount()
      expect(cacheService.get(draftCacheKey)).toMatchObject({ text: 'final draft after handoff' })
    })

    it('sends the knowledge scope from a handoff that arrives before the catalog loads', async () => {
      mocks.useRealToolState = true
      mocks.knowledgeBasesLoading = true
      const view = renderComposer()
      const token = knowledgeBaseToken(knowledgeBaseOne)
      act(() =>
        handOffAgentDraft('session-1', {
          text: 'Look this up',
          tokens: [token],
          files: [],
          knowledgeBaseIds: [knowledgeBaseOne.id]
        })
      )

      expect(mocks.surfaceProps?.draftTokens).toMatchObject([{ id: token.id }])
      expect(mocks.surfaceProps?.managedTokenKinds).not.toContain('knowledge')
      mocks.knowledgeBases = [knowledgeBaseOne]
      mocks.knowledgeBasesLoading = false
      view.rerender(
        <AgentComposer
          agentId="agent-1"
          sessionId="session-1"
          sendMessage={mocks.sendMessage}
          stop={mocks.stop}
          isStreaming={false}
        />
      )
      expect(mocks.surfaceProps?.tokens).toMatchObject([{ id: token.id }])
      const { text, draftTokens, onSendDraft } = mocks.surfaceProps!
      await act(async () => {
        await onSendDraft({ text, tokens: [...draftTokens!] })
      })
      expect(mocks.sendMessage.mock.calls[0][1].body.userMessageParts).toContainEqual({
        type: 'data-knowledge-scope',
        data: { baseIds: [knowledgeBaseOne.id] }
      })
    })

    it('waits for committed IME text before appending a handoff', () => {
      renderComposer()
      act(() => mocks.surfaceProps?.onCompositionChange?.(true))
      act(() => handOffAgentDraft('session-1', handedOver))
      expect(mocks.surfaceProps?.text).toBe('Already here')
      act(() => {
        mocks.surfaceProps?.onTextChange('Already here 输入')
        mocks.surfaceProps?.onCompositionChange?.(false)
      })
      expect(mocks.surfaceProps?.text).toBe(`Already here 输入\n${handedOver.text}`)
      expect(mocks.surfaceProps?.draftTokens?.[0].textOffset).toBe('Already here 输入\n'.length)
    })

    it('takes one that arrived before the composer mounted', async () => {
      handOffAgentDraft('session-1', handedOver)

      renderComposer()

      await waitFor(() => expect(mocks.surfaceProps?.text).toBe(`Already here\n${handedOver.text}`))
    })
  })

  it('clears agent files while previewing plain-text history and restores the entry draft files', async () => {
    seedInputHistory(['history entry'])
    mocks.files = [file]
    mocks.getDraft.mockImplementation(() => ({
      text: mocks.surfaceProps?.text ?? '',
      tokens: mocks.surfaceProps?.tokens.map((token, index) => ({ ...token, index, textOffset: 0 })) ?? []
    }))

    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    expect(mocks.surfaceProps?.tokens).toEqual([expect.objectContaining({ id: 'file:source-file-1' })])

    act(() => {
      mocks.surfaceProps?.onDraftChange?.({ ...mocks.getDraft(), text: 'agent draft' })
    })
    await waitFor(() => expect(mocks.surfaceProps?.text).toBe('agent draft'))

    act(() => {
      expect(mocks.surfaceProps?.onInputHistoryNavigate?.('up')).toBe(true)
    })
    await waitFor(() => expect(mocks.surfaceProps?.text).toBe('history entry'))
    expect(mocks.files).toEqual([])
    expect(mocks.surfaceProps?.tokens).toEqual([])

    act(() => {
      expect(mocks.surfaceProps?.onInputHistoryNavigate?.('down')).toBe(true)
    })
    await waitFor(() => expect(mocks.surfaceProps?.text).toBe('agent draft'))
    expect(mocks.files).toEqual([file])
    expect(mocks.surfaceProps?.tokens).toEqual([expect.objectContaining({ id: 'file:source-file-1' })])
  })
  it('parks the knowledge selection while previewing plain-text history and restores it on exit', async () => {
    // A history entry is stored as plain text with the knowledge sentence already folded in. Leaving
    // the pick selected would re-insert its chip on top of that sentence and send the claim twice —
    // skills and files already step aside for exactly this reason.
    seedInputHistory(['history entry'])
    mocks.knowledgeBases = [knowledgeBaseOne]
    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    void act(() => mocks.setSelectedKnowledgeBases([knowledgeBaseOne]))
    act(() => {
      mocks.surfaceProps?.onDraftChange?.({ text: 'agent draft', tokens: [knowledgeBaseToken(knowledgeBaseOne)] })
    })
    await waitFor(() => expect(mocks.surfaceProps?.text).toBe('agent draft'))
    expect(mocks.surfaceProps?.tokens).toEqual([
      expect.objectContaining({ id: `knowledge:${knowledgeBaseOne.id}`, kind: 'knowledge' })
    ])

    act(() => {
      expect(mocks.surfaceProps?.onInputHistoryNavigate?.('up')).toBe(true)
    })
    await waitFor(() => expect(mocks.surfaceProps?.text).toBe('history entry'))
    expect(mocks.selectedKnowledgeBases).toEqual([])
    expect(mocks.surfaceProps?.tokens).toEqual([])

    act(() => {
      expect(mocks.surfaceProps?.onInputHistoryNavigate?.('down')).toBe(true)
    })
    await waitFor(() => expect(mocks.surfaceProps?.text).toBe('agent draft'))
    expect(mocks.selectedKnowledgeBases).toEqual([knowledgeBaseOne])
  })

  it('renders context usage for the selected Gateway model but hides a different model cache', async () => {
    mocks.modelResult = {
      ...model,
      id: 'minimax::MiniMax-M3',
      providerId: 'minimax',
      apiModelId: 'MiniMax-M3',
      name: 'MiniMax M3'
    }
    MockUseCacheUtils.setSharedCacheValue('agent.session.context_usage.session-1', {
      modelId: 'minimax::MiniMax-M3',
      sessionId: 'session-1',
      result: {
        status: 'confirmed',
        value: {
          model: 'minimax:MiniMax-M3',
          revision: 'r1',
          contextWindow: 1_048_576,
          used: { tokens: 55_198, precision: 'reported' },
          basis: 'current-context'
        }
      }
    })
    mocks.sessionLayout = 'time'

    const props = {
      agentId: 'agent-1',
      sessionId: 'session-1',
      sendMessage: mocks.sendMessage,
      stop: mocks.stop,
      isStreaming: false
    }
    const view = render(<AgentComposer {...props} />)

    const sendAccessory = screen.getByTestId('composer-send-accessory')
    const indicator = within(sendAccessory).getByLabelText('agent.right_pane.info.context_usage 5%')

    expect(indicator).toBeInTheDocument()

    await waitFor(() => expect(screen.getByText('55K / 1M (5%)')).toBeInTheDocument())
    expect(within(sendAccessory).getByTitle(/^MiniMax M3 \|/)).toBeInTheDocument()
    expect(within(sendAccessory).getAllByText('MiniMax M3').length).toBeGreaterThanOrEqual(2)
    expect(within(sendAccessory).queryByText('minimax:MiniMax-M3')).not.toBeInTheDocument()

    mocks.contextUsageFormat = 'exact'
    view.rerender(<AgentComposer {...props} />)
    expect(screen.getByText('55,198 / 1,048,576 (5%)')).toBeInTheDocument()

    MockUseCacheUtils.setSharedCacheValue('agent.session.context_usage.session-1', {
      modelId: 'openai::gpt-4o',
      sessionId: 'session-1',
      result: {
        status: 'confirmed',
        value: {
          model: 'openai:gpt-4o',
          revision: 'r1',
          contextWindow: 100,
          used: { tokens: 24, precision: 'reported' },
          basis: 'current-context'
        }
      }
    })
    view.rerender(<AgentComposer {...props} />)

    expect(
      within(screen.getByTestId('composer-send-accessory')).queryByLabelText(/context_usage/)
    ).not.toBeInTheDocument()
  })

  it('shows and clears compaction status even without context usage metrics', () => {
    MockUseCacheUtils.setSharedCacheValue('agent.session.compaction.session-1', {
      status: 'compacting',
      startedAt: '2026-09-30T00:00:00Z'
    })
    const composer = (
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )
    const view = render(composer)
    const accessory = screen.getByTestId('composer-send-accessory')
    expect(within(accessory).getByRole('status')).toHaveTextContent('chat.compaction.compacting')
    expect(within(accessory).queryByRole('meter')).not.toBeInTheDocument()
    MockUseCacheUtils.setSharedCacheValue('agent.session.compaction.session-1', { status: 'idle' })
    view.rerender(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )
    expect(within(accessory).queryByRole('status')).not.toBeInTheDocument()
  })

  it('ignores a workspace path that is not an absolute filesystem path', async () => {
    mocks.sessionWorkspacePath = 'relative/workspace'

    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    const source = mocks.surfaceProps?.suggestionSources?.[0]
    const items = await source?.items({ query: 'notes', editor: {} as any })

    expect(mocks.listDirectoryEntries).not.toHaveBeenCalled()
    expect(items).toEqual([expect.objectContaining({ id: 'agent-resource:no-paths' })])
  })

  it('provides workspace file resources through the @ mention suggestion source', async () => {
    vi.useFakeTimers()
    try {
      mocks.listDirectoryEntries.mockResolvedValue([
        { path: '/workspace/docs', isDirectory: true },
        { path: '/workspace/docs/notes.md', isDirectory: false },
        { path: '/workspace/docs/notes.md', isDirectory: false }
      ])

      render(
        <AgentComposer
          agentId="agent-1"
          sessionId="session-1"
          sendMessage={mocks.sendMessage}
          stop={mocks.stop}
          isStreaming={false}
        />
      )

      const source = mocks.surfaceProps?.suggestionSources?.[0]

      const emptyItems = await source?.items({ query: '', editor: buildComposerEditorMock().editor })

      expect(emptyItems).toHaveLength(2)

      const itemsPromise = source?.items({ query: ' notes ', editor: buildComposerEditorMock().editor })
      await vi.advanceTimersByTimeAsync(200)
      const items = await itemsPromise

      expect(items).toHaveLength(2)

      const item = items?.find((candidate) => candidate.label === 'notes.md')
      if (!item?.id) throw new Error('Expected a file suggestion item')

      const { editor, chain } = buildComposerEditorMock()
      item.command?.({ editor, range: { from: 0, to: 0 }, item, query: 'notes' })

      expect(chain.insertComposerToken).toHaveBeenCalledWith(
        expect.objectContaining({
          id: expect.stringMatching(/^file:.+/),
          kind: 'file',
          label: 'notes.md',
          payload: expect.objectContaining({
            fileTokenSourceId: expect.any(String),
            path: '/workspace/docs/notes.md'
          })
        })
      )

      const setFilesUpdater = mocks.setFiles.mock.calls.at(-1)?.[0]

      const selectedFile = { id: '/workspace/docs/notes.md', path: '/workspace/docs/notes.md' } as FileMetadata
      expect(setFilesUpdater([])).toEqual([
        expect.objectContaining({
          fileTokenSourceId: expect.any(String),
          path: '/workspace/docs/notes.md'
        })
      ])
      expect(setFilesUpdater([selectedFile])).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  // Regression: #17979. Keep this behavior assertion separate from the search-options assertions so
  // lowering maxDepth cannot make the implementation and its tests agree while hiding deep files again.
  it('finds a workspace file beneath three nested directories through @ search', async () => {
    vi.useFakeTimers()
    try {
      const targetPath =
        '/workspace/考研/27 考研数学基础通关 600 题（高等数学）/第六章 微分方程/6.1 微分方程基本概念.md'
      mocks.listDirectoryEntries.mockImplementation(async (_dirPath: string, options?: { maxDepth?: number }) =>
        (options?.maxDepth ?? 0) >= 4 ? [{ path: targetPath, isDirectory: false }] : []
      )
      const { result } = renderAgentResourceMentionSource()
      const source = requireFirstResourceMentionSource(result.current)

      const itemsPromise = source.items({ query: '微分方程', editor: buildComposerEditorMock().editor })
      await vi.advanceTimersByTimeAsync(200)

      const items = await itemsPromise
      expect(items).toHaveLength(1)
      const item = items[0]
      const { editor, chain } = buildComposerEditorMock()
      item.command?.({ editor, range: { from: 0, to: 0 }, item, query: '微分方程' })
      expect(chain.insertComposerToken).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'file', payload: expect.objectContaining({ path: targetPath }) })
      )
    } finally {
      vi.useRealTimers()
    }
  })

  it('lists an empty folder through one bounded combined root query and inserts a folder token', async () => {
    mocks.listDirectoryEntries.mockResolvedValue([{ path: '/workspace/empty', isDirectory: true }])
    const { result } = renderAgentResourceMentionSource()
    const source = requireFirstResourceMentionSource(result.current)

    const items = await source.items({ query: '', editor: buildComposerEditorMock().editor })

    const folderItem = items.find((item) => item.label === 'empty')
    if (!folderItem) throw new Error('Expected an empty-folder suggestion item')
    mocks.setFiles.mockClear()
    const { editor, chain } = buildComposerEditorMock()
    folderItem.command?.({ editor, range: { from: 0, to: 0 }, item: folderItem, query: '' })

    expect(chain.insertComposerToken).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'folder',
        label: 'empty',
        description: '/workspace/empty',
        promptText: '/workspace/empty'
      })
    )
    expect(mocks.setFiles).not.toHaveBeenCalled()
  })

  it('drops stale in-flight combined resource results when a newer query finishes first', async () => {
    vi.useFakeTimers()
    try {
      const noteResult = createDeferred<Array<{ path: string; isDirectory: boolean }>>()
      const notesResult = createDeferred<Array<{ path: string; isDirectory: boolean }>>()
      mocks.listDirectoryEntries.mockImplementation((_dirPath: string, options: { searchPattern?: string }) =>
        options.searchPattern === 'note' ? noteResult.promise : notesResult.promise
      )
      const { result } = renderAgentResourceMentionSource()
      const source = requireFirstResourceMentionSource(result.current)

      const staleItemsPromise = source.items({ query: 'note', editor: buildComposerEditorMock().editor })
      await vi.advanceTimersByTimeAsync(200)
      const latestItemsPromise = source.items({ query: 'notes', editor: buildComposerEditorMock().editor })
      await vi.advanceTimersByTimeAsync(200)

      notesResult.resolve([{ path: '/workspace/latest.md', isDirectory: false }])
      await expect(latestItemsPromise).resolves.toEqual([expect.objectContaining({ label: 'latest.md' })])

      noteResult.resolve([{ path: '/workspace/stale.md', isDirectory: false }])
      await expect(staleItemsPromise).resolves.toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })

  it('invalidates an in-flight resource query when the accessible path scope changes', async () => {
    const staleResult = createDeferred<Array<{ path: string; isDirectory: boolean }>>()
    mocks.listDirectoryEntries.mockImplementation((dirPath: string) => {
      if (dirPath === '/workspace') return staleResult.promise
      return Promise.resolve([{ path: '/workspace-2/current', isDirectory: true }])
    })
    const hook = renderAgentResourceMentionSource(['/workspace'])
    const staleSource = requireFirstResourceMentionSource(hook.result.current)
    const staleItemsPromise = staleSource.items({ query: '', editor: buildComposerEditorMock().editor })

    hook.rerender({ paths: ps('/workspace-2') })
    const currentSource = requireFirstResourceMentionSource(hook.result.current)
    await expect(currentSource.items({ query: '', editor: buildComposerEditorMock().editor })).resolves.toEqual([
      expect.objectContaining({ label: 'current' })
    ])

    staleResult.resolve([{ path: '/workspace/stale', isDirectory: true }])
    await expect(staleItemsPromise).resolves.toEqual([])
  })

  it('cancels a pending debounced resource query when the mention panel exits', async () => {
    vi.useFakeTimers()
    try {
      const { result } = renderAgentResourceMentionSource()
      const source = requireFirstResourceMentionSource(result.current)
      const itemsPromise = source.items({ query: 'notes', editor: buildComposerEditorMock().editor })

      source.onExit?.({} as any)
      await vi.advanceTimersByTimeAsync(200)

      expect(mocks.listDirectoryEntries).not.toHaveBeenCalled()
      await expect(itemsPromise).resolves.toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps successful resource rows when another accessible root fails', async () => {
    mocks.listDirectoryEntries
      .mockResolvedValueOnce([{ path: '/workspace/docs', isDirectory: true }])
      .mockRejectedValueOnce(new Error('offline'))
    const { result } = renderAgentResourceMentionSource(['/workspace', '/offline'])
    const source = requireFirstResourceMentionSource(result.current)

    const items = await source.items({ query: '', editor: buildComposerEditorMock().editor })

    expect(items).toEqual([expect.objectContaining({ label: 'docs', disabled: false })])
    expect(items.some((item) => item.id === 'agent-resource:error')).toBe(false)
  })

  it('describes an all-roots rejection as a workspace resource load failure', async () => {
    mocks.listDirectoryEntries.mockRejectedValue(new Error('offline'))
    const { result } = renderAgentResourceMentionSource(['/workspace', '/offline'])
    const source = requireFirstResourceMentionSource(result.current)

    await expect(source.items({ query: '', editor: buildComposerEditorMock().editor })).resolves.toEqual([
      expect.objectContaining({
        id: 'agent-resource:error',
        label: 'common.error',
        description: 'chat.input.resource_panel.load_failed',
        disabled: true
      })
    ])
  })

  it('marks a lexically equivalent Windows folder disabled after serializing the editor once', async () => {
    const folderPath = 'C:/workspace/docs'
    mocks.listDirectoryEntries.mockResolvedValue([{ path: folderPath, isDirectory: true }])
    vi.mocked(ComposerDraftModule.serializeComposerDocument).mockReturnValue({
      text: '',
      tokens: [createSerializedFolderToken('C:\\workspace\\docs\\.\\')]
    })
    const { result } = renderAgentResourceMentionSource(['C:/workspace'])
    const source = requireFirstResourceMentionSource(result.current)
    const { editor } = buildComposerEditorMock()

    const items = await source.items({ query: '', editor })

    expect(items).toEqual([expect.objectContaining({ label: 'docs', disabled: true })])
  })

  it('rechecks a lexically equivalent Windows folder before inserting from a stale enabled item', async () => {
    const folderPath = 'C:/workspace/docs'
    mocks.listDirectoryEntries.mockResolvedValue([{ path: folderPath, isDirectory: true }])
    const { result } = renderAgentResourceMentionSource(['C:/workspace'])
    const source = requireFirstResourceMentionSource(result.current)
    const { editor, chain } = buildComposerEditorMock()
    const items = await source.items({ query: '', editor })
    const folderItem = items[0]
    expect(folderItem).toEqual(expect.objectContaining({ label: 'docs', disabled: false }))

    vi.mocked(ComposerDraftModule.serializeComposerDocument).mockReturnValue({
      text: '',
      tokens: [createSerializedFolderToken('C:\\workspace\\docs\\.\\')]
    })
    folderItem?.command?.({ editor, range: { from: 0, to: 0 }, item: folderItem, query: '' })

    expect(chain.insertComposerToken).not.toHaveBeenCalled()
    expect(chain.insertContent).not.toHaveBeenCalled()
  })

  it('disables excluded extensions in @ resource mentions while keeping arbitrary wildcard files selectable', async () => {
    mocks.listDirectoryEntries.mockResolvedValue([
      { path: '/workspace/photo.png', isDirectory: false },
      { path: '/workspace/data.sqlite', isDirectory: false }
    ])
    const { result } = renderAgentResourceMentionSource(['/workspace'], [anyFileExt, excludeFileExt('.png')])
    const source = requireFirstResourceMentionSource(result.current)
    const { editor, chain } = buildComposerEditorMock()

    const items = await source.items({ query: '', editor })
    const pngItem = items.find((item) => item.label === 'photo.png')
    const sqliteItem = items.find((item) => item.label === 'data.sqlite')
    expect(pngItem?.disabled).toBe(true)
    expect(sqliteItem?.disabled).toBe(false)

    pngItem?.command?.({ editor, range: { from: 0, to: 0 }, item: pngItem, query: '' })
    expect(chain.insertComposerToken).not.toHaveBeenCalled()

    sqliteItem?.command?.({ editor, range: { from: 0, to: 0 }, item: sqliteItem, query: '' })
    expect(chain.insertComposerToken).toHaveBeenCalledTimes(1)
  })

  it('inserts the reference chip at once, blocks sending, then fills it when the transcript lands', async () => {
    mocks.listDirectoryEntries.mockResolvedValue([])
    let resolveMessages: ((value: unknown) => void) | undefined
    vi.mocked(dataApiService.get).mockImplementation((async (path: string) => {
      if (path === '/agent-sessions') {
        return {
          items: [{ id: 's1', agentId: 'agent-1', name: 'Session One', updatedAt: '2026-01-01T00:00:00.000Z' }]
        }
      }
      if (path === '/agent-sessions/s1/messages') {
        return new Promise((resolve) => {
          resolveMessages = resolve
        })
      }
      if (path === '/search/entities') return { query: '', groups: [] }
      return undefined
    }) as never)

    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    const source = mocks.surfaceProps?.suggestionSources?.[0]
    const items = await source?.items({ query: '', editor: {} as any })
    const item = items?.find((entry) => entry.id === 'reference:session:s1')
    if (!item) throw new Error('Expected a session reference item')
    const { editor, chain, transaction } = buildComposerEditorMock()

    await act(async () => {
      item.command?.({ editor, range: { from: 0, to: 0 }, item, query: '' })
    })

    // The chip is bound to this draft synchronously, still empty of context...
    expect(chain.insertComposerToken).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'reference:session:s1', kind: 'reference', promptText: '' })
    )
    // ...so sending stays blocked until the transcript arrives.
    expect(mocks.surfaceProps?.sendBlockedReason).toBe('common.loading')

    await act(async () => {
      resolveMessages?.({
        items: [
          {
            id: 'm1',
            sessionId: 's1',
            role: 'user',
            status: 'success',
            data: { parts: [{ type: 'text', text: 'session context' }] }
          }
        ],
        nextCursor: undefined
      })
    })

    expect(transaction.setNodeMarkup).toHaveBeenCalledWith(
      0,
      undefined,
      expect.objectContaining({ promptText: expect.stringContaining('session context') })
    )
    expect(mocks.surfaceProps?.sendBlockedReason).toBeUndefined()
  })

  it('drops the reference chip when its transcript fails to load', async () => {
    mocks.listDirectoryEntries.mockResolvedValue([])
    vi.mocked(dataApiService.get).mockImplementation((async (path: string) => {
      if (path === '/agent-sessions') {
        return {
          items: [{ id: 's1', agentId: 'agent-1', name: 'Session One', updatedAt: '2026-01-01T00:00:00.000Z' }]
        }
      }
      if (path === '/agent-sessions/s1/messages') throw new Error('offline')
      if (path === '/search/entities') return { query: '', groups: [] }
      return undefined
    }) as never)

    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    const source = mocks.surfaceProps?.suggestionSources?.[0]
    const items = await source?.items({ query: '', editor: {} as any })
    const item = items?.find((entry) => entry.id === 'reference:session:s1')
    if (!item) throw new Error('Expected a session reference item')
    const { editor, transaction } = buildComposerEditorMock()

    await act(async () => {
      item.command?.({ editor, range: { from: 0, to: 0 }, item, query: '' })
    })

    expect(transaction.delete).toHaveBeenCalledWith(0, 1)
    expect(toast.error).toHaveBeenCalledWith('chat.input.reference_panel.load_failed')
    expect(mocks.surfaceProps?.sendBlockedReason).toBeUndefined()
  })

  it('keeps workspace files in the @ panel when the session query fails', async () => {
    mocks.listDirectoryEntries.mockResolvedValue([{ path: '/workspace/docs/notes.md', isDirectory: false }])
    vi.mocked(dataApiService.get).mockImplementation((async (path: string) => {
      if (path === '/agent-sessions') throw new Error('offline')
      if (path === '/search/entities') throw new Error('offline')
      return undefined
    }) as never)

    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    const source = mocks.surfaceProps?.suggestionSources?.[0]
    const items = await source?.items({ query: 'notes', editor: {} as any })
    const ids = items?.map((entry) => entry.id)

    expect(ids).toContain('agent-resource:sessions-error')
    const item = items?.find((entry) => entry.label === 'notes.md')
    if (!item) throw new Error('Expected a usable file suggestion despite the session query failure')
    const { editor, chain } = buildComposerEditorMock()
    item.command?.({ editor, range: { from: 0, to: 0 }, item, query: 'notes' })
    expect(chain.insertComposerToken).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'file',
        payload: expect.objectContaining({ path: '/workspace/docs/notes.md' })
      })
    )
  })

  it('queries the updated workspace scope through the @ mention suggestion source', async () => {
    mocks.listDirectoryEntries.mockResolvedValue([])
    const { rerender } = render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    const firstSource = mocks.surfaceProps?.suggestionSources?.[0]

    await firstSource?.items({ query: 'notes', editor: {} as any })
    expect(mocks.listDirectoryEntries).toHaveBeenLastCalledWith(
      '/workspace',
      expect.objectContaining({ searchPattern: 'notes' })
    )

    mocks.sessionWorkspaceId = 'workspace-2'
    mocks.sessionWorkspaceName = 'Workspace 2'
    mocks.sessionWorkspacePath = '/workspace-2'

    rerender(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    const nextSource = mocks.surfaceProps?.suggestionSources?.[0]
    await nextSource?.items({ query: 'notes', editor: {} as any })
    expect(mocks.listDirectoryEntries).toHaveBeenLastCalledWith(
      '/workspace-2',
      expect.objectContaining({ searchPattern: 'notes' })
    )
  })

  it('calls onWorkspaceChange with null when clicking the quick clear button on hover', async () => {
    mocks.sessionLayout = 'time'
    const onWorkspaceChange = vi.fn()
    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
        onWorkspaceChange={onWorkspaceChange}
      />
    )

    const clearButton = screen.getByTestId('clear-workspace-button')
    expect(clearButton).toBeInTheDocument()

    fireEvent.click(clearButton)
    expect(onWorkspaceChange).toHaveBeenCalledWith(null)
  })

  it('keeps the workspace selector trigger as a native button without nested interactive roles', () => {
    mocks.sessionLayout = 'time'
    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
        onWorkspaceChange={vi.fn()}
      />
    )

    const workspaceButton = screen.getByText('Workspace 1').closest('button')
    expect(workspaceButton).toBeInTheDocument()
    expect(workspaceButton).toHaveAttribute('type', 'button')
    expect(within(workspaceButton!).queryByRole('button')).not.toBeInTheDocument()
  })

  it('marks already selected workspace resources as disabled', async () => {
    mocks.files = [
      {
        fileTokenSourceId: 'source-notes',
        name: 'notes.md',
        origin_name: 'notes.md',
        path: '/workspace/docs/notes.md'
      } as FileMetadata
    ]
    mocks.listDirectoryEntries.mockResolvedValue([{ path: '/workspace/docs/notes.md', isDirectory: false }])

    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    const source = mocks.surfaceProps?.suggestionSources?.[0]
    const items = await source?.items({ query: 'notes', editor: {} as any })
    expect(items?.[0]).toEqual(
      expect.objectContaining({
        id: expect.stringMatching(/^agent-resource:.+/),
        disabled: true
      })
    )
  })

  it('exposes available skills and a manage footer through the skills submenu launcher', () => {
    mocks.availableSkills = [pdfSkill]

    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    const panelOptions = getAgentSkillsPanelOptions()
    expect(panelOptions).not.toHaveProperty('footerActions')
    const items = panelOptions.list

    const skillItem = items[0]

    const manageItem = mocks.registeredFooterActions.get('agent-skills')?.[0]
    manageItem?.action?.({} as any)
    expect(mocks.openResourceEditDialog).toHaveBeenCalledWith({
      kind: 'agent',
      id: 'agent-1',
      initialTab: 'tools.skills'
    })

    render(<div data-testid="skill-panel-icon">{skillItem?.icon}</div>)

    mocks.availableSkillsRefresh.mockClear()
    mocks.surfaceProps?.onRootPanelOpen?.()

    const inputAdapter = {
      getText: vi.fn(() => ''),
      insertText: vi.fn(),
      insertToken: vi.fn(),
      deleteTriggerRange: vi.fn(),
      focus: vi.fn()
    }
    skillItem?.action?.({
      context: {} as any,
      action: 'enter',
      item: skillItem,
      inputAdapter
    })

    expect(inputAdapter.insertText).not.toHaveBeenCalled()
    expect(inputAdapter.insertToken).toHaveBeenCalledWith(pdfSkillToken)
    expect(inputAdapter.focus).toHaveBeenCalled()
  })

  it('keeps same-named local and remote skills independently selectable and surfaces a failed origin', async () => {
    mocks.availableSkills = [pdfSkill]
    mocks.optionalQuickPanel = { isVisible: true, symbol: 'agent-skills', updateList: vi.fn() }
    mocks.ipcApiRequest.mockImplementation(async (route, { serverId }) => {
      if (route !== 'mcp.server.list_skills') return {}
      if (serverId === 'offline') throw new Error('Origin unavailable')
      return (
        serverId === 'one' ? ['skill://pdf/SKILL.md', 'skill://team/pdf/SKILL.md'] : ['skill://pdf/SKILL.md']
      ).map((uri) => ({
        serverId,
        serverName: serverId,
        uri,
        frontmatter: { name: 'pdf', description: 'Read PDFs' },
        resources: 'dynamic'
      }))
    })
    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
        resolvedAgent={{ ...createControlledAgent(), mcps: ['one', 'two', 'offline'] }}
      />
    )
    await waitFor(() => expect(mocks.registeredLaunchers.get('agent-skills')?.[0].rootSearchItems).toHaveLength(5))
    const items = mocks.registeredLaunchers.get('agent-skills')![0].rootSearchItems!
    expect(mocks.ipcApiRequest).toHaveBeenCalledWith(
      'mcp.server.list_skills',
      expect.objectContaining({ serverId: 'one', owner: { agentId: 'agent-1', sessionId: 'session-1' } })
    )
    expect(new Set(items.map((item) => item.id)).size).toBe(5)
    expect(items.filter((item) => item.label === 'pdf · one')).toHaveLength(2)
    expect(items.find((item) => item.label === 'pdf · two')?.description).toContain('skill://pdf/SKILL.md')
    expect(items.find((item) => item.id === 'skill:pdf')?.label).toBe('pdf')
    expect(items.find((item) => item.disabled)?.description).toContain('Origin unavailable')
  })

  it('distinguishes and searches identical Skills from same-named servers', async () => {
    const ids = ['shared-server-one', 'shared-server-two']
    mocks.optionalQuickPanel = { isVisible: true, symbol: 'agent-skills', updateList: vi.fn() }
    mocks.ipcApiRequest.mockImplementation(async (route, { serverId }) =>
      route === 'mcp.server.list_skills'
        ? [
            {
              serverId,
              serverName: 'Shared',
              uri: 'skill://pdf/SKILL.md',
              frontmatter: { name: 'pdf', description: 'Read PDFs' },
              resources: 'dynamic'
            }
          ]
        : {}
    )
    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
        resolvedAgent={{ ...createControlledAgent(), mcps: ids }}
      />
    )
    await waitFor(() => expect(mocks.registeredLaunchers.get('agent-skills')?.[0].rootSearchItems).toHaveLength(2))
    const items = mocks.registeredLaunchers.get('agent-skills')![0].rootSearchItems!
    expect(new Set(items.map((item) => `${item.label} ${item.description}`)).size).toBe(2)
    for (const serverId of ids) {
      const item = items.find((item) => item.id === `mcp-skill:${JSON.stringify([serverId, 'skill://pdf/SKILL.md'])}`)!
      expect(item.description).toContain(serverId)
      expect(item.filterText).toContain(serverId)
    }
  })

  it('refreshes an already-open skills submenu when the skill list changes', () => {
    const updateList = vi.fn()
    mocks.optionalQuickPanel = { isVisible: true, symbol: 'agent-skills', updateList }
    mocks.availableSkills = [pdfSkill]

    const { rerender } = render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    expect(updateList).toHaveBeenCalledWith(expect.arrayContaining([expect.objectContaining({ id: 'skill:pdf' })]))

    updateList.mockClear()
    mocks.availableSkills = [pdfSkill, reviewSkill]
    rerender(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    expect(updateList).toHaveBeenCalledWith(
      expect.arrayContaining([expect.objectContaining({ id: 'skill:review-fast' })])
    )
  })

  it('does not fall back to plain prompt text without token support', () => {
    mocks.availableSkills = [pdfSkill]

    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    const skillItem = getAgentSkillsPanelItems()[0]
    const inputAdapter = {
      getText: vi.fn(() => ''),
      insertText: vi.fn(),
      deleteTriggerRange: vi.fn(),
      focus: vi.fn()
    }
    skillItem?.action?.({
      context: {} as any,
      action: 'enter',
      item: skillItem,
      inputAdapter
    })

    expect(inputAdapter.insertText).not.toHaveBeenCalled()
    expect(inputAdapter.focus).not.toHaveBeenCalled()
  })

  it('adds selected skill tokens to ComposerSurface and avoids duplicates', async () => {
    mocks.availableSkills = [pdfSkill]

    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    const inputAdapter = {
      getText: vi.fn(() => ''),
      insertText: vi.fn(),
      insertToken: vi.fn(),
      deleteTriggerRange: vi.fn(),
      focus: vi.fn()
    }

    const skillItem = getAgentSkillsPanelItems()[0]
    await act(async () => {
      skillItem?.action?.({
        context: {} as any,
        action: 'enter',
        item: skillItem,
        inputAdapter
      })
    })

    await waitFor(() => {
      expect(mocks.surfaceProps?.tokens).toContainEqual(pdfSkillToken)
    })

    inputAdapter.insertToken.mockClear()
    const currentSkillItem = getAgentSkillsPanelItems()[0]
    currentSkillItem?.action?.({
      context: {} as any,
      action: 'enter',
      item: currentSkillItem,
      inputAdapter
    })

    expect(inputAdapter.insertToken).not.toHaveBeenCalled()
  })

  it('restores cached skill draft tokens after composer remount', () => {
    vi.mocked(cacheService.get).mockReturnValue({
      text: 'Use the pdf skill. continue',
      tokens: [
        {
          ...pdfSkillToken,
          index: 0,
          textOffset: 0
        }
      ]
    })

    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    expect(mocks.surfaceProps?.text).toBe('Use the pdf skill. continue')
    expect(mocks.surfaceProps?.tokens).toContainEqual(pdfSkillToken)
    expect(mocks.surfaceProps?.draftTokens).toEqual([
      {
        ...pdfSkillToken,
        index: 0,
        textOffset: 0
      }
    ])
  })

  it('waits for the new workspace skill list before removing only unavailable cached skills', async () => {
    const staleSkill = { name: 'stale', filename: 'stale' } satisfies LocalSkill
    const staleSkillPrompt = 'Use the stale skill.'
    const folderPrompt = '/old-workspace/project'
    const cachedFileToken = {
      id: `file:${file.fileTokenSourceId}`,
      kind: 'file' as const,
      label: file.name,
      payload: file,
      index: 3,
      textOffset: 0
    }
    const cachedFolderToken = {
      id: `folder:${folderPrompt}`,
      kind: 'folder' as const,
      label: 'project',
      promptText: folderPrompt,
      index: 2,
      textOffset: pdfSkillToken.promptText.length + staleSkillPrompt.length + 2
    }
    const cachedPdfSkillToken = { ...pdfSkillToken, index: 0, textOffset: 0 }
    const cachedStaleSkillToken = {
      id: 'skill:stale',
      kind: 'skill' as const,
      label: staleSkill.name,
      promptText: staleSkillPrompt,
      payload: staleSkill,
      index: 1,
      textOffset: pdfSkillToken.promptText.length + 1
    }
    const cachedText = `${pdfSkillToken.promptText} ${staleSkillPrompt} ${folderPrompt} keep this`
    MockCacheUtils.setInitialState({
      memory: [
        [
          'agent.composer_draft.session_session-1',
          {
            text: cachedText,
            tokens: [cachedPdfSkillToken, cachedStaleSkillToken, cachedFolderToken, cachedFileToken],
            files: [file],
            knowledgeBaseIds: [],
            workspaceKey: 'workspace-old\0/old-workspace',
            agentId: 'agent-1'
          }
        ]
      ]
    })
    mocks.availableSkills = [pdfSkill]
    mocks.availableSkillsLoading = true

    const view = render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    expect(mocks.files).toEqual([file])
    expect(mocks.surfaceProps?.text).toBe(cachedText)
    expect(mocks.surfaceProps?.draftTokens).toEqual([
      cachedPdfSkillToken,
      cachedStaleSkillToken,
      cachedFolderToken,
      cachedFileToken
    ])
    expect(mocks.replaceDraft).not.toHaveBeenCalled()

    mocks.availableSkillsLoading = false
    view.rerender(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    await waitFor(() => {
      expect(mocks.surfaceProps?.text).toBe(`${pdfSkillToken.promptText} ${folderPrompt} keep this`)
    })
    expect(mocks.files).toEqual([file])
    expect(mocks.surfaceProps?.draftTokens?.map((token) => token.id)).toEqual([
      'skill:pdf',
      `folder:${folderPrompt}`,
      `file:${file.fileTokenSourceId}`
    ])
    expect(mocks.surfaceProps?.tokens).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'skill:pdf' }),
        expect.objectContaining({ id: `file:${file.fileTokenSourceId}` })
      ])
    )
    expect(mocks.surfaceProps?.tokens).not.toContainEqual(expect.objectContaining({ id: 'skill:stale' }))
  })

  it('uses an ephemeral launch draft, selects its skill, and focuses without caching', async () => {
    const issueReporter = { name: 'issue-reporter', filename: 'issue-reporter' }
    const issueReporterToken = {
      id: 'skill:issue-reporter',
      kind: 'skill' as const,
      label: 'issue-reporter',
      promptText: 'Use the issue-reporter skill.',
      payload: issueReporter,
      index: 0,
      textOffset: 0
    }
    MockCacheUtils.setInitialState({
      memory: [['agent.composer_draft.session_feedback-session', { text: 'preserved ordinary draft', tokens: [] }]]
    })

    const view = render(
      <AgentComposer
        agentId="agent-1"
        sessionId="feedback-session"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
        launchOptions={{
          initialDraft: {
            text: 'Use the issue-reporter skill.',
            tokens: [issueReporterToken]
          }
        }}
      />
    )

    expect(cacheService.get('agent.composer_draft.session_feedback-session')).toMatchObject({
      text: 'preserved ordinary draft'
    })
    expect(mocks.surfaceProps?.text).toBe('Use the issue-reporter skill.')
    expect(mocks.surfaceProps?.tokens).toContainEqual(expect.objectContaining({ id: 'skill:issue-reporter' }))
    expect(mocks.surfaceProps?.draftTokens).toEqual([issueReporterToken])
    await waitFor(() => expect(mocks.surfaceFocus).toHaveBeenCalledWith('end'))
    expect(mocks.sendMessage).not.toHaveBeenCalled()

    act(() => {
      mocks.surfaceProps?.onTextChange('Edited feedback draft')
    })
    view.unmount()

    expect(cacheService.set).not.toHaveBeenCalledWith(
      'agent.composer_draft.session_feedback-session',
      expect.anything(),
      undefined
    )
  })

  it('routes Shift+Tab through the Plan command instead of saving the mode directly', () => {
    const requestPlanMode = vi.fn()
    mocks.optionalQuickPanel = { isVisible: false, symbol: '', updateList: vi.fn() }
    mocks.toolLaunchers = [
      { id: 'plan-mode', kind: 'command', label: 'Plan Mode', icon: null, action: requestPlanMode }
    ]
    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming
      />
    )

    expect(mocks.surfaceProps?.onShiftTab).toBeDefined()
    act(() => mocks.surfaceProps?.onShiftTab?.())

    expect(requestPlanMode).toHaveBeenCalledOnce()
    expect(mocks.updateAgent).not.toHaveBeenCalled()
  })

  it('adopts launch options that arrive after the restored session first renders', async () => {
    const issueReporterToken = {
      id: 'skill:issue-reporter',
      kind: 'skill' as const,
      label: 'issue-reporter',
      promptText: 'Use the issue-reporter skill.',
      payload: { name: 'issue-reporter', filename: 'issue-reporter' },
      index: 0,
      textOffset: 0
    }
    const defaultProps = {
      agentId: 'restored-assistant',
      sessionId: 'feedback-session',
      sendMessage: mocks.sendMessage,
      stop: mocks.stop,
      isStreaming: false
    }
    const view = render(<AgentComposer {...defaultProps} />)

    expect(mocks.surfaceProps?.text).toBe('')

    view.rerender(
      <AgentComposer
        {...defaultProps}
        launchOptions={{
          initialDraft: { text: 'Use the issue-reporter skill.', tokens: [issueReporterToken] }
        }}
      />
    )

    expect(mocks.surfaceProps?.text).toBe('Use the issue-reporter skill.')
    expect(mocks.surfaceProps?.draftTokens).toEqual([issueReporterToken])
    expect(mocks.surfaceProps?.tokens).toContainEqual(expect.objectContaining({ id: 'skill:issue-reporter' }))
    await waitFor(() => expect(mocks.surfaceFocus).toHaveBeenCalledWith('end'))

    view.rerender(<AgentComposer {...defaultProps} />)

    expect(mocks.surfaceProps?.text).toBe('Use the issue-reporter skill.')
    expect(mocks.surfaceProps?.draftTokens).toEqual([issueReporterToken])
  })

  it('consumes the launch state only after the user successfully sends the editable draft', async () => {
    const onSent = vi.fn()
    const token = {
      id: 'skill:issue-reporter',
      kind: 'skill' as const,
      label: 'issue-reporter',
      promptText: 'Use the issue-reporter skill.',
      payload: { name: 'issue-reporter', filename: 'issue-reporter' },
      index: 0,
      textOffset: 0
    }
    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="feedback-session"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
        launchOptions={{
          initialDraft: { text: 'Use the issue-reporter skill.', tokens: [token] },
          onSent
        }}
      />
    )

    expect(onSent).not.toHaveBeenCalled()
    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({
        text: 'Use the issue-reporter skill. The settings page is unresponsive.',
        tokens: [token]
      })
    })

    expect(mocks.sendMessage).toHaveBeenCalledTimes(1)
    expect(onSent).toHaveBeenCalledTimes(1)
    expect(cacheService.set).not.toHaveBeenCalledWith(
      'agent.composer_draft.session_feedback-session',
      expect.anything(),
      undefined
    )
  })

  it('persists follow-up drafts once the launch draft has been sent', async () => {
    const onSent = vi.fn()
    const defaultProps = {
      agentId: 'agent-1',
      sessionId: 'feedback-session',
      sendMessage: mocks.sendMessage,
      stop: mocks.stop,
      isStreaming: false
    }
    const view = render(
      <AgentComposer
        {...defaultProps}
        launchOptions={{ initialDraft: { text: 'Use the issue-reporter skill.', tokens: [] }, onSent }}
      />
    )

    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text: 'Use the issue-reporter skill.', tokens: [] })
    })
    expect(onSent).toHaveBeenCalledTimes(1)

    // The page drops the launch options once the seeded message is sent, which hands the
    // session's draft back to the normal cache.
    view.rerender(<AgentComposer {...defaultProps} />)
    act(() => {
      mocks.surfaceProps?.onTextChange('a follow-up question')
    })
    view.unmount()

    expect(cacheService.set).toHaveBeenCalledWith(
      'agent.composer_draft.session_feedback-session',
      expect.objectContaining({ text: 'a follow-up question' }),
      undefined
    )
  })

  it('acknowledges a busy queued launch draft once and persists the next ordinary draft', async () => {
    const onSent = vi.fn()
    const defaultProps = {
      agentId: 'agent-1',
      sessionId: 'feedback-session',
      sendMessage: mocks.sendMessage,
      stop: mocks.stop,
      isStreaming: true
    }
    const view = render(
      <AgentComposer
        {...defaultProps}
        launchOptions={{ initialDraft: { text: 'Use the issue-reporter skill.', tokens: [] }, onSent }}
      />
    )

    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text: 'Use the issue-reporter skill.', tokens: [] })
    })
    expect(onSent).not.toHaveBeenCalled()
    expect(cacheService.set).not.toHaveBeenCalledWith(
      'agent.composer_draft.session_feedback-session',
      expect.anything(),
      undefined
    )

    await act(async () => {
      await followupQueue.drain('agent-session:feedback-session')
    })
    await waitFor(() => expect(onSent).toHaveBeenCalledTimes(1))

    view.rerender(<AgentComposer {...defaultProps} isStreaming={false} />)
    expect(onSent).toHaveBeenCalledTimes(1)
    act(() => {
      mocks.surfaceProps?.onTextChange('a follow-up question')
    })
    view.unmount()

    expect(cacheService.set).toHaveBeenCalledWith(
      'agent.composer_draft.session_feedback-session',
      expect.objectContaining({ text: 'a follow-up question' }),
      undefined
    )
  })

  it.each([{ evictAcceptance: true }, { evictAcceptance: false }])(
    'reconciles a busy queued launch across session remounts (evictAcceptance=$evictAcceptance)',
    async ({ evictAcceptance }) => {
      const onSent = vi.fn()
      let observedQueuedItemId = ''
      MockCacheUtils.setInitialState({
        memory: [
          [
            'agent.composer_draft.session_feedback-session',
            {
              text: 'ordinary draft',
              tokens: [],
              files: [],
              knowledgeBaseIds: [],
              workspaceKey: '',
              agentId: 'agent-1'
            }
          ]
        ]
      })
      const initialDraft = { text: 'Use the issue-reporter skill.', tokens: [] }
      const Harness = ({ sessionId }: { sessionId: string }) => {
        const [queuedItemId, setQueuedItemId] = useState<string | undefined>()
        const [sent, setSent] = useState(false)
        return (
          <AgentComposer
            agentId="agent-1"
            sessionId={sessionId}
            sendMessage={mocks.sendMessage}
            stop={mocks.stop}
            isStreaming={sessionId === 'feedback-session'}
            launchOptions={
              sessionId === 'feedback-session' && !sent
                ? {
                    initialDraft,
                    queuedItemId,
                    onQueued: (itemId) => {
                      observedQueuedItemId = itemId
                      setQueuedItemId(itemId)
                    },
                    onSent: () => {
                      onSent()
                      setSent(true)
                    }
                  }
                : undefined
            }
          />
        )
      }
      const view = render(<Harness sessionId="feedback-session" />)

      await act(async () => {
        await mocks.surfaceProps?.onSendDraft({ text: 'Use the issue-reporter skill.', tokens: [] })
      })
      view.rerender(<Harness sessionId="other-session" />)
      let queuedItemId = ''
      await act(async () => {
        queuedItemId = followupQueue.snapshot('agent-session:feedback-session')?.items[0]?.id ?? ''
        await followupQueue.drain('agent-session:feedback-session')
      })
      expect(onSent, 'the launch must remain pending while its composer is away').not.toHaveBeenCalled()
      expect(observedQueuedItemId).toBe(queuedItemId)
      if (evictAcceptance) {
        act(() => {
          MockUseCacheUtils.deleteSharedCacheValue(COMPOSER_FOLLOWUP_ACCEPTANCE_CACHE_KEY(queuedItemId))
        })
      }

      view.rerender(<Harness sessionId="feedback-session" />)
      await waitFor(() =>
        expect(mocks.surfaceProps?.text, 'a returning queued launch must restore the ordinary draft').toBe(
          'ordinary draft'
        )
      )
      await waitFor(() => expect(onSent).toHaveBeenCalledTimes(1))
      act(() => {
        mocks.surfaceProps?.onTextChange('a follow-up question')
      })
      view.unmount()

      expect(cacheService.set).toHaveBeenCalledWith(
        'agent.composer_draft.session_feedback-session',
        expect.objectContaining({ text: 'a follow-up question' }),
        undefined
      )
      expect(cacheService.set).not.toHaveBeenCalledWith(
        'agent.composer_draft.session_feedback-session',
        expect.objectContaining({ text: 'Use the issue-reporter skill.' }),
        undefined
      )
    }
  )

  const setupQueuedLaunchWithRestoredOrdinaryDraft = async () => {
    const draftCacheKey = 'agent.composer_draft.session_feedback-session'
    const drafts = new Map<string, unknown>([
      [
        draftCacheKey,
        {
          text: 'ordinary draft',
          tokens: [],
          files: [],
          knowledgeBaseIds: [],
          workspaceKey: '',
          agentId: 'agent-1'
        }
      ]
    ])
    vi.mocked(cacheService.get).mockImplementation((key: string) => drafts.get(key))
    vi.mocked(cacheService.set).mockImplementation((key: string, value: unknown) => {
      drafts.set(key, value)
    })
    const initialDraft = { text: 'Use the issue-reporter skill.', tokens: [] }
    const Harness = ({ sessionId }: { sessionId: string }) => {
      const [queuedItemId, setQueuedItemId] = useState<string | undefined>()
      const [sent, setSent] = useState(false)
      return (
        <AgentComposer
          agentId="agent-1"
          sessionId={sessionId}
          sendMessage={mocks.sendMessage}
          stop={mocks.stop}
          isStreaming={sessionId === 'feedback-session'}
          launchOptions={
            sessionId === 'feedback-session' && !sent
              ? {
                  initialDraft,
                  queuedItemId,
                  onQueued: setQueuedItemId,
                  onSent: () => setSent(true)
                }
              : undefined
          }
        />
      )
    }
    const view = render(<Harness sessionId="feedback-session" />)

    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text: 'Use the issue-reporter skill.', tokens: [] })
    })
    const queuedItemId = followupQueue.snapshot('agent-session:feedback-session')?.items[0]?.id
    expect(queuedItemId).toBeTruthy()

    view.rerender(<Harness sessionId="other-session" />)
    expect(drafts.get(draftCacheKey), 'queueing the launch must not overwrite the ordinary draft').toMatchObject({
      text: 'ordinary draft'
    })

    view.rerender(<Harness sessionId="feedback-session" />)
    await waitFor(() => expect(mocks.surfaceProps?.text).toBe('ordinary draft'))
    return { draftCacheKey, drafts, Harness, initialDraft, queuedItemId, view }
  }

  it('persists edits to the restored ordinary draft while the launch is still queued', async () => {
    const { draftCacheKey, drafts, Harness, queuedItemId, view } = await setupQueuedLaunchWithRestoredOrdinaryDraft()

    act(() => {
      mocks.surfaceProps?.onTextChange('ordinary draft edited')
    })

    view.rerender(<Harness sessionId="other-session" />)
    await waitFor(() => expect(drafts.get(draftCacheKey)).toMatchObject({ text: 'ordinary draft edited' }))
    expect(followupQueue.snapshot('agent-session:feedback-session')?.items.map((item) => item.id)).toContain(
      queuedItemId
    )

    view.rerender(<Harness sessionId="feedback-session" />)
    await waitFor(() => expect(mocks.surfaceProps?.text).toBe('ordinary draft edited'))
  })

  it('preserves the ordinary draft when switching away while a queued launch edit owns the editor', async () => {
    const { draftCacheKey, drafts, Harness, initialDraft, queuedItemId, view } =
      await setupQueuedLaunchWithRestoredOrdinaryDraft()

    const dock = getQueueDock()
    await act(async () => {
      await dock.props.onEdit(queuedItemId)
    })
    expect(mocks.surfaceProps?.text).toBe(initialDraft.text)

    view.rerender(<Harness sessionId="other-session" />)
    expect(drafts.get(draftCacheKey), 'the queue edit must not overwrite the ordinary draft cache').toMatchObject({
      text: 'ordinary draft'
    })
    expect(followupQueue.snapshot('agent-session:feedback-session')?.items.map((item) => item.id)).toContain(
      queuedItemId
    )

    view.rerender(<Harness sessionId="feedback-session" />)
    await waitFor(() => expect(mocks.surfaceProps?.text).toBe('ordinary draft'))
  })

  it('restores the ordinary draft after resubmitting a queued launch edit', async () => {
    const { draftCacheKey, drafts, initialDraft, queuedItemId } = await setupQueuedLaunchWithRestoredOrdinaryDraft()

    const dock = getQueueDock()
    await act(async () => {
      await dock.props.onEdit(queuedItemId)
    })
    expect(mocks.surfaceProps?.text).toBe(initialDraft.text)
    const revisedText = 'Use the issue-reporter skill, revised.'
    act(() => {
      mocks.surfaceProps?.onTextChange(revisedText)
    })

    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text: revisedText, tokens: [] })
    })

    await waitFor(() => expect(mocks.surfaceProps?.text).toBe('ordinary draft'))
    expect(drafts.get(draftCacheKey), 'resubmitting the queue edit must not clear the ordinary draft').toMatchObject({
      text: 'ordinary draft'
    })
    const items = followupQueue.snapshot('agent-session:feedback-session')?.items ?? []
    expect(items).toHaveLength(1)
    expect(items[0].id).not.toBe(queuedItemId)
    expect(items[0].draft.text).toBe(revisedText)
  })

  it('keeps queue-edit ownership when main rejects a same-row edit retry', async () => {
    const { draftCacheKey, drafts, initialDraft, queuedItemId } = await setupQueuedLaunchWithRestoredOrdinaryDraft()

    await act(async () => {
      await getQueueDock().props.onEdit(queuedItemId)
    })
    expect(mocks.surfaceProps?.text).toBe(initialDraft.text)

    await act(async () => {
      await getQueueDock().props.onEdit(queuedItemId)
    })

    expect(mocks.surfaceProps?.text, 'the rejected retry must leave the first edit active').toBe(initialDraft.text)
    expect(getQueueDock()?.props.items).toEqual([expect.objectContaining({ id: queuedItemId, editing: true })])
    expect(drafts.get(draftCacheKey), 'the rejected retry must not overwrite the ordinary draft').toMatchObject({
      text: 'ordinary draft'
    })

    const revisedText = 'Use the issue-reporter skill, retried and revised.'
    act(() => {
      mocks.surfaceProps?.onTextChange(revisedText)
    })
    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text: revisedText, tokens: [] })
    })

    await waitFor(() => expect(mocks.surfaceProps?.text).toBe('ordinary draft'))
    expect(drafts.get(draftCacheKey), 'sending after the rejected retry must restore the ordinary draft').toMatchObject(
      {
        text: 'ordinary draft'
      }
    )
  })

  it('restores the ordinary draft after removing a queued launch edit and switching away and back', async () => {
    const { draftCacheKey, drafts, Harness, initialDraft, queuedItemId, view } =
      await setupQueuedLaunchWithRestoredOrdinaryDraft()

    await act(async () => {
      await getQueueDock().props.onEdit(queuedItemId)
    })
    expect(mocks.surfaceProps?.text).toBe(initialDraft.text)

    act(() => {
      getQueueDock().props.onRemove(queuedItemId)
    })

    await waitFor(() => expect(mocks.surfaceProps?.text).toBe('ordinary draft'))
    expect(drafts.get(draftCacheKey), 'removing the edited row must not cache its queued text').toMatchObject({
      text: 'ordinary draft'
    })

    view.rerender(<Harness sessionId="other-session" />)
    expect(drafts.get(draftCacheKey), 'leaving after removal must preserve the ordinary draft').toMatchObject({
      text: 'ordinary draft'
    })

    view.rerender(<Harness sessionId="feedback-session" />)
    await waitFor(() => expect(mocks.surfaceProps?.text).toBe('ordinary draft'))
  })

  it('restores the ordinary draft when the queue edit lock is released without consumption', async () => {
    const { draftCacheKey, drafts, initialDraft, queuedItemId } = await setupQueuedLaunchWithRestoredOrdinaryDraft()

    await act(async () => {
      await getQueueDock().props.onEdit(queuedItemId)
    })
    expect(mocks.surfaceProps?.text).toBe(initialDraft.text)

    await act(async () => {
      await followupQueue.handle('ai.followups.release_edit', {
        topicId: 'agent-session:feedback-session',
        id: queuedItemId
      })
    })

    await waitFor(() => expect(mocks.surfaceProps?.text).toBe('ordinary draft'))
    expect(drafts.get(draftCacheKey), 'cancelling the edit lock must restore the ordinary draft').toMatchObject({
      text: 'ordinary draft'
    })
    expect(followupQueue.snapshot('agent-session:feedback-session')?.items).toEqual([
      expect.objectContaining({ id: queuedItemId })
    ])
  })

  it('keeps queue-edit ownership and the ordinary draft when resubmitting the edit fails', async () => {
    const { draftCacheKey, drafts, initialDraft, queuedItemId } = await setupQueuedLaunchWithRestoredOrdinaryDraft()

    await act(async () => {
      await getQueueDock().props.onEdit(queuedItemId)
    })
    const defaultRequest = mocks.ipcApiRequest.getMockImplementation()
    mocks.ipcApiRequest.mockImplementation(async (route: string, input: any) => {
      if (route === 'ai.followups.enqueue') throw new Error('enqueue rejected')
      return defaultRequest?.(route, input)
    })
    const revisedText = 'Use the issue-reporter skill, failed revision.'
    act(() => {
      mocks.surfaceProps?.onTextChange(revisedText)
    })

    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text: revisedText, tokens: [] })
    })

    expect(mocks.surfaceProps?.text, 'a failed resubmission must leave the queue edit active').toBe(revisedText)
    expect(getQueueDock()?.props.items).toEqual([expect.objectContaining({ id: queuedItemId, editing: true })])
    expect(drafts.get(draftCacheKey), 'a failed resubmission must not overwrite the ordinary draft').toMatchObject({
      text: 'ordinary draft'
    })
    expect(initialDraft.text, 'the test must start from a distinct queued text').not.toBe('ordinary draft')
  })

  it('keeps queue-edit ownership through unrelated queue snapshot updates', async () => {
    const { draftCacheKey, drafts, initialDraft, queuedItemId } = await setupQueuedLaunchWithRestoredOrdinaryDraft()

    await act(async () => {
      await getQueueDock().props.onEdit(queuedItemId)
    })
    await act(async () => {
      await followupQueue.handle('ai.followups.enqueue', {
        topicId: 'agent-session:feedback-session',
        draft: { text: 'another queued follow-up', tokens: [] },
        payload: {
          text: 'another queued follow-up',
          userMessageParts: [{ type: 'text', text: 'another queued follow-up' }]
        }
      })
    })

    expect(mocks.surfaceProps?.text, 'an unrelated snapshot must not replace the owned edit').toBe(initialDraft.text)
    expect(getQueueDock()?.props.items).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: queuedItemId, editing: true })])
    )
    expect(drafts.get(draftCacheKey), 'an unrelated snapshot must not overwrite the ordinary draft').toMatchObject({
      text: 'ordinary draft'
    })
  })

  it('preserves the ordinary draft cache when unmounting while a queue edit owns the editor', async () => {
    const { draftCacheKey, drafts, initialDraft, queuedItemId, view } =
      await setupQueuedLaunchWithRestoredOrdinaryDraft()

    await act(async () => {
      await getQueueDock().props.onEdit(queuedItemId)
    })
    expect(mocks.surfaceProps?.text).toBe(initialDraft.text)

    view.unmount()

    expect(drafts.get(draftCacheKey), 'unmounting must not cache the queued edit text').toMatchObject({
      text: 'ordinary draft'
    })
  })

  it.each([true, false])(
    'keeps an edited queued follow-up held across unmount until direct-send acceptance (%s)',
    async (accepted) => {
      const draftCacheKey = 'agent.composer_draft.session_feedback-session'
      const drafts = new Map<string, unknown>([
        [
          draftCacheKey,
          {
            text: 'ordinary draft',
            tokens: [],
            files: [],
            knowledgeBaseIds: [],
            workspaceKey: '',
            agentId: 'agent-1'
          }
        ]
      ])
      vi.mocked(cacheService.get).mockImplementation((key: string) => drafts.get(key))
      vi.mocked(cacheService.set).mockImplementation((key: string, value: unknown) => {
        drafts.set(key, value)
      })
      const enqueued = await followupQueue.handle('ai.followups.enqueue', {
        topicId: 'agent-session:feedback-session',
        draft: { text: 'queued followup text', tokens: [] },
        payload: {
          text: 'queued followup text',
          userMessageParts: [{ type: 'text', text: 'queued followup text' }]
        }
      })
      const queuedItem = (enqueued as { handled: true; result: { id: string } }).result
      const acceptance = createDeferred<boolean>()
      mocks.sendMessage.mockImplementationOnce(() => acceptance.promise)
      const view = render(
        <AgentComposer
          agentId="agent-1"
          sessionId="feedback-session"
          sendMessage={mocks.sendMessage}
          stop={mocks.stop}
          isStreaming={false}
        />
      )

      await act(async () => {
        await getQueueDock().props.onEdit(queuedItem.id)
      })
      await waitFor(() => expect(getQueueDock().props.items[0]).toMatchObject({ id: queuedItem.id, editing: true }))

      let sendPromise!: Promise<void>
      act(() => {
        sendPromise = mocks.surfaceProps!.onSendDraft({ text: 'revised followup text', tokens: [] }) as Promise<void>
      })
      await waitFor(() => expect(mocks.sendMessage).toHaveBeenCalled())

      view.unmount()
      expect(
        followupQueue.snapshot('agent-session:feedback-session')?.items?.[0],
        'unmounting while direct send is in flight must retain the exact row lock'
      ).toMatchObject({ id: queuedItem.id, editing: true })
      expect(drafts.get(draftCacheKey), 'unmounting must keep the ordinary draft intact').toMatchObject({
        text: 'ordinary draft'
      })

      await act(async () => {
        acceptance.resolve(accepted)
        await sendPromise
      })

      const row = followupQueue
        .snapshot('agent-session:feedback-session')
        ?.items?.find((entry: any) => entry.id === queuedItem.id)
      if (accepted) {
        expect(row, 'accepted direct send after unmount must consume the exact row').toBeUndefined()
      } else {
        expect(row, 'failed direct send after unmount must preserve the original queued content').toMatchObject({
          id: queuedItem.id,
          draft: { text: 'queued followup text' }
        })
        expect(row, 'failed direct send after unmount must release the edit lock').not.toMatchObject({
          editing: true
        })
      }
      expect(drafts.get(draftCacheKey)).toMatchObject({ text: 'ordinary draft' })
    }
  )

  it('carries an edited launch draft across a workspace change instead of re-seeding the template', () => {
    const defaultProps = {
      agentId: 'agent-1',
      sessionId: 'feedback-session',
      sendMessage: mocks.sendMessage,
      stop: mocks.stop,
      isStreaming: false,
      launchOptions: { initialDraft: { text: 'Use the issue-reporter skill.', tokens: [] } }
    }
    const view = render(<AgentComposer {...defaultProps} />)

    expect(mocks.surfaceProps?.text).toBe('Use the issue-reporter skill.')
    act(() => {
      mocks.surfaceProps?.onTextChange('Use the issue-reporter skill. Settings is unresponsive.')
    })

    view.rerender(<AgentComposer {...defaultProps} workspaceId="workspace-2" />)

    expect(mocks.surfaceProps?.text).toBe('Use the issue-reporter skill. Settings is unresponsive.')
  })

  it('keeps the launch state when sending fails', async () => {
    const onSent = vi.fn()
    mocks.sendMessage.mockRejectedValue(new Error('send failed'))
    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="feedback-session"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
        launchOptions={{
          initialDraft: { text: 'Use the issue-reporter skill.', tokens: [] },
          onSent
        }}
      />
    )

    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text: 'Use the issue-reporter skill.', tokens: [] })
    })

    expect(onSent).not.toHaveBeenCalled()
    expect(mocks.surfaceProps?.text).toBe('Use the issue-reporter skill.')
    expect(cacheService.set).not.toHaveBeenCalledWith(
      'agent.composer_draft.session_feedback-session',
      expect.anything(),
      undefined
    )
  })

  it('restores a cached knowledge chip and its prompt text', async () => {
    mocks.knowledgeBases = [knowledgeBaseOne]
    const cachedToken = knowledgeBaseToken(knowledgeBaseOne)
    const promptText =
      'The user attached knowledge base "Knowledge One" (id: kb-1). Include "kb-1" in kb_search baseIds before answering questions that may depend on this knowledge base, and cite relevant kb_search or kb_read results. Use kb_list only to browse its structure; kb_list output is not retrieved evidence.'
    vi.mocked(cacheService.get).mockReturnValue({
      text: promptText,
      tokens: [
        {
          ...cachedToken,
          promptText
        }
      ],
      files: [],
      knowledgeBaseIds: [knowledgeBaseOne.id],
      workspaceKey: 'workspace-1\0/workspace',
      agentId: 'agent-1'
    })

    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    await waitFor(() => expect(mocks.selectedKnowledgeBases).toEqual([knowledgeBaseOne]))
    expect(mocks.surfaceProps?.text).toBe(promptText)
    expect(mocks.surfaceProps?.draftTokens).toEqual([{ ...cachedToken, promptText }])
    expect(mocks.surfaceProps?.tokens).toContainEqual(
      expect.objectContaining({ id: `knowledge:${knowledgeBaseOne.id}`, kind: 'knowledge' })
    )
  })

  it('waits for knowledge bases before reconciling a cached agent knowledge token', async () => {
    mocks.knowledgeBasesLoading = true
    vi.mocked(cacheService.get).mockReturnValue({
      text: 'cached knowledge draft',
      tokens: [knowledgeBaseToken(knowledgeBaseOne)],
      files: [],
      knowledgeBaseIds: [knowledgeBaseOne.id],
      workspaceKey: 'workspace-1\0/workspace',
      agentId: 'agent-1'
    })
    const view = render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    expect(mocks.selectedKnowledgeBases).toEqual([])
    expect(cacheService.set).not.toHaveBeenCalled()

    mocks.knowledgeBases = [knowledgeBaseOne]
    mocks.knowledgeBasesLoading = false
    view.rerender(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    await waitFor(() => expect(mocks.selectedKnowledgeBases).toEqual([knowledgeBaseOne]))

    expect(cacheService.set).not.toHaveBeenCalledWith(
      'agent.composer_draft.session_session-1',
      expect.objectContaining({ knowledgeBaseIds: [] }),
      undefined
    )
  })

  it('persists the latest agent draft when the session changes before knowledge bases finish loading', async () => {
    const draftCacheKey = 'agent.composer_draft.session_session-1'
    MockCacheUtils.setInitialState({
      memory: [
        [
          draftCacheKey,
          {
            text: 'cached agent draft',
            tokens: [],
            files: [],
            knowledgeBaseIds: ['pending-kb'],
            workspaceKey: 'workspace-1\0/workspace',
            agentId: 'agent-1'
          }
        ]
      ]
    })
    mocks.knowledgeBasesLoading = true

    const view = render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    act(() => mocks.surfaceProps?.onTextChange('latest agent draft'))
    await waitFor(() => expect(mocks.surfaceProps?.text).toBe('latest agent draft'))

    view.rerender(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-2"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    expect(cacheService.get(draftCacheKey)).toMatchObject({
      text: 'latest agent draft',
      knowledgeBaseIds: ['pending-kb']
    })
  })

  it('publishes managed chips before unmount and preserves them on release', async () => {
    // A managed-sync dispatch (panel pick / hydration) inserts the chip while onTokensChange is
    // suppressed, so persisting the shadow token state would strand its sentence as visible prose.
    const draftCacheKey = 'agent.composer_draft.session_session-1'
    const knowledgePrompt =
      'The user attached knowledge base "Knowledge One" (id: kb-1). Include "kb-1" in kb_search baseIds before answering questions that may depend on this knowledge base, and cite relevant kb_search or kb_read results. Use kb_list only to browse its structure; kb_list output is not retrieved evidence.'
    const chipToken: ComposerSerializedToken = {
      ...knowledgeBaseToken(knowledgeBaseOne),
      promptText: knowledgePrompt,
      textOffset: 'hello '.length
    }
    const drafts = new Map<string, unknown>()
    vi.mocked(cacheService.get).mockImplementation((key: string) => drafts.get(key))
    vi.mocked(cacheService.set).mockImplementation((key: string, value: unknown) => {
      drafts.set(key, value)
    })
    const serializedText = `hello ${knowledgePrompt} tail`
    mocks.getDraft.mockImplementation(() => ({
      text: serializedText,
      tokens: [chipToken]
    }))

    const view = render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    await act(async () => {
      mocks.surfaceProps?.onDraftChange?.({ text: serializedText, tokens: [chipToken] })
    })

    expect(drafts.get(draftCacheKey)).toEqual(
      expect.objectContaining({
        text: serializedText,
        tokens: [chipToken]
      })
    )

    view.unmount()

    expect(drafts.get(draftCacheKey)).toEqual(
      expect.objectContaining({
        text: serializedText,
        tokens: [chipToken]
      })
    )
  })

  it.each(['close', 'switch-agent', 'edit'] as const)(
    'preserves newer drafts across a stale tab refresh followed by %s',
    async (action) => {
      mocks.useRealToolState = true
      const draftCacheKey = 'agent.composer_draft.session_session-1'
      const renderComposer = () =>
        render(
          <AgentComposer
            agentId="agent-1"
            sessionId="session-1"
            sendMessage={mocks.sendMessage}
            stop={mocks.stop}
            isStreaming={false}
          />
        )

      const work = renderComposer()
      const workSurface = mocks.surfaceProps
      act(() => workSurface?.onTextChange('draft A'))
      await waitFor(() => expect(cacheService.get(draftCacheKey)).toMatchObject({ text: 'draft A' }))

      const scheduled = renderComposer()
      await waitFor(() => expect(mocks.surfaceProps?.text).toBe('draft A'))
      const scheduledSurface = mocks.surfaceProps
      act(() => scheduledSurface?.onTextChange('draft B'))
      await waitFor(() => expect(cacheService.get(draftCacheKey)).toMatchObject({ text: 'draft B' }))

      work.rerender(
        <AgentComposer
          agentId="agent-1"
          sessionId="session-1"
          sendMessage={mocks.sendMessage}
          stop={mocks.stop}
          isStreaming={false}
        />
      )
      expect(cacheService.get(draftCacheKey)).toMatchObject({ text: 'draft B' })
      if (action === 'switch-agent') {
        work.rerender(
          <AgentComposer
            agentId="agent-2"
            sessionId="session-1"
            sendMessage={mocks.sendMessage}
            stop={mocks.stop}
            isStreaming={false}
          />
        )
        expect(mocks.surfaceProps?.text).toBe('draft B')
      }
      if (action === 'edit') {
        act(() => workSurface?.onTextChange('draft C'))
        await waitFor(() => expect(cacheService.get(draftCacheKey)).toMatchObject({ text: 'draft C' }))
      }
      work.unmount()
      expect(cacheService.get(draftCacheKey)).toMatchObject({ text: action === 'edit' ? 'draft C' : 'draft B' })

      act(() => scheduledSurface?.onTextChange('draft B final'))
      await waitFor(() => expect(cacheService.get(draftCacheKey)).toMatchObject({ text: 'draft B final' }))
      scheduled.unmount()
      expect(cacheService.get(draftCacheKey)).toMatchObject({ text: 'draft B final' })

      const reopened = renderComposer()
      expect(mocks.surfaceProps?.text).toBe('draft B final')
      reopened.unmount()
    }
  )

  it.each(['close', 'switch-agent', 'edit'] as const)(
    'keeps a newer shared draft when a hidden tab resumes before %s',
    async (action) => {
      mocks.useRealToolState = true
      const draftCacheKey = 'agent.composer_draft.session_session-1'
      const composer = (mode: 'visible' | 'hidden', agentId = 'agent-1') => (
        <KeepAliveActivity mode={mode}>
          <AgentComposer
            agentId={agentId}
            sessionId="session-1"
            sendMessage={mocks.sendMessage}
            stop={mocks.stop}
            isStreaming={false}
          />
        </KeepAliveActivity>
      )

      const work = render(composer('visible'))
      const workSurface = mocks.surfaceProps
      act(() => workSurface?.onTextChange('draft A'))
      await waitFor(() => expect(cacheService.get(draftCacheKey)).toMatchObject({ text: 'draft A' }))
      work.rerender(composer('hidden'))

      const scheduled = render(composer('visible'))
      act(() => mocks.surfaceProps?.onTextChange('draft B'))
      await waitFor(() => expect(cacheService.get(draftCacheKey)).toMatchObject({ text: 'draft B' }))
      scheduled.rerender(composer('hidden'))

      work.rerender(composer('visible'))
      expect(mocks.surfaceProps?.text).toBe('draft B')
      expect(cacheService.get(draftCacheKey)).toMatchObject({ text: 'draft B' })
      if (action === 'switch-agent') {
        work.rerender(composer('visible', 'agent-2'))
        expect(mocks.surfaceProps?.text).toBe('draft B')
      }
      if (action === 'edit') {
        act(() => mocks.surfaceProps?.onTextChange(`${mocks.surfaceProps.text} extended`))
        await waitFor(() => expect(cacheService.get(draftCacheKey)).toMatchObject({ text: 'draft B extended' }))
      }
      work.unmount()
      expect(cacheService.get(draftCacheKey)).toMatchObject({
        text: action === 'edit' ? 'draft B extended' : 'draft B'
      })
      scheduled.unmount()
    }
  )

  it('seeds cached files before managed file tokens reconcile', () => {
    const cachedFileToken = {
      id: `file:${file.fileTokenSourceId}`,
      kind: 'file',
      label: file.name,
      payload: file,
      index: 0,
      textOffset: 0
    } as ComposerSerializedToken
    vi.mocked(cacheService.get).mockReturnValue({
      text: 'cached file draft',
      tokens: [cachedFileToken],
      files: [file],
      knowledgeBaseIds: [],
      workspaceKey: 'workspace-1\0/workspace',
      agentId: 'agent-1'
    })

    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    expect(mocks.files).toEqual([file])
    expect(mocks.surfaceProps?.draftTokens).toEqual([cachedFileToken])
    expect(mocks.surfaceProps?.tokens).toContainEqual(
      expect.objectContaining({ id: `file:${file.fileTokenSourceId}`, kind: 'file' })
    )
  })

  it('persists a knowledge chip and its selected id in the agent draft cache', async () => {
    mocks.knowledgeBases = [knowledgeBaseOne]

    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    const promptText =
      'The user attached knowledge base "Knowledge One" (id: kb-1). Include "kb-1" in kb_search baseIds before answering questions that may depend on this knowledge base, and cite relevant kb_search or kb_read results. Use kb_list only to browse its structure; kb_list output is not retrieved evidence.'
    const cachedToken = { ...knowledgeBaseToken(knowledgeBaseOne), promptText }
    mocks.selectedKnowledgeBases = [knowledgeBaseOne]
    act(() => {
      mocks.surfaceProps?.onDraftChange?.({ text: `${promptText} keep this`, tokens: [cachedToken] })
      mocks.surfaceProps?.onTokensChange?.([cachedToken])
    })

    await waitFor(() => {
      expect(cacheService.set).toHaveBeenLastCalledWith(
        'agent.composer_draft.session_session-1',
        {
          text: `${promptText} keep this`,
          tokens: [cachedToken],
          files: [],
          knowledgeBaseIds: [knowledgeBaseOne.id],
          workspaceKey: 'workspace-1\0/workspace',
          agentId: 'agent-1'
        },
        undefined
      )
    })
  })

  it('isolates drafts between sessions and restores knowledge when returning to a session', async () => {
    mocks.knowledgeBases = [knowledgeBaseOne]
    const cachedFileToken = {
      id: `file:${file.fileTokenSourceId}`,
      kind: 'file',
      label: file.name,
      payload: file,
      index: 1,
      textOffset: 0
    } as ComposerSerializedToken
    const cachedDrafts = new Map<string, unknown>([
      [
        'agent.composer_draft.session_session-1',
        {
          text: 'session one draft',
          tokens: [knowledgeBaseToken(knowledgeBaseOne), cachedFileToken, pdfSkillToken],
          files: [file],
          knowledgeBaseIds: [knowledgeBaseOne.id],
          workspaceKey: 'workspace-1\0/workspace',
          agentId: 'agent-1'
        }
      ],
      [
        'agent.composer_draft.session_session-2',
        {
          text: 'session two draft',
          tokens: [],
          files: [],
          knowledgeBaseIds: [],
          workspaceKey: 'workspace-1\0/workspace',
          agentId: 'agent-1'
        }
      ]
    ])
    vi.mocked(cacheService.get).mockImplementation((key: string) => cachedDrafts.get(key))

    const view = render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    await waitFor(() => expect(mocks.selectedKnowledgeBases).toEqual([knowledgeBaseOne]))
    expect(mocks.surfaceProps?.text).toBe('session one draft')
    expect(mocks.files).toEqual([file])
    expect(mocks.surfaceProps?.draftTokens).toEqual([
      knowledgeBaseToken(knowledgeBaseOne),
      cachedFileToken,
      pdfSkillToken
    ])

    view.rerender(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-2"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    await waitFor(() => expect(mocks.surfaceProps?.text).toBe('session two draft'))
    expect(mocks.selectedKnowledgeBases).toEqual([])
    expect(mocks.files).toEqual([])
    expect(cacheService.get('agent.composer_draft.session_session-1')).toMatchObject({
      text: 'session one draft',
      tokens: [knowledgeBaseToken(knowledgeBaseOne), cachedFileToken, pdfSkillToken],
      files: [file],
      knowledgeBaseIds: [knowledgeBaseOne.id],
      workspaceKey: 'workspace-1\0/workspace',
      agentId: 'agent-1'
    })
    view.rerender(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    await waitFor(() => expect(mocks.surfaceProps?.text).toBe('session one draft'))
    await waitFor(() => expect(mocks.selectedKnowledgeBases).toEqual([knowledgeBaseOne]))
    expect(mocks.files).toEqual([file])
    expect(mocks.surfaceProps?.draftTokens).toEqual([
      knowledgeBaseToken(knowledgeBaseOne),
      cachedFileToken,
      pdfSkillToken
    ])
  })

  it('removes selected skill state when the skill token is deleted', async () => {
    mocks.availableSkills = [pdfSkill]

    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    const inputAdapter = {
      getText: vi.fn(() => ''),
      insertText: vi.fn(),
      insertToken: vi.fn(),
      deleteTriggerRange: vi.fn(),
      focus: vi.fn()
    }
    const skillItem = getAgentSkillsPanelItems()[0]
    skillItem?.action?.({
      context: {} as any,
      action: 'enter',
      item: skillItem,
      inputAdapter
    })

    await waitFor(() => {
      expect(mocks.surfaceProps?.tokens).toContainEqual(pdfSkillToken)
    })

    act(() => {
      mocks.surfaceProps?.onTokensChange([])
    })

    await waitFor(() => {
      expect(mocks.surfaceProps?.tokens).not.toContainEqual(pdfSkillToken)
    })
  })

  it('restores selected skill state when pasted marker inserts a skill token', async () => {
    mocks.availableSkills = [pdfSkill]

    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    act(() => {
      mocks.surfaceProps?.onTokensChange([
        {
          id: 'skill:pdf',
          kind: 'skill',
          label: 'pdf',
          promptText: 'Use the pdf skill.',
          index: 0,
          textOffset: 0
        }
      ])
    })

    await waitFor(() => {
      expect(mocks.surfaceProps?.tokens).toContainEqual(pdfSkillToken)
    })
  })

  it('resolves slash skill markers by filename', async () => {
    mocks.availableSkills = [reviewSkill]

    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    expect(mocks.surfaceProps?.resolveSkillMarker?.('Review (fast)')).toBeNull()
    expect(mocks.surfaceProps?.resolveSkillMarker?.('review-fast')).toEqual({
      id: 'skill:review-fast',
      kind: 'skill',
      label: 'Review (fast)',
      description: 'Review changed files',
      promptText: 'Use the review-fast skill.',
      payload: reviewSkill
    })
  })

  it('keeps skill tokens when a file token is removed from the draft', async () => {
    mocks.availableSkills = [pdfSkill]
    mocks.files = [file]

    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    const inputAdapter = {
      getText: vi.fn(() => ''),
      insertText: vi.fn(),
      insertToken: vi.fn(),
      deleteTriggerRange: vi.fn(),
      focus: vi.fn()
    }
    const skillItem = getAgentSkillsPanelItems()[0]
    skillItem?.action?.({
      context: {} as any,
      action: 'enter',
      item: skillItem,
      inputAdapter
    })

    await waitFor(() => {
      expect(mocks.surfaceProps?.tokens).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: 'file:source-file-1', kind: 'file' }), pdfSkillToken])
      )
    })

    act(() => {
      mocks.surfaceProps?.onTokensChange([
        {
          ...pdfSkillToken,
          index: 0,
          textOffset: 0
        }
      ])
    })

    await waitFor(() => {
      expect(mocks.surfaceProps?.tokens).toContainEqual(pdfSkillToken)
    })
    // File-token prune/dedup now lives in attachmentTool (see attachmentTool.test); this test
    // only asserts the agent-owned skill reconcile keeps the skill when a file token is removed.
  })

  it('sends a draft that only contains a skill token', async () => {
    mocks.draftText = 'Use the pdf skill.'
    mocks.draftTokens = [
      {
        ...pdfSkillToken,
        index: 0,
        textOffset: 0
      }
    ]

    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    fireEvent.click(screen.getByText('send'))

    await waitFor(() => expect(mocks.sendMessage).toHaveBeenCalled())
    expect(mocks.sendMessage).toHaveBeenCalledWith(
      { text: 'Use the pdf skill.' },
      {
        body: {
          agentId: 'agent-1',
          sessionId: 'session-1',
          reasoningEffort: 'default',
          serviceTier: 'standard',
          userMessageParts: [
            expect.objectContaining({
              type: 'text',
              text: 'Use the pdf skill.',
              providerMetadata: {
                cherry: {
                  composer: {
                    version: 1,
                    tokens: [
                      {
                        id: 'skill:pdf',
                        kind: 'skill',
                        label: 'pdf',
                        description: 'Read and analyze PDFs',
                        index: 0,
                        textOffset: 0,
                        promptText: 'Use the pdf skill.'
                      }
                    ]
                  }
                }
              }
            })
          ]
        }
      }
    )
  })

  it('sends workspace resource file references with their original workspace path', async () => {
    const workspaceFile = {
      id: 'workspace-file-1',
      fileTokenSourceId: 'source-workspace-file-1',
      name: 'notes.md',
      origin_name: 'notes.md',
      path: '/workspace/docs/notes.md'
    } as FileMetadata
    mocks.files = [workspaceFile]
    mocks.draftTokens = [
      {
        id: `file:${workspaceFile.fileTokenSourceId}`,
        kind: 'file',
        label: workspaceFile.name,
        payload: workspaceFile,
        index: 0,
        textOffset: mocks.draftText.length
      }
    ]
    mocks.createInternalEntry.mockRejectedValueOnce(new Error('workspace resources should not be internalized'))

    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    fireEvent.click(screen.getByText('send'))

    await waitFor(() => expect(mocks.sendMessage).toHaveBeenCalled())
    expect(mocks.createInternalEntry).not.toHaveBeenCalled()
    expect(mocks.ipcApiRequest).toHaveBeenCalledWith('file.batch_get_metadata', {
      items: [{ key: '/workspace/docs/notes.md', handle: { kind: 'path', path: '/workspace/docs/notes.md' } }]
    })
    expect(mocks.sendMessage).toHaveBeenCalledWith(
      { text: 'hello' },
      {
        body: {
          agentId: 'agent-1',
          sessionId: 'session-1',
          reasoningEffort: 'default',
          serviceTier: 'standard',
          userMessageParts: expect.arrayContaining([
            expect.objectContaining({
              type: 'text',
              text: 'hello'
            }),
            {
              type: 'file',
              url: 'file:///workspace/docs/notes.md',
              mediaType: 'text/markdown',
              filename: 'notes.md',
              providerMetadata: {
                cherry: {
                  fileTokenSourceId: 'source-workspace-file-1',
                  originalPath: '/workspace/docs/notes.md'
                }
              }
            }
          ])
        }
      }
    )
  })

  it('batches workspace attachment metadata while preserving attachment order', async () => {
    const workspaceFileA = {
      id: 'workspace-file-1',
      fileTokenSourceId: 'source-workspace-file-1',
      name: 'alpha.md',
      origin_name: 'alpha.md',
      path: '/workspace/docs/alpha.md'
    } as FileMetadata
    const localFile = {
      id: 'local-file-1',
      fileTokenSourceId: 'source-local-file-1',
      name: 'local.md',
      origin_name: 'local.md',
      path: '/tmp/local.md'
    } as FileMetadata
    const workspaceFileB = {
      id: 'workspace-file-2',
      fileTokenSourceId: 'source-workspace-file-2',
      name: 'beta.md',
      origin_name: 'beta.md',
      path: '/workspace/docs/beta.md'
    } as FileMetadata
    mocks.files = [workspaceFileA, localFile, workspaceFileB]
    mocks.draftTokens = [workspaceFileA, localFile, workspaceFileB].map((attachedFile, index) => ({
      id: `file:${attachedFile.fileTokenSourceId}`,
      kind: 'file',
      label: attachedFile.name,
      payload: attachedFile,
      index,
      textOffset: mocks.draftText.length
    }))

    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    fireEvent.click(screen.getByText('send'))

    await waitFor(() => expect(mocks.sendMessage).toHaveBeenCalled())
    expect(mocks.ipcApiRequest.mock.calls.filter(([route]) => route === 'file.batch_get_metadata')).toHaveLength(1)
    expect(mocks.ipcApiRequest).toHaveBeenCalledWith('file.batch_get_metadata', {
      items: [
        { key: '/workspace/docs/alpha.md', handle: { kind: 'path', path: '/workspace/docs/alpha.md' } },
        { key: '/workspace/docs/beta.md', handle: { kind: 'path', path: '/workspace/docs/beta.md' } }
      ]
    })
    expect(mocks.createInternalEntry).toHaveBeenCalledTimes(1)
    expect(mocks.createInternalEntry).toHaveBeenCalledWith({
      source: 'path',
      path: '/tmp/local.md',
      cleanupPolicy: 'delete_when_unreferenced'
    })

    const userMessageParts = mocks.sendMessage.mock.calls[0]?.[1]?.body?.userMessageParts
    expect(userMessageParts?.map((part) => part.type)).toEqual(['text', 'file', 'file', 'file'])
    expect(userMessageParts?.slice(1).map((part) => (part as FileUIPart).filename)).toEqual([
      'alpha.md',
      'local.md',
      'beta.md'
    ])
    expect(userMessageParts?.slice(1).map((part) => (part as FileUIPart).url)).toEqual([
      'file:///workspace/docs/alpha.md',
      'file:///p/fe-1.png',
      'file:///workspace/docs/beta.md'
    ])
  })

  it('sends Windows drive-slash workspace resource file references without internalizing them', async () => {
    mocks.sessionWorkspacePath = 'C:\\workspace'
    const workspaceFile = {
      id: 'workspace-file-1',
      fileTokenSourceId: 'source-workspace-file-1',
      name: 'notes.md',
      origin_name: 'notes.md',
      path: 'C:/workspace/docs/notes.md'
    } as FileMetadata
    mocks.files = [workspaceFile]
    mocks.draftTokens = [
      {
        id: `file:${workspaceFile.fileTokenSourceId}`,
        kind: 'file',
        label: workspaceFile.name,
        payload: workspaceFile,
        index: 0,
        textOffset: mocks.draftText.length
      }
    ]
    mocks.createInternalEntry.mockRejectedValueOnce(new Error('workspace resources should not be internalized'))

    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    fireEvent.click(screen.getByText('send'))

    await waitFor(() => expect(mocks.sendMessage).toHaveBeenCalled())
    expect(mocks.createInternalEntry).not.toHaveBeenCalled()
    expect(mocks.ipcApiRequest).toHaveBeenCalledWith('file.batch_get_metadata', {
      items: [{ key: 'C:\\workspace\\docs\\notes.md', handle: { kind: 'path', path: 'C:\\workspace\\docs\\notes.md' } }]
    })
    expect(mocks.sendMessage).toHaveBeenCalledWith(
      { text: 'hello' },
      {
        body: {
          agentId: 'agent-1',
          sessionId: 'session-1',
          reasoningEffort: 'default',
          serviceTier: 'standard',
          userMessageParts: expect.arrayContaining([
            expect.objectContaining({
              type: 'text',
              text: 'hello'
            }),
            {
              type: 'file',
              url: 'file:///C:/workspace/docs/notes.md',
              mediaType: 'text/markdown',
              filename: 'notes.md',
              providerMetadata: {
                cherry: {
                  fileTokenSourceId: 'source-workspace-file-1',
                  originalPath: 'C:/workspace/docs/notes.md'
                }
              }
            }
          ])
        }
      }
    )
  })

  it('fails the send when a workspace reference is missing from the batch metadata lookup', async () => {
    const workspaceFile = {
      id: 'workspace-file-1',
      fileTokenSourceId: 'source-workspace-file-1',
      name: 'notes.md',
      origin_name: 'notes.md',
      path: '/workspace/docs/notes.md'
    } as FileMetadata
    mocks.files = [workspaceFile]
    mocks.draftTokens = [
      {
        id: `file:${workspaceFile.fileTokenSourceId}`,
        kind: 'file',
        label: workspaceFile.name,
        payload: workspaceFile,
        index: 0,
        textOffset: mocks.draftText.length
      }
    ]
    mocks.ipcApiRequest.mockResolvedValue({})

    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    fireEvent.click(screen.getByText('send'))

    await waitFor(() =>
      expect(toast.errorFromException).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'Agent workspace reference is not a file: /workspace/docs/notes.md' })
      )
    )
    expect(mocks.sendMessage).not.toHaveBeenCalled()
  })

  it('bridges file tokens into the existing agent session message text protocol', async () => {
    mocks.files = [file]
    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )
    act(() => mocks.surfaceProps?.onTextChange('hello'))
    act(() =>
      mocks.surfaceProps?.onTokensChange([
        {
          id: 'file:source-file-1',
          kind: 'file',
          label: 'notes.md',
          payload: file,
          index: 0,
          textOffset: 5
        }
      ])
    )

    fireEvent.click(screen.getByText('send'))

    // The FileEntry is created at send time: the file part carries both file identities,
    // a file:// URL, and a real MIME instead of the raw path / literal extension.
    await waitFor(() => expect(mocks.sendMessage).toHaveBeenCalled())
    expect(mocks.createInternalEntry).toHaveBeenCalledWith({
      source: 'path',
      path: '/tmp/notes.md',
      cleanupPolicy: 'delete_when_unreferenced'
    })
    expect(mocks.sendMessage).toHaveBeenCalledWith(
      { text: 'hello' },
      {
        body: {
          agentId: 'agent-1',
          sessionId: 'session-1',
          reasoningEffort: 'default',
          serviceTier: 'standard',
          userMessageParts: [
            {
              type: 'text',
              text: 'hello',
              providerMetadata: {
                cherry: {
                  composer: {
                    version: 1,
                    tokens: [
                      {
                        id: 'file:source-file-1',
                        kind: 'file',
                        label: 'notes.md',
                        index: 0,
                        textOffset: 5,
                        payload: { name: 'notes.md', origin_name: 'notes.md' }
                      }
                    ]
                  }
                }
              }
            },
            {
              type: 'file',
              url: 'file:///p/fe-1.png',
              mediaType: 'text/markdown',
              filename: 'notes.md',
              providerMetadata: {
                cherry: {
                  fileEntryId: 'fe-1',
                  fileTokenSourceId: 'source-file-1',
                  originalPath: '/tmp/notes.md'
                }
              }
            }
          ]
        }
      }
    )
    expect(mocks.setFiles).toHaveBeenLastCalledWith([])
  })

  it('does not send while only some attached file tokens are reflected in the editor', async () => {
    const secondFile = {
      id: 'file-2',
      fileTokenSourceId: 'source-file-2',
      name: 'summary.md',
      origin_name: 'summary.md',
      path: '/tmp/summary.md'
    } as FileMetadata
    mocks.files = [file, secondFile]
    mocks.draftTokens = [
      {
        id: `file:${file.fileTokenSourceId}`,
        kind: 'file',
        label: file.name,
        payload: file,
        index: 0,
        textOffset: mocks.draftText.length
      }
    ]

    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    await act(async () => {
      fireEvent.click(screen.getByText('send'))
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    expect(mocks.sendMessage).not.toHaveBeenCalled()
    expect(mocks.setFiles).not.toHaveBeenCalledWith([])
    expect(mocks.files).toEqual([file, secondFile])
  })

  it('blocks sends while the parent session is switching', () => {
    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
        sendDisabled
      />
    )

    expect(mocks.surfaceProps?.sendDisabled).toBe(true)
    expect(mocks.surfaceProps?.sendBlockedReason).toBe('common.loading')

    fireEvent.click(screen.getByText('send'))

    expect(mocks.sendMessage).not.toHaveBeenCalled()
  })

  it('calls the active stream stop handler when paused', () => {
    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming
      />
    )

    fireEvent.click(screen.getByText('pause'))

    expect(mocks.stop).toHaveBeenCalledTimes(1)
  })

  it.each(['claude-code', 'local'] as const)('queues a follow-up in a busy %s session', async (type) => {
    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming
        resolvedAgent={{
          ...createControlledAgent(),
          type,
          localRuntime:
            type === 'local'
              ? { providerId: 'claude', presetId: 'claude', enabled: true, args: [], env: {} }
              : undefined
        }}
      />
    )

    fireEvent.click(screen.getByText('send'))

    expect(mocks.sendMessage).not.toHaveBeenCalled()
    await waitFor(() => expect(getQueueDock()).toBeTruthy())
  })

  // A dock item lives in window memory; Durable must receive the follow-up so it survives a crash.
  it.each([
    { steer: false, followUp: true },
    { steer: true, followUp: undefined }
  ])('sends a busy Pi Durable message at once (steer: $steer)', async ({ steer, followUp }) => {
    MockUseCacheUtils.setSharedCacheValue('agent.session.runtime_controls.session-1', {
      generation: 'generation-1',
      compact: false,
      compactionSummary: 'available',
      promptSuggestion: { source: 'sdk' },
      durableFollowUp: true
    })
    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming
        resolvedAgent={{ ...createControlledAgent(), type: 'pi-durable' }}
      />
    )

    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text: 'hello', tokens: [] }, { steer })
    })

    expect(getQueueDock()).toBeFalsy()
    expect(mocks.sendMessage).toHaveBeenCalledTimes(1)
    expect(mocks.sendMessage.mock.calls[0][1].body.followUp).toBe(followUp)
  })

  it('sends a follow-up immediately while background tasks remain after the foreground stream ends', async () => {
    MockUseCacheUtils.setSharedCacheValue('agent.session.background_tasks.session-1', [
      { id: 'subagent-1', type: 'subagent', description: 'Audit the codebase' },
      { id: 'shell-1', type: 'local_bash', description: 'sleep 300' }
    ])

    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    fireEvent.click(screen.getByText('send'))

    await waitFor(() => expect(mocks.sendMessage).toHaveBeenCalledTimes(1))
    expect(getQueueDock()).toBeFalsy()
  })

  it('atomically restores same-text queued tokens from a history preview without caching the queued draft', async () => {
    seedInputHistory(['queued agent draft'])
    mocks.availableSkills = [pdfSkill]
    mocks.files = [file]
    mocks.getDraft.mockImplementation(() => ({
      text: mocks.surfaceProps?.text ?? '',
      tokens: mocks.surfaceProps?.draftTokens?.map((token) => ({ ...token, index: 0, textOffset: 0 })) ?? []
    }))

    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming
      />
    )

    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({
        text: 'queued agent draft',
        tokens: [
          {
            ...pdfSkillToken,
            index: 0,
            textOffset: 0
          },
          {
            id: 'quote:queued-agent',
            kind: 'quote',
            label: 'Queued quote',
            promptText: 'quoted agent context',
            index: 1,
            textOffset: 0
          },
          {
            id: `file:${file.fileTokenSourceId}`,
            kind: 'file',
            label: file.name,
            payload: file,
            index: 2,
            textOffset: 0
          }
        ]
      })
    })

    act(() => {
      expect(mocks.surfaceProps?.onInputHistoryNavigate?.('up')).toBe(true)
    })
    await waitFor(() => expect(mocks.surfaceProps?.text).toBe('queued agent draft'))

    const dock = getQueueDock()
    const itemId = dock.props.items[0].id
    await act(async () => {
      await dock.props.onEdit(itemId)
    })
    await waitFor(() => expect(mocks.surfaceProps?.text).toBe('queued agent draft'))
    await waitFor(() =>
      expect(getQueueDock()?.props.items).toEqual([expect.objectContaining({ id: itemId, editing: true })])
    )
    expect(mocks.files).toEqual([file])
    expect(mocks.replaceDraft).toHaveBeenLastCalledWith(
      expect.objectContaining({
        text: 'queued agent draft',
        tokens: expect.arrayContaining([
          expect.objectContaining({ id: 'skill:pdf', kind: 'skill' }),
          expect.objectContaining({ id: 'quote:queued-agent', kind: 'quote' }),
          expect.objectContaining({ id: `file:${file.fileTokenSourceId}`, kind: 'file' })
        ])
      })
    )
    expect(mocks.surfaceProps?.draftTokens).toEqual([
      expect.objectContaining({ id: 'skill:pdf', kind: 'skill' }),
      expect.objectContaining({ id: 'quote:queued-agent', kind: 'quote' }),
      expect.objectContaining({ id: `file:${file.fileTokenSourceId}`, kind: 'file' })
    ])
    expect(cacheService.set).not.toHaveBeenCalledWith(
      'agent.composer_draft.session_session-1',
      expect.objectContaining({ text: 'queued agent draft' }),
      undefined
    )

    act(() => {
      expect(mocks.surfaceProps?.onInputHistoryNavigate?.('down')).toBe(false)
    })
    expect(mocks.surfaceProps?.text).toBe('queued agent draft')

    act(() => {
      expect(mocks.surfaceProps?.onInputHistoryNavigate?.('up')).toBe(true)
    })
    await waitFor(() => expect(mocks.surfaceProps?.text).toBe('queued agent draft'))
    act(() => {
      expect(mocks.surfaceProps?.onInputHistoryNavigate?.('down')).toBe(true)
    })
    await waitFor(() => expect(mocks.surfaceProps?.text).toBe('queued agent draft'))
    expect(mocks.files).toEqual([file])
  })

  it('isolates input history and files when the session changes', async () => {
    seedInputHistory(['history entry'])
    mocks.files = [file]
    mocks.getDraft.mockReturnValue({ text: 'session one draft', tokens: [] })
    const view = render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    act(() => {
      expect(mocks.surfaceProps?.onInputHistoryNavigate?.('up')).toBe(true)
    })
    await waitFor(() => expect(mocks.surfaceProps?.text).toBe('history entry'))
    expect(mocks.files).toEqual([])

    view.rerender(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-2"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    act(() => {
      expect(mocks.surfaceProps?.onInputHistoryNavigate?.('down')).toBe(false)
    })
    expect(mocks.files).toEqual([])
  })

  it('keeps a steered follow-up paused in the main-owned dock when its manual send fails', async () => {
    mocks.draftText = 'queued message'
    followupQueue.setDispatcher(() => false)

    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming
      />
    )

    fireEvent.click(screen.getByText('send'))
    await waitFor(() => expect(getQueueDock()).toBeTruthy())
    const itemId = getQueueDock().props.items[0].id

    await act(async () => {
      await getQueueDock().props.onSteer(itemId)
    })

    const snapshot = followupQueue.snapshot('agent-session:session-1')
    expect(snapshot?.items.map((entry) => entry.id)).toContain(itemId)
    expect(snapshot?.paused).toBe(true)
    expect(mocks.sendMessage).not.toHaveBeenCalled()
    expect(MockUseCacheUtils.getPersistCacheValue('ui.composer.input_history')).toEqual([])
  })

  it('keeps the current draft, files, and skill tokens untouched when Main blocks a new agent message', async () => {
    mocks.availableSkills = [pdfSkill]
    mocks.draftText = 'draft message'
    const skillToken = {
      ...pdfSkillToken,
      index: 0,
      textOffset: 0
    }
    const fileToken = {
      id: `file:${file.fileTokenSourceId}`,
      kind: 'file',
      label: file.name,
      payload: file,
      index: 1,
      textOffset: mocks.draftText.length
    } as ComposerSerializedToken
    mocks.draftTokens = [skillToken, fileToken]
    mocks.files = [file]
    const pendingSend = createDeferred<boolean>()
    mocks.sendMessage.mockReturnValueOnce(pendingSend.promise)

    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    act(() => {
      mocks.surfaceProps?.onDraftChange?.({ text: 'draft message', tokens: mocks.draftTokens ?? [] })
      mocks.surfaceProps?.onTokensChange(mocks.draftTokens ?? [])
    })

    await waitFor(() => {
      expect(mocks.surfaceProps?.text).toBe('draft message')
      expect(mocks.surfaceProps?.draftTokens).toEqual([skillToken, fileToken])
    })

    fireEvent.click(screen.getByText('send'))

    await waitFor(() => expect(mocks.sendMessage).toHaveBeenCalled())
    expect(mocks.surfaceProps?.text).toBe('draft message')
    expect(mocks.surfaceProps?.draftTokens).toEqual([skillToken, fileToken])
    expect(mocks.surfaceProps?.editable).toBe(false)
    expect(mocks.surfaceProps?.sendDisabled).toBe(true)
    expect(mocks.setFiles).not.toHaveBeenCalledWith([])

    fireEvent.click(screen.getByText('send'))
    expect(mocks.sendMessage).toHaveBeenCalledTimes(1)

    await act(async () => {
      pendingSend.resolve(false)
    })

    await waitFor(() => expect(mocks.surfaceProps?.editable).toBe(true))
    expect(cacheService.set).toHaveBeenLastCalledWith(
      'agent.composer_draft.session_session-1',
      {
        text: 'draft message',
        tokens: [skillToken, fileToken],
        files: [file],
        knowledgeBaseIds: [],
        workspaceKey: 'workspace-1\0/workspace',
        agentId: 'agent-1'
      },
      undefined
    )
    expect(toast.errorFromException).not.toHaveBeenCalled()
  })

  it('inserts quoted selected text as a quote token from the main-window quote IPC', async () => {
    vi.mocked(cacheService.get).mockReturnValue({
      text: 'Existing draft',
      tokens: [],
      files: [],
      knowledgeBaseIds: [],
      workspaceKey: 'workspace-1\0/workspace',
      agentId: 'agent-1'
    })

    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    await waitFor(() => {
      expect(mocks.ipcOn).toHaveBeenCalledWith('window.quote_received', expect.any(Function))
    })

    act(() => {
      mocks.ipcListeners.get('window.quote_received')?.('Selected message text')
    })

    expect(mocks.insertToken).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'quote',
        label: 'selection.action.builtin.quote',
        description: 'Selected message text',
        promptText: '<blockquote>\n\nSelected message text\n</blockquote>'
      })
    )
    expect(mocks.toggleExpanded).not.toHaveBeenCalled()
    expect(mocks.surfaceProps?.text).toBe('Existing draft')
  })

  it('keeps the composer selection after inserting an annotation token', async () => {
    const token = {
      id: 'webview-annotation:annotation-1',
      kind: 'webviewAnnotation' as const,
      label: 'Fix the button',
      promptText: 'Review the selected element.'
    }
    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )
    mocks.insertToken.mockClear()
    mocks.surfaceFocus.mockClear()

    await act(async () => {
      await EventEmitter.emit(EVENT_NAMES.INSERT_AGENT_COMPOSER_TOKEN, {
        topicId: 'agent-session:session-1',
        token
      })
    })

    expect(mocks.insertToken).toHaveBeenCalledWith(token)
    expect(mocks.surfaceFocus).not.toHaveBeenCalled()
  })

  // Durable withdrew this message at Stop: resending must deliver it as it was, editing must not erase a draft.
  it('keeps attachments when resending or editing a message that Stop withdrew before sending', async () => {
    mocks.useRealToolState = true
    const file: FileUIPart = {
      type: 'file',
      filename: 'report.pdf',
      mediaType: 'application/pdf',
      url: 'file:///managed/entry.pdf',
      providerMetadata: { cherry: { fileEntryId: 'entry', fileTokenSourceId: 'report' } }
    }
    const parts = [{ type: 'text' as const, text: 'Queued question' }, file]
    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )
    const restore = (send: boolean) =>
      act(async () => {
        await EventEmitter.emit(EVENT_NAMES.RESTORE_AGENT_COMPOSER_MESSAGE, {
          topicId: 'agent-session:session-1',
          messageId: 'unsent-1',
          parts,
          send
        })
      })

    await restore(true)
    expect(mocks.sendMessage).toHaveBeenCalledTimes(1)
    expect(mocks.sendMessage.mock.calls[0][1].body.userMessageParts).toEqual(parts)

    mocks.getDraft.mockReturnValue({ text: 'Draft in progress', tokens: [] })
    await restore(false)
    expect(mocks.replaceDraft).not.toHaveBeenCalled()
    expect(toast.warning).toHaveBeenCalledWith('agent.unsent_message.input_not_empty')

    mocks.getDraft.mockReturnValue({ text: '', tokens: [] })
    await restore(false)
    expect(mocks.surfaceProps?.text).toBe('Queued question')
    expect(cacheService.get('agent.composer_draft.session_session-1')?.text).toBe('Queued question')
    expect(mocks.sendMessage).toHaveBeenCalledTimes(1)

    act(() => mocks.surfaceProps?.onTextChange('Updated question'))
    const { text, tokens, onSendDraft } = mocks.surfaceProps!
    await act(async () => {
      await onSendDraft({ text, tokens: tokens.map((token, index) => ({ ...token, index, textOffset: text.length })) })
    })
    expect(mocks.sendMessage).toHaveBeenCalledTimes(2)
    expect(mocks.sendMessage.mock.calls[1][1].body.userMessageParts).toEqual([
      expect.objectContaining({ text: 'Updated question' }),
      file
    ])
  })

  it('captures generated text once into an immutable draft attachment and refuses another conversation', async () => {
    const { unmount } = render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )
    const failed = async () => {
      throw new Error('capture failed')
    }
    for (let i = 0; i < 128; i++) {
      expect(
        await attachGeneratedText({
          intentId: String(i),
          topicId: 'agent-session:session-1',
          name: 'output.txt',
          capture: failed
        })
      ).toEqual({ kind: 'failed' })
    }
    let text = 'original output'
    const capture = vi.fn(async () => text)
    expect(
      await attachGeneratedText({ intentId: 'other', topicId: 'agent-session:other', name: 'output.txt', capture })
    ).toEqual({ kind: 'unavailable' })
    expect(capture).not.toHaveBeenCalled()
    let result
    await act(async () => {
      result = await attachGeneratedText({
        intentId: 'capture',
        topicId: 'agent-session:session-1',
        name: 'output.txt',
        capture
      })
    })
    expect(result).toMatchObject({ kind: 'attached' })
    text = 'replaced output'
    await act(async () => {
      await attachGeneratedText({
        intentId: 'capture',
        topicId: 'agent-session:session-1',
        name: 'output.txt',
        capture
      })
    })
    expect(mocks.files).toHaveLength(1)
    const attachment = mocks.files[0]
    if (!('blob' in attachment) || !(attachment.blob instanceof Blob)) throw new Error('Missing captured text')
    const capturedBlob = attachment.blob
    const captured = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(String(reader.result))
      reader.onerror = () => reject(reader.error)
      reader.readAsText(capturedBlob)
    })
    expect(captured).toBe('original output')
    expect(mocks.sendMessage).not.toHaveBeenCalled()
    unmount()
  })

  it('stores terminal output with its chip before another edit or an immediate close', async () => {
    const view = render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )
    // The editor publishes the inserted token synchronously, before the tools render the new file.
    mocks.insertToken.mockImplementationOnce((token) => {
      mocks.surfaceProps?.onDraftChange?.({ text: '', tokens: [{ ...token, index: 0, textOffset: 0 }] })
    })
    await act(async () => {
      await attachGeneratedText({
        intentId: 'terminal',
        topicId: 'agent-session:session-1',
        name: 'output.txt',
        capture: async () => 'terminal output'
      })
    })
    view.unmount()
    const saved = cacheService.get('agent.composer_draft.session_session-1')
    expect(saved?.files).toMatchObject([{ origin_name: 'output.txt', blob: { size: 15 } }])
    expect(saved?.tokens).toMatchObject([{ id: `file:${saved?.files[0].fileTokenSourceId}` }])
  })

  it('cancels an unfinished generated attachment when its Composer disappears', async () => {
    const { unmount } = render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )
    const pending = Promise.withResolvers<string>()
    const result = attachGeneratedText({
      intentId: 'late',
      topicId: 'agent-session:session-1',
      name: 'output.txt',
      capture: () => pending.promise
    })
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    unmount()
    expect(await result).toEqual({ kind: 'cancelled' })
    pending.resolve('late output')
    await Promise.resolve()
    expect(mocks.files).toEqual([])
  })

  it('attaches a file or folder from the file pane once, and only in its own session', async () => {
    const composer = () => (
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )
    const { rerender } = render(composer())
    mocks.insertToken.mockClear()
    const attach = (payload: { topicId: string; path: string; kind: 'file' | 'directory'; name?: string }) =>
      act(async () => {
        await EventEmitter.emit(EVENT_NAMES.ATTACH_AGENT_COMPOSER_PATH, payload)
      })

    await attach({ topicId: 'agent-session:other-session', path: '/ws/a.ts', kind: 'file' })
    expect(mocks.files).toEqual([])

    await attach({ topicId: 'agent-session:session-1', path: '/ws/a.ts', kind: 'file' })
    // The mocked file store does not re-render; the real one does after each attachment.
    rerender(composer())
    await attach({ topicId: 'agent-session:session-1', path: '/ws/a.ts', kind: 'file' })
    expect(mocks.files).toEqual([expect.objectContaining({ path: '/ws/a.ts' })])
    expect(mocks.insertToken).toHaveBeenCalledTimes(1)

    await attach({ topicId: 'agent-session:session-1', path: '/ws/src', kind: 'directory' })
    expect(mocks.insertToken).toHaveBeenLastCalledWith(
      expect.objectContaining({ kind: 'folder', promptText: '/ws/src' })
    )
    expect(mocks.files).toHaveLength(1)

    // An attachment's managed copy is labelled with the name the user sent.
    await attach({ topicId: 'agent-session:session-1', path: '/managed/entry-1.md', kind: 'file', name: 'report.md' })
    expect(mocks.files.at(-1)).toMatchObject({ path: '/managed/entry-1.md', origin_name: 'report.md' })
    expect(mocks.insertToken).toHaveBeenLastCalledWith(expect.objectContaining({ label: 'report.md' }))

    // A folder already in the draft, e.g. from an @-mention, is not attached again.
    mocks.insertToken.mockClear()
    mocks.getDraft.mockReturnValue({
      text: '',
      tokens: [{ id: 'folder-token:1', kind: 'folder', label: 'src', promptText: '/ws/src/' }]
    })
    await attach({ topicId: 'agent-session:session-1', path: '/ws/src', kind: 'directory' })
    expect(mocks.insertToken).not.toHaveBeenCalled()
  })

  it('opens the agent edit dialog for a session with history', async () => {
    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    fireEvent.click(screen.getByText('Agent').closest('button')!)

    const dialog = await screen.findByTestId('resource-edit-dialog-host')
    expect(dialog).toHaveAttribute('data-kind', 'agent')
    expect(dialog).toHaveAttribute('data-id', 'agent-1')
    expect(mocks.updateSession).not.toHaveBeenCalled()
  })

  it('uses the agent selector for an empty session and updates the session agent', () => {
    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        canChangeAgent
        isStreaming={false}
      />
    )

    fireEvent.click(screen.getByText('select agent 2'))

    expect(mocks.reassignSessionAgent).toHaveBeenCalledWith('session-1', 'agent-2')
  })

  it('preserves the session draft across an agent switch and revalidates skills against the new agent', async () => {
    const staleSkill = { name: 'stale', filename: 'stale' } satisfies LocalSkill
    const staleSkillPrompt = 'Use the stale skill.'
    const cachedPdfSkillToken = { ...pdfSkillToken, index: 0, textOffset: 0 }
    const cachedStaleSkillToken = {
      id: 'skill:stale',
      kind: 'skill' as const,
      label: staleSkill.name,
      promptText: staleSkillPrompt,
      payload: staleSkill,
      index: 1,
      textOffset: pdfSkillToken.promptText.length + 1
    }
    const cachedFileToken = {
      id: `file:${file.fileTokenSourceId}`,
      kind: 'file' as const,
      label: file.name,
      payload: file,
      index: 2,
      textOffset: 0
    }
    const draftText = `${pdfSkillToken.promptText} ${staleSkillPrompt} draft for agent one`
    const drafts = new Map<string, unknown>([
      [
        'agent.composer_draft.session_session-1',
        {
          text: draftText,
          tokens: [cachedPdfSkillToken, cachedStaleSkillToken, cachedFileToken],
          files: [file],
          knowledgeBaseIds: [],
          workspaceKey: 'workspace-1\0/workspace',
          agentId: 'agent-1'
        }
      ]
    ])
    vi.mocked(cacheService.get).mockImplementation((key: string) => drafts.get(key))
    vi.mocked(cacheService.set).mockImplementation((key: string, value: unknown) => {
      drafts.set(key, value)
    })
    mocks.availableSkills = [pdfSkill, staleSkill]

    const { rerender } = render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        canChangeAgent
        isStreaming={false}
      />
    )

    expect(mocks.surfaceProps?.text).toBe(draftText)
    expect(mocks.surfaceProps?.tokens).toContainEqual(pdfSkillToken)

    fireEvent.click(screen.getByText('select agent 2'))
    await waitFor(() => {
      expect(mocks.reassignSessionAgent).toHaveBeenCalledWith('session-1', 'agent-2')
    })

    // Agent 2 only enables pdfSkill; staleSkill must be removed after Agent 2's skills load.
    mocks.availableSkills = [pdfSkill]
    mocks.availableSkillsLoading = true
    rerender(
      <AgentComposer
        agentId="agent-2"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        canChangeAgent
        isStreaming={false}
      />
    )

    expect(mocks.surfaceProps?.text).toBe(draftText)
    expect(mocks.files).toEqual([file])

    mocks.availableSkillsLoading = false
    rerender(
      <AgentComposer
        agentId="agent-2"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        canChangeAgent
        isStreaming={false}
      />
    )

    await waitFor(() => {
      expect(mocks.surfaceProps?.text).toBe(`${pdfSkillToken.promptText} draft for agent one`)
    })
    expect(mocks.files).toEqual([file])
    expect(mocks.surfaceProps?.tokens).toContainEqual(expect.objectContaining({ id: 'skill:pdf' }))
    expect(mocks.surfaceProps?.tokens).not.toContainEqual(expect.objectContaining({ id: 'skill:stale' }))
  })

  it('carries an edited launch draft across an agent switch instead of re-seeding the template', () => {
    const defaultProps = {
      agentId: 'agent-1',
      sessionId: 'feedback-session',
      sendMessage: mocks.sendMessage,
      stop: mocks.stop,
      isStreaming: false,
      launchOptions: { initialDraft: { text: 'Use the issue-reporter skill.', tokens: [] } }
    }
    const view = render(<AgentComposer {...defaultProps} />)

    expect(mocks.surfaceProps?.text).toBe('Use the issue-reporter skill.')
    act(() => {
      mocks.surfaceProps?.onTextChange('Use the issue-reporter skill. Settings is unresponsive.')
    })

    view.rerender(<AgentComposer {...defaultProps} agentId="agent-2" />)

    expect(mocks.surfaceProps?.text).toBe('Use the issue-reporter skill. Settings is unresponsive.')
  })

  it('preserves text, files, and supported Cherry resource tokens when switching to a local agent that resolves after mount', async () => {
    const knowledgePrompt =
      'The user attached knowledge base "Knowledge One" (id: kb-1). Include "kb-1" in kb_search baseIds before answering questions that may depend on this knowledge base, and cite relevant kb_search or kb_read results. Use kb_list only to browse its structure; kb_list output is not retrieved evidence.'
    const cachedSkillToken = { ...pdfSkillToken, index: 0, textOffset: 0 }
    const cachedKnowledgeToken = {
      ...knowledgeBaseToken(knowledgeBaseOne),
      promptText: knowledgePrompt,
      index: 1,
      textOffset: pdfSkillToken.promptText.length + 1
    }
    const cachedFileToken = {
      id: `file:${file.fileTokenSourceId}`,
      kind: 'file' as const,
      label: file.name,
      payload: file,
      index: 2,
      textOffset: 0
    }
    const cachedText = `${pdfSkillToken.promptText} ${knowledgePrompt} keep local text`
    const drafts = new Map<string, unknown>([
      [
        'agent.composer_draft.session_session-1',
        {
          text: cachedText,
          tokens: [cachedSkillToken, cachedKnowledgeToken, cachedFileToken],
          files: [file],
          knowledgeBaseIds: [knowledgeBaseOne.id],
          workspaceKey: 'workspace-1\0/workspace',
          agentId: 'agent-1'
        }
      ]
    ])
    vi.mocked(cacheService.get).mockImplementation((key: string) => drafts.get(key))
    vi.mocked(cacheService.set).mockImplementation((key: string, value: unknown) => {
      drafts.set(key, value)
    })
    mocks.knowledgeBases = [knowledgeBaseOne]
    mocks.availableSkills = [pdfSkill]

    const view = render(
      <AgentComposer
        agentId="agent-2"
        sessionId="session-1"
        resolvedAgent={undefined}
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    view.rerender(
      <AgentComposer
        agentId="agent-2"
        sessionId="session-1"
        resolvedAgent={{
          ...createControlledAgent(),
          id: 'agent-2',
          type: 'local'
        }}
        resolvedModel={undefined}
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    await waitFor(() => {
      expect(drafts.get('agent.composer_draft.session_session-1')).toMatchObject({
        text: cachedText,
        knowledgeBaseIds: [knowledgeBaseOne.id]
      })
    })
    expect(mocks.surfaceProps?.text).toBe(cachedText)
    expect(mocks.files).toEqual([file])
    expect(mocks.surfaceProps?.draftTokens?.map((token) => token.id)).toEqual([
      'skill:pdf',
      'knowledge:kb-1',
      `file:${file.fileTokenSourceId}`
    ])
  })

  it('restores composer focus after closing the active session agent edit dialog', async () => {
    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    fireEvent.click(screen.getByText('Agent').closest('button')!)
    await screen.findByTestId('resource-edit-dialog-host')

    fireEvent.click(screen.getByText('close edit dialog'))

    expect(mocks.inputAdapterFocus).toHaveBeenCalledTimes(1)
  })

  it('focuses only the current session composer from the focus event', async () => {
    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )
    mocks.surfaceFocus.mockClear()

    await act(async () => {
      await EventEmitter.emit(EVENT_NAMES.FOCUS_CHAT_COMPOSER, { topicId: 'agent-session:other-session' })
    })
    expect(mocks.surfaceFocus).not.toHaveBeenCalled()

    await act(async () => {
      await EventEmitter.emit(EVENT_NAMES.FOCUS_CHAT_COMPOSER, { topicId: 'agent-session:session-1' })
    })
    expect(mocks.surfaceFocus).toHaveBeenCalledTimes(1)
  })

  it('keeps missing-agent input local while selecting an agent', () => {
    const onAgentChange = vi.fn()

    render(<MissingAgentHomeComposer onAgentChange={onAgentChange} />)

    // The model selector renders inline as a disabled placeholder until an agent is picked.

    expect(mocks.surfaceProps?.sendDisabled).toBe(true)
    expect(mocks.surfaceProps?.sendBlockedReason).toBe('chat.alerts.select_agent')

    act(() => {
      mocks.surfaceProps?.onTextChange('draft before agent')
    })
    fireEvent.click(screen.getByText('select agent 2'))

    expect(cacheService.set).not.toHaveBeenCalled()
    expect(onAgentChange).toHaveBeenCalledWith('agent-2')
  })

  it('releases docked workspace changes to the provided handler', () => {
    mocks.sessionLayout = 'time'
    const onWorkspaceChange = vi.fn()

    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        onWorkspaceChange={onWorkspaceChange}
        isStreaming={false}
      />
    )

    fireEvent.click(screen.getByText('select workspace 2'))

    expect(onWorkspaceChange).toHaveBeenCalledWith('workspace-2')
  })

  it('releases draft workspace changes to the provided handler', () => {
    mocks.sessionLayout = 'time'
    const onWorkspaceChange = vi.fn()

    render(
      <AgentHomeComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        onWorkspaceChange={onWorkspaceChange}
        isStreaming={false}
      />
    )

    fireEvent.click(screen.getByText('select workspace 2'))

    expect(onWorkspaceChange).toHaveBeenCalledWith('workspace-2')
  })

  describe('queued edit switching', () => {
    async function setup(texts = ['A', 'B']) {
      mocks.getDraft.mockImplementation(() => ({ text: mocks.surfaceProps?.text ?? '', tokens: [] }))
      const send = mocks.sendMessage
      send.mockResolvedValue(undefined)
      wireFollowupQueueToAgentSend(send)
      const component = (busy = true) => (
        <AgentComposer
          agentId="agent-1"
          sessionId="session-1"
          sendMessage={send}
          stop={mocks.stop}
          isStreaming={busy}
        />
      )
      const view = render(component())
      const dock = () => getQueueDock()?.props
      for (const text of texts) {
        await act(async () => {
          await mocks.surfaceProps?.onSendDraft({ text, tokens: [] })
        })
      }
      const originals = [...dock().items]
      const edit = async (id: string) => {
        await act(async () => {
          dock().onEdit(id)
        })
      }
      return { dock, originals, edit, view, component, send }
    }

    it.each(['send', 'clear'])('keeps typing after a submitted queue edit until the next %s', async (action) => {
      const { originals, edit, dock } = await setup(['queued'])
      act(() => mocks.surfaceProps?.onTextChange('unsent'))
      await edit(originals[0].id)
      let pending!: Promise<void>
      act(() => {
        pending = Promise.resolve(mocks.surfaceProps?.onSendDraft({ text: 'queued', tokens: [] }))
      })
      act(() => mocks.surfaceProps?.onTextChange('new text'))
      await act(async () => pending)
      expect(mocks.surfaceProps?.text).toBe('new text')
      expect(cacheService.get('agent.composer_draft.session_session-1')?.text).toBe('unsent')
      if (action === 'send') {
        await act(async () => mocks.surfaceProps?.onSendDraft({ text: 'new text', tokens: [] }))
        expect(dock().items).toMatchObject([{ draft: { text: 'queued' } }, { draft: { text: 'new text' } }])
      } else {
        act(() => mocks.surfaceProps?.onTextChange(''))
        expect(dock().items).toMatchObject([{ draft: { text: 'queued' } }])
      }
      expect(mocks.surfaceProps?.text).toBe('unsent')
    })

    it('consumes only the edited row when a paused queue slash command succeeds on retry', async () => {
      const { originals, edit, dock, view, component, send } = await setup()
      await act(async () => dock().onTogglePause())
      view.rerender(component(false))
      act(() => mocks.surfaceProps?.onTextChange('unsent'))
      await edit(originals[0].id)
      const command = { text: '/context', tokens: [] }
      act(() => mocks.surfaceProps?.onTextChange(command.text))

      mocks.ipcApiRequest.mockResolvedValueOnce({ accepted: false })
      await act(async () => mocks.surfaceProps?.onSendDraft(command))
      expect(dock().items[0]).toMatchObject({ id: originals[0].id, editing: true })
      expect(mocks.surfaceProps?.text).toBe(command.text)

      mocks.ipcApiRequest.mockResolvedValueOnce({ accepted: true })
      await act(async () => mocks.surfaceProps?.onSendDraft(command))
      expect(dock().items).toEqual([originals[1]])
      expect(mocks.surfaceProps?.text).toBe('unsent')
      expect(send).not.toHaveBeenCalled()
    })

    it('submits a retained edit only once when Enter repeats before the enqueue resolves', async () => {
      const { originals, edit, dock } = await setup(['queued'])
      act(() => mocks.surfaceProps?.onTextChange('unsent'))
      await edit(originals[0].id)
      const draft = { text: 'revised', tokens: [] }
      await act(async () => {
        await Promise.all([mocks.surfaceProps?.onSendDraft(draft), mocks.surfaceProps?.onSendDraft(draft)])
      })
      expect(mocks.surfaceProps?.text).toBe('unsent')
      expect(dock().items).toMatchObject([{ draft: { text: 'revised' } }])
    })

    it('keeps a newer history preview when the previous preview finishes enqueueing', async () => {
      seedInputHistory(['first', 'second'])
      await setup(['queued'])
      act(() => mocks.surfaceProps?.onTextChange('unsent'))
      act(() => expect(mocks.surfaceProps?.onInputHistoryNavigate?.('up')).toBe(true))
      expect(mocks.surfaceProps?.text).toBe('first')
      let pending!: Promise<void>
      act(() => {
        pending = Promise.resolve(mocks.surfaceProps?.onSendDraft({ text: 'first', tokens: [] }))
      })
      act(() => expect(mocks.surfaceProps?.onInputHistoryNavigate?.('up')).toBe(true))
      await act(async () => pending)
      expect(mocks.surfaceProps?.text).toBe('second')
      expect(cacheService.get('agent.composer_draft.session_session-1')?.text).toBe('unsent')
    })

    async function prefillSuggestion() {
      await act(async () => {
        await EventEmitter.emit(EVENT_NAMES.PREFILL_COMPOSER, {
          topicId: 'agent-session:session-1',
          text: 'suggestion'
        })
      })
    }

    it.each(['ArrowDown', 'queue removal', 'prefill'])('cancels pending terminal output on %s', async (exit) => {
      seedInputHistory(['previous'])
      const { originals, edit, dock } = await setup(['queued'])
      act(() => mocks.surfaceProps?.onTextChange('unsent'))
      if (exit === 'queue removal') await edit(originals[0].id)
      else act(() => expect(mocks.surfaceProps?.onInputHistoryNavigate?.('up')).toBe(true))
      expect(mocks.surfaceProps?.text).toBe(exit === 'queue removal' ? 'queued' : 'previous')

      const pending = Promise.withResolvers<string>()
      const started = Promise.withResolvers<void>()
      const result = attachGeneratedText({
        intentId: 'terminal',
        topicId: 'agent-session:session-1',
        name: 'output.txt',
        capture: () => {
          started.resolve()
          return pending.promise
        }
      })
      await started.promise
      if (exit === 'queue removal') await act(async () => dock().onRemove(originals[0].id))
      else if (exit === 'prefill') await prefillSuggestion()
      else act(() => expect(mocks.surfaceProps?.onInputHistoryNavigate?.('down')).toBe(true))
      expect(mocks.surfaceProps?.text).toBe(exit === 'prefill' ? 'suggestion' : 'unsent')
      pending.resolve('late output')
      expect(await result).toEqual({ kind: 'cancelled' })
      expect(mocks.files).toEqual([])
    })

    it('keeps a cold knowledge handoff out of a queued edit until the ordinary draft returns', async () => {
      mocks.useRealToolState = true
      const { originals, edit, dock, view, component } = await setup(['queued'])
      await edit(originals[0].id)
      mocks.knowledgeBasesLoading = true
      act(() =>
        handOffAgentDraft('session-1', {
          text: 'Look this up',
          tokens: [knowledgeBaseToken(knowledgeBaseOne)],
          files: [],
          knowledgeBaseIds: [knowledgeBaseOne.id]
        })
      )
      mocks.knowledgeBases = [knowledgeBaseOne]
      mocks.knowledgeBasesLoading = false
      view.rerender(component())
      expect(mocks.surfaceProps?.text).toBe('queued')
      expect(mocks.surfaceProps?.tokens).toEqual([])
      await act(async () => dock().onRemove(originals[0].id))
      expect(mocks.surfaceProps?.text).toBe('Look this up')
      expect(mocks.surfaceProps?.tokens).toMatchObject([{ id: `knowledge:${knowledgeBaseOne.id}` }])
    })

    it('asks before a prefill replaces a handoff behind an empty queue edit', async () => {
      const { originals, edit, dock } = await setup(['queued'])
      await edit(originals[0].id)
      act(() => mocks.surfaceProps?.onTextChange(''))
      act(() => handOffAgentDraft('session-1', { text: 'from selection', tokens: [], files: [], knowledgeBaseIds: [] }))
      vi.mocked(popup.confirm).mockClear().mockResolvedValueOnce(false)
      await prefillSuggestion()

      expect(popup.confirm).toHaveBeenCalledOnce()
      expect(dock().items[0].editing).toBe(true)
      expect(mocks.surfaceProps?.text).toBe('')
      await act(async () => dock().onRemove(originals[0].id))
      expect(mocks.surfaceProps?.text).toBe('from selection')
    })

    it('keeps a handoff behind an empty queue edit when editing a withdrawn message', async () => {
      const { originals, edit, dock } = await setup(['queued'])
      await edit(originals[0].id)
      act(() => mocks.surfaceProps?.onTextChange(''))
      act(() => handOffAgentDraft('session-1', { text: 'from selection', tokens: [], files: [], knowledgeBaseIds: [] }))

      await act(async () => {
        await EventEmitter.emit(EVENT_NAMES.RESTORE_AGENT_COMPOSER_MESSAGE, {
          topicId: 'agent-session:session-1',
          messageId: 'unsent-1',
          parts: [{ type: 'text', text: 'withdrawn' }],
          send: false
        })
      })

      expect(cacheService.get('agent.composer_draft.session_session-1')?.text).toBe('from selection')
      expect(toast.warning).toHaveBeenCalledWith('agent.unsent_message.input_not_empty')
      expect(dock().items[0].editing).toBe(true)
      expect(mocks.surfaceProps?.text).toBe('')
      await act(async () => dock().onRemove(originals[0].id))
      expect(mocks.surfaceProps?.text).toBe('from selection')
    })

    it.each(['idle', 'rejected'])('keeps a confirmed prefill after releasing a queued edit (%s)', async (mode) => {
      const { originals, edit, dock } = await setup(['queued'])
      await edit(originals[0].id)
      expect(mocks.surfaceProps?.text).toBe('queued')
      const enqueue = Promise.withResolvers<never>()
      let pending: Promise<void> | void
      if (mode === 'rejected') {
        mocks.ipcApiRequest.mockReturnValueOnce(enqueue.promise)
        await act(async () => {
          pending = mocks.surfaceProps?.onSendDraft({ text: 'revised', tokens: [] })
        })
      }
      await prefillSuggestion()
      if (mode === 'rejected') {
        await act(async () => {
          enqueue.reject(new Error('enqueue rejected'))
          await pending
        })
      }
      expect(mocks.surfaceProps?.text).toBe('suggestion')
      expect(cacheService.get('agent.composer_draft.session_session-1')?.text).toBe('suggestion')
      expect(dock().items).toEqual(originals)
    })

    it('rebuilds live controls without reviving removed Fast mode', async () => {
      mocks.modelResult = { ...model, supportsFastMode: true }
      mocks.updateAgent.mockReturnValue(new Promise(() => undefined))
      const {
        dock,
        originals: [a, b],
        edit
      } = await setup()
      act(() => {
        dock().onRemove(a.id)
      })
      act(() => mocks.speedControlProps?.onFastModeChange(true))
      await act(async () => {
        await mocks.surfaceProps?.onSendDraft({ text: 'fast A', tokens: [] })
      })
      const fastA = dock().items[1]
      expect(fastA.payload.fastMode, 'the queued snapshot must start with Fast enabled').toBe(true)
      await edit(fastA.id)
      act(() => mocks.speedControlProps?.onFastModeChange(false))
      await edit(b.id)
      expect(dock()?.items, 'the outgoing item must be returned beside the new editor').toHaveLength(2)
      const returned = dock().items.find((entry: any) => entry.id === fastA.id)
      expect(returned, 'rebuilding controls must preserve the original queued identity').toBeTruthy()
      expect(
        dock().items.find((entry: any) => entry.id === b.id),
        'the incoming edit remains visible as held'
      ).toMatchObject({ editing: true })
      expect(
        returned.payload,
        'capturing must rebuild instead of spreading obsolete optional fields'
      ).not.toHaveProperty('fastMode')
    })

    it('rebuilds edited A from the live document before restoring B', async () => {
      const {
        dock,
        originals: [a, b],
        edit,
        send
      } = await setup()
      await edit(a.id)
      act(() => mocks.surfaceProps?.onTextChange('A-prime'))
      await edit(b.id)
      expect(dock()?.items?.[0], 'A edits must survive under the existing id').toMatchObject({
        id: a.id,
        draft: { text: 'A-prime', tokens: [] },
        payload: { text: 'A-prime', userMessageParts: [{ type: 'text', text: 'A-prime' }] }
      })
      await act(async () => {
        await dock().onSteer(a.id)
      })
      expect(JSON.stringify(send.mock.calls), 'the actual queued dispatch must carry the edited content').toContain(
        'A-prime'
      )
      expect(mocks.surfaceProps?.text, 'steering returned A must leave B in the editor').toBe('B')
      expect(dock()?.items, 'accepted A must leave the visible queue').toEqual([
        expect.objectContaining({ id: b.id, editing: true })
      ])
    })

    it('refuses a switch with unsynchronised files without touching queue cache or editor', async () => {
      const {
        dock,
        originals: [a, b],
        edit,
        view,
        component
      } = await setup()
      await edit(a.id)
      mocks.files = [file]
      view.rerender(component())
      const queueBefore = followupQueue.snapshot('agent-session:session-1')
      const restores = mocks.replaceDraft.mock.calls.length
      await edit(b.id)
      expect(dock()?.items, 'pending files must leave B queued').toEqual([
        expect.objectContaining({ id: a.id, editing: true }),
        expect.objectContaining({ id: b.id })
      ])
      expect(mocks.surfaceProps?.text, 'pending files must leave A in the editor').toBe('A')
      expect(mocks.replaceDraft.mock.calls.length, 'refusal must not restore B').toBe(restores)
      expect(followupQueue.snapshot('agent-session:session-1'), 'refusal must not persist a changed queue').toEqual(
        queueBefore
      )
    })

    it('adjusts the insertion slot after removing an earlier row', async () => {
      const {
        dock,
        originals: [x, a, b, c],
        edit
      } = await setup(['X', 'A', 'B', 'C'])
      await edit(a.id)
      act(() => {
        dock().onRemove(x.id)
      })
      await edit(b.id)
      expect(
        dock()?.items.map((entry: any) => entry.id),
        'removing X must restore A before C'
      ).toEqual([a.id, b.id, c.id])
      act(() => {
        dock().onReorder([c, a, b])
      })
      expect(
        dock()?.items.map((entry: any) => entry.id),
        'returned items must remain reorderable'
      ).toEqual([c.id, a.id, b.id])
    })

    it('keeps a newly acquired queued edit when deferred serialization replaces the submitted row', async () => {
      const {
        originals: [a, b],
        edit,
        view,
        component
      } = await setup()
      await edit(a.id)

      const serialization = createDeferred<ArrayBuffer>()
      let serializationReads = 0
      const blob = new Blob([new Uint8Array([1, 2, 3])], { type: 'text/markdown' })
      Object.defineProperty(blob, 'arrayBuffer', {
        value: () => {
          serializationReads += 1
          return serialization.promise
        }
      })
      const attachment = { ...file, blob } as any
      mocks.files = [attachment]
      view.rerender(component())
      const fileToken = {
        id: `file:${file.fileTokenSourceId}`,
        kind: 'file' as const,
        label: file.name,
        payload: attachment,
        index: 0,
        textOffset: 0
      }
      let sendPromise!: Promise<void>
      act(() => {
        sendPromise = mocks.surfaceProps!.onSendDraft({ text: 'A revised', tokens: [fileToken] }) as Promise<void>
      })
      await waitFor(() => expect(serializationReads).toBe(1))

      await edit(b.id)
      expect(mocks.surfaceProps?.text).toBe('B')

      await act(async () => {
        serialization.resolve(new Uint8Array([1, 2, 3]).buffer)
        await sendPromise
      })

      await waitFor(() => {
        const rows = followupQueue.snapshot('agent-session:session-1')?.items ?? []
        expect(
          rows.find((entry: any) => entry.id === a.id),
          'A must be replaced by its revision'
        ).toBeUndefined()
        expect(
          rows.some((entry: any) => entry.draft?.text === 'A revised'),
          'the revision must be queued'
        ).toBe(true)
        expect(
          rows.find((entry: any) => entry.id === b.id),
          'B must remain held and editable'
        ).toMatchObject({
          editing: true
        })
      })
      await waitFor(() => expect(mocks.surfaceProps?.text).toBe('B'))
    })

    it.each(['enqueue', 'direct send'])('does not resurrect a consumed edit after successful %s', async (mode) => {
      const {
        dock,
        originals: [a, b],
        edit,
        view,
        component
      } = await setup()
      await edit(a.id)
      if (mode === 'direct send') view.rerender(component(false))
      await act(async () => {
        await mocks.surfaceProps?.onSendDraft({ text: 'A-consumed', tokens: [] })
      })
      await edit(b.id)
      expect(
        dock()?.items?.map((entry: any) => entry.id) ?? [],
        'consuming A must end its old queue identity'
      ).not.toContain(a.id)
      expect(mocks.surfaceProps?.text, 'B must open after consumption').toBe('B')
      if (mode === 'enqueue') {
        const idleItems = dock()?.items.filter((entry: any) => !entry.editing)
        expect(idleItems, 'busy enqueue must keep exactly one fresh tail item').toHaveLength(1)
        expect(idleItems[0].payload.text, 'the fresh tail item must contain the consumed document').toBe('A-consumed')
      }
    })

    it('refuses editing and duplicate steering until manual steer acceptance resolves', async () => {
      const {
        dock,
        originals: [a, b],
        edit,
        send
      } = await setup()
      let resolve!: (sent: boolean) => void
      send.mockImplementationOnce(
        () =>
          new Promise<boolean>((done) => {
            resolve = done
          })
      )
      let pending!: Promise<void>
      act(() => {
        pending = dock().onSteer(a.id)
      })
      await act(async () => {
        await Promise.resolve()
      })
      const editor = mocks.surfaceProps?.text
      const writes = vi.mocked(cacheService.setCasual).mock.calls.length
      await edit(a.id)
      await act(async () => {
        await dock().onSteer(a.id)
      })
      expect(dock()?.items, 'admitted A must remain queued and unavailable to Edit').toEqual([
        expect.objectContaining({ id: a.id, sending: true }),
        expect.objectContaining({ id: b.id })
      ])
      expect(mocks.surfaceProps?.text, 'admission refusal must not replace the editor').toBe(editor)
      expect(vi.mocked(cacheService.setCasual).mock.calls.length, 'admission refusal must not write cache').toBe(writes)
      expect(send.mock.calls.length, 'one admitted id must produce only one dispatch').toBe(1)
      await act(async () => {
        resolve(false)
        await pending
      })
      await edit(a.id)
      expect(dock()?.items, 'failed acceptance must release A for editing').toEqual([
        expect.objectContaining({ id: a.id, editing: true }),
        expect.objectContaining({ id: b.id })
      ])
      expect(mocks.surfaceProps?.text, 'A must open after admission release').toBe('A')
    })

    it('drains returned A-prime once without consuming the B editor', async () => {
      const {
        dock,
        originals: [a, b],
        edit,
        view,
        component,
        send
      } = await setup()
      await edit(a.id)
      act(() => mocks.surfaceProps?.onTextChange('A-prime'))
      await edit(b.id)
      mocks.topicFulfilled = true
      await act(async () => {
        view.rerender(component(false))
        await followupQueue.drain('agent-session:session-1')
      })
      expect(send.mock.calls, 'one completion must dispatch only returned A-prime').toHaveLength(1)
      expect(send.mock.calls[0][0], 'drain must send the rebuilt live document').toEqual({ text: 'A-prime' })
      expect(dock()?.items, 'accepted A-prime must leave the queue').toEqual([
        expect.objectContaining({ id: b.id, editing: true })
      ])
      expect(mocks.surfaceProps?.text, 'draining A must preserve B in the editor').toBe('B')
    })
  })

  describe('prompt suggestion capability gating', () => {
    const completedReply = {
      id: 'reply-1',
      role: 'assistant' as const,
      parts: [{ type: 'text' as const, text: 'Done.' }],
      metadata: { status: 'success' as const }
    }

    it('skips prediction requests for local presets without promptSuggestion support', async () => {
      mocks.promptSuggestionsEnabled = true
      mocks.draftText = ''
      try {
        mocks.ipcApiRequest.mockImplementation(async (route: string) => {
          if (route === 'ai.local_agents.session_info') {
            return { info: { activeModel: { id: 'gpt-5-codex' }, models: [], images: true, resume: true } }
          }
          return { supported: true, text: 'should not be called' }
        })
        render(
          <AgentComposer
            agentId="agent-codex"
            sessionId="session-codex"
            sendMessage={mocks.sendMessage}
            stop={mocks.stop}
            isStreaming={false}
            promptSuggestionMessages={[completedReply]}
            resolvedAgent={{
              ...createControlledAgent(),
              id: 'agent-codex',
              type: 'local',
              localRuntime: { presetId: 'codex', enabled: true, args: [], env: {}, providerId: 'codex' }
            }}
            resolvedModel={undefined}
          />
        )
        await waitFor(() =>
          expect(mocks.ipcApiRequest).toHaveBeenCalledWith('ai.local_agents.session_info', {
            sessionId: 'session-codex'
          })
        )
        await new Promise((resolve) => setTimeout(resolve, 20))
        expect(mocks.ipcApiRequest.mock.calls.some(([route]) => route === 'ai.agent.session.predict_prompt')).toBe(
          false
        )
        expect(mocks.surfaceProps?.promptSuggestion).toBe('')
      } finally {
        mocks.promptSuggestionsEnabled = false
      }
    })

    it('requests suggestions for grok-build and respects runtimeControls unavailability', async () => {
      mocks.promptSuggestionsEnabled = true
      mocks.draftText = ''
      try {
        mocks.ipcApiRequest.mockImplementation(async (route: string) => {
          if (route === 'ai.local_agents.session_info') {
            return { info: { activeModel: { id: 'grok-4' }, models: [], images: true, resume: true } }
          }
          if (route === 'ai.agent.session.predict_prompt') {
            return { supported: true, text: 'run the tests' }
          }
          return undefined
        })
        const composer = () => (
          <AgentComposer
            agentId="agent-grok"
            sessionId="session-grok"
            sendMessage={mocks.sendMessage}
            stop={mocks.stop}
            isStreaming={false}
            promptSuggestionMessages={[completedReply]}
            resolvedAgent={{
              ...createControlledAgent(),
              id: 'agent-grok',
              type: 'local',
              localRuntime: { presetId: 'grok-build', enabled: true, args: [], env: {}, providerId: 'grok' }
            }}
            resolvedModel={undefined}
          />
        )
        const { rerender } = render(composer())
        await waitFor(() =>
          expect(mocks.ipcApiRequest).toHaveBeenCalledWith(
            'ai.agent.session.predict_prompt',
            expect.objectContaining({ sessionId: 'session-grok', replyId: 'reply-1', localModelId: 'grok-4' })
          )
        )
        // The shared test double for useCache stores writes without subscribing the component.
        rerender(composer())
        await waitFor(() => expect(mocks.surfaceProps?.promptSuggestion).toBe('run the tests'))
        act(() => mocks.surfaceProps?.onTextChange('x'))
        expect(mocks.surfaceProps?.promptSuggestion).toBe('')
        act(() => mocks.surfaceProps?.onTextChange(''))
        expect(mocks.surfaceProps?.promptSuggestion).toBe('run the tests')
        expect(
          mocks.ipcApiRequest.mock.calls.filter(([route]) => route === 'ai.agent.session.predict_prompt')
        ).toHaveLength(1)

        MockUseCacheUtils.setSharedCacheValue('agent.session.runtime_controls.session-grok', {
          generation: 'gen-1',
          compact: false,
          compactionSummary: 'if-reported',
          promptSuggestion: { source: 'unavailable', reason: 'No predictPrompt' },
          durableFollowUp: false
        })
        rerender(composer())
        await waitFor(() => expect(mocks.surfaceProps?.promptSuggestion).toBe(''))
      } finally {
        mocks.promptSuggestionsEnabled = false
      }
    })
  })

  it('keeps the model selector in sendAccessory with externalContextControls and forwards only the selected model', async () => {
    const user = userEvent.setup()
    const onModelSelect = vi.fn()
    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sessionOverride={{
          workspaceId: 'workspace-1',
          workspace: { id: 'workspace-1', type: 'user', name: 'Workspace 1', path: '/workspace' }
        }}
        resolvedAgent={createControlledAgent()}
        resolvedModel={model}
        resolvedWorkspaceWarning={null}
        externalContextControls
        onModelSelect={onModelSelect}
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    const sendAccessory = screen.getByTestId('composer-send-accessory')
    expect(within(sendAccessory).getByTestId('agent-model-selector')).toBeInTheDocument()
    expect(within(sendAccessory).getByTitle(/^Claude Sonnet 4.5 \|/)).toBeInTheDocument()

    await user.click(within(sendAccessory).getByText('select reasoning model'))
    expect(onModelSelect).toHaveBeenCalledWith(expect.objectContaining({ id: 'anthropic::claude-reasoning' }))
  })

  it('preserves a newer effort edit while the model switch is pending', async () => {
    let resolveSession!: (value: { id: string }) => void
    mocks.updateSession.mockImplementationOnce(
      () =>
        new Promise<{ id: string }>((resolve) => {
          resolveSession = resolve
        })
    )

    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        canChangeModel
        isStreaming={false}
      />
    )

    const sendAccessory = screen.getByTestId('composer-send-accessory')
    fireEvent.click(within(sendAccessory).getByText('select reasoning model'))

    await waitFor(() =>
      expect(mocks.updateSession).toHaveBeenCalledWith(
        { id: 'session-1', model: 'anthropic::claude-reasoning' },
        { showSuccessToast: false }
      )
    )

    // While updateSession is still in flight, apply a newer explicit reasoning effort change.
    act(() => mocks.speedControlProps?.onReasoningEffortChange('low'))
    expect(mocks.updateAgent).toHaveBeenCalledTimes(1)
    expect(mocks.updateAgent).toHaveBeenLastCalledWith(
      expect.objectContaining({
        id: 'agent-1',
        configuration: { reasoning_effort: 'low' }
      }),
      { showSuccessToast: false }
    )

    await act(async () => {
      resolveSession({ id: 'session-1' })
    })

    expect(mocks.updateAgent).toHaveBeenCalledTimes(1)
  })

  it('reuses ComposerSurface in place across session switches, resets ProseMirror history, and isolates drafts and in-flight sends', async () => {
    let resolveSession1Send!: (sent: boolean) => void
    const sendMessage = vi.fn().mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          resolveSession1Send = resolve
        })
    )
    MockCacheUtils.setInitialState({
      memory: [
        [
          'agent.composer_draft.session_session-2',
          {
            text: 'draft in session 2',
            tokens: [],
            files: [],
            knowledgeBaseIds: [],
            workspaceKey: 'system',
            agentId: 'agent-1'
          }
        ]
      ]
    })

    const view = render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )
    const initialSurfaceNode = screen.getByTestId('composer-left-controls')

    // Type text in session-1 and start an in-flight direct send before switching away.
    act(() => {
      mocks.surfaceProps?.onTextChange('hello from session 1')
    })
    mocks.getDraft.mockReturnValue({ text: 'hello from session 1', tokens: [] })
    let sendPromise!: Promise<void>
    act(() => {
      sendPromise = Promise.resolve(mocks.surfaceProps?.onSendDraft({ text: 'hello from session 1', tokens: [] }))
    })
    await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(mocks.surfaceProps?.editable).toBe(false))

    // Switch to session-2 while session-1 send is still in flight.
    mocks.replaceDraft.mockClear()
    view.rerender(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-2"
        sendMessage={sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )

    // Same ComposerSurface DOM instance stays mounted (zero ProseMirror teardown/remount).
    expect(screen.getByTestId('composer-left-controls')).toBe(initialSurfaceNode)
    expect(mocks.replaceDraft).toHaveBeenCalledWith(
      { text: 'draft in session 2', tokens: [] },
      { emitUpdate: false, resetHistory: true }
    )
    expect(mocks.surfaceProps?.text).toBe('draft in session 2')
    // Session-1's in-flight send must not lock session-2's composer.
    expect(mocks.surfaceProps?.editable).toBe(true)

    // Settling session-1's send after switching consumes session-1's draft without touching session-2.
    mocks.getDraft.mockReturnValue({ text: 'draft in session 2', tokens: [] })
    await act(async () => {
      resolveSession1Send(true)
      await sendPromise
    })
    expect(mocks.surfaceProps?.text).toBe('draft in session 2')

    // Switching back to session-1 reflects its consumed draft in place with history reset.
    mocks.replaceDraft.mockClear()
    view.rerender(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )
    expect(screen.getByTestId('composer-left-controls')).toBe(initialSurfaceNode)
    expect(mocks.replaceDraft).toHaveBeenCalledWith({ text: '', tokens: [] }, { emitUpdate: false, resetHistory: true })
  })

  it('clears selected knowledge bases when profile prefill replaces an ordinary Agent draft', async () => {
    mocks.knowledgeBases = [knowledgeBaseOne]
    MockCacheUtils.setInitialState({
      memory: [
        [
          'agent.composer_draft.session_session-1',
          {
            text: 'old agent draft',
            tokens: [knowledgeBaseToken(knowledgeBaseOne)],
            files: [],
            knowledgeBaseIds: [knowledgeBaseOne.id],
            workspaceKey: '',
            agentId: 'agent-1'
          }
        ]
      ]
    })

    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming={false}
      />
    )
    await waitFor(() => expect(mocks.selectedKnowledgeBases).toEqual([knowledgeBaseOne]))

    vi.mocked(popup.confirm).mockClear().mockResolvedValueOnce(true)
    await act(async () => {
      await EventEmitter.emit(EVENT_NAMES.PREFILL_COMPOSER, {
        topicId: 'agent-session:session-1',
        text: 'prefilled agent prompt'
      })
    })

    expect(mocks.surfaceProps?.text).toBe('prefilled agent prompt')
    expect(mocks.selectedKnowledgeBases).toEqual([])
    expect(cacheService.get('agent.composer_draft.session_session-1')).toMatchObject({
      text: 'prefilled agent prompt',
      tokens: [],
      knowledgeBaseIds: []
    })
  })

  it('does not duplicate knowledge base tokens or peer IME text on workspace provisioning rollback', async () => {
    mocks.knowledgeBases = [knowledgeBaseOne]
    const kbPrompt = 'KB1_PROMPT'
    const kbTok = { ...knowledgeBaseToken(knowledgeBaseOne), promptText: kbPrompt, textOffset: 0, index: 0 }

    // Case A: Untouched after optimistic clear where runtime re-materializes the retained KB chip.
    const acceptanceA = createDeferred<boolean>()
    mocks.sendMessage.mockImplementationOnce(() => acceptanceA.promise)
    agentWorkspaceProvisioningService.setPendingProvision('session-1', 'workspace-1', {
      pluginId: 'example',
      provisionerId: 'example',
      labelKey: 'label',
      options: {}
    })
    try {
      const view = render(
        <AgentComposer
          agentId="agent-1"
          sessionId="session-1"
          sendMessage={mocks.sendMessage}
          stop={mocks.stop}
          isStreaming={false}
        />
      )
      act(() => {
        mocks.setSelectedKnowledgeBases([knowledgeBaseOne])
        mocks.surfaceProps?.onDraftChange?.({ text: `${kbPrompt} first`, tokens: [kbTok] })
      })

      let submitted!: Promise<void>
      act(() => {
        submitted = mocks.surfaceProps!.onSendDraft({ text: `${kbPrompt} first`, tokens: [kbTok] }) as Promise<void>
      })
      await waitFor(() => expect(mocks.sendMessage).toHaveBeenCalledOnce())

      // Simulate ComposerSurfaceRuntime re-inserting the retained KB chip into the cleared editor.
      act(() => {
        mocks.surfaceProps?.onDraftChange?.({ text: kbPrompt, tokens: [kbTok] })
      })

      await act(async () => {
        acceptanceA.resolve(false)
        await submitted
      })

      expect(mocks.surfaceProps?.text).toBe(`${kbPrompt} first`)
      expect(cacheService.get('agent.composer_draft.session_session-1')?.tokens).toHaveLength(1)

      // Case B: User types new text alongside the retained KB chip during provisioning failure.
      const acceptanceB = createDeferred<boolean>()
      mocks.sendMessage.mockImplementationOnce(() => acceptanceB.promise)
      let submittedB!: Promise<void>
      act(() => {
        submittedB = mocks.surfaceProps!.onSendDraft({ text: `${kbPrompt} first`, tokens: [kbTok] }) as Promise<void>
      })
      await waitFor(() => expect(mocks.sendMessage).toHaveBeenCalledTimes(2))
      act(() => {
        mocks.surfaceProps?.onDraftChange?.({ text: `${kbPrompt} new edits`, tokens: [kbTok] })
      })
      await act(async () => {
        acceptanceB.resolve(false)
        await submittedB
      })

      expect(mocks.surfaceProps?.text).toBe(`${kbPrompt} new edits\nfirst`)
      expect(cacheService.get('agent.composer_draft.session_session-1')?.tokens).toHaveLength(1)

      // Case C: Peer tab IME-composing defers optimistic clear and commits newer text; failure must not duplicate.
      const acceptanceC = createDeferred<boolean>()
      mocks.sendMessage.mockImplementationOnce(() => acceptanceC.promise)
      act(() => {
        mocks.setSelectedKnowledgeBases([])
        mocks.surfaceProps?.onDraftChange?.({ text: 'orig', tokens: [] })
      })
      const endPeerComposition = composerDraftService.beginComposition('agent.composer_draft.session_session-1')
      let submittedC!: Promise<void>
      act(() => {
        submittedC = mocks.surfaceProps!.onSendDraft({ text: 'orig', tokens: [] }) as Promise<void>
      })
      await waitFor(() => expect(mocks.sendMessage).toHaveBeenCalledTimes(3))
      act(() => {
        composerDraftService.write('agent.composer_draft.session_session-1', {
          text: 'orig peer',
          tokens: [],
          files: [],
          knowledgeBaseIds: [],
          workspaceKey: '',
          agentId: 'agent-1'
        })
        endPeerComposition()
      })
      await act(async () => {
        acceptanceC.resolve(false)
        await submittedC
      })
      expect(cacheService.get('agent.composer_draft.session_session-1')?.text).toBe('orig peer')
      view.unmount()
    } finally {
      agentWorkspaceProvisioningService.reset()
    }
  })

  it('reveals ordinary draft and preserves typing when a non-editing launch is queued while streaming', async () => {
    MockCacheUtils.setInitialState({
      memory: [
        [
          'agent.composer_draft.session_feedback-session',
          {
            text: 'existing ordinary draft',
            tokens: [],
            files: [],
            knowledgeBaseIds: [],
            workspaceKey: '',
            agentId: 'agent-1'
          }
        ]
      ]
    })
    const initialDraft = { text: 'Launch instruction', tokens: [] }
    const onSent = vi.fn()
    const Harness = () => {
      const [queuedItemId, setQueuedItemId] = useState<string | undefined>()
      const [sent, setSent] = useState(false)
      return (
        <AgentComposer
          agentId="agent-1"
          sessionId="feedback-session"
          sendMessage={mocks.sendMessage}
          stop={mocks.stop}
          isStreaming={!sent}
          launchOptions={
            !sent
              ? {
                  initialDraft,
                  queuedItemId,
                  onQueued: setQueuedItemId,
                  onSent: () => {
                    onSent()
                    setSent(true)
                  }
                }
              : undefined
          }
        />
      )
    }

    render(<Harness />)
    expect(mocks.surfaceProps?.text).toBe('Launch instruction')

    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text: 'Launch instruction', tokens: [] })
    })

    // Ordinary draft is revealed immediately after queuing the launch.
    expect(mocks.surfaceProps?.text).toBe('existing ordinary draft')

    // User types while launch is still queued; typing must persist and survive drain/onSent.
    act(() => {
      mocks.surfaceProps?.onTextChange('existing ordinary draft + follow-up typing')
    })
    expect(cacheService.get('agent.composer_draft.session_feedback-session')?.text).toBe(
      'existing ordinary draft + follow-up typing'
    )

    await act(async () => {
      await followupQueue.drain('agent-session:feedback-session')
    })
    await waitFor(() => expect(onSent).toHaveBeenCalledTimes(1))
    expect(mocks.surfaceProps?.text).toBe('existing ordinary draft + follow-up typing')
  })

  it('exits input history when editing a recalled entry inside a queued edit after a peer ordinary update', async () => {
    seedInputHistory(['history entry'])
    render(
      <AgentComposer
        agentId="agent-1"
        sessionId="session-1"
        sendMessage={mocks.sendMessage}
        stop={mocks.stop}
        isStreaming
      />
    )
    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text: 'queued row', tokens: [] })
    })
    const dock = getQueueDock()
    await act(async () => {
      await dock.props.onEdit(dock.props.items[0].id)
    })
    expect(mocks.surfaceProps?.text).toBe('queued row')

    act(() => {
      composerDraftService.write('agent.composer_draft.session_session-1', {
        text: 'peer ordinary draft',
        tokens: [],
        files: [],
        knowledgeBaseIds: [],
        workspaceKey: '',
        agentId: 'agent-1'
      })
    })

    act(() => {
      mocks.surfaceProps?.onInputHistoryNavigate?.('up')
    })
    expect(mocks.surfaceProps?.text).toBe('history entry')

    act(() => {
      mocks.surfaceProps?.onTextChange('history entry edited')
    })
    let navigated = true
    act(() => {
      navigated = mocks.surfaceProps?.onInputHistoryNavigate?.('down') ?? false
    })
    expect(navigated).toBe(false)
    expect(mocks.surfaceProps?.text).toBe('history entry edited')
  })

  it('preserves incoming knowledge and skill tokens when switching from a local agent to a pi-durable session via AgentComposerStateProvider', async () => {
    const localAgent = {
      id: 'local-agent',
      name: 'Local Agent',
      type: 'local',
      mcps: [],
      knowledgeBaseIds: [],
      localRuntime: { enabled: true }
    } as any
    const piAgent = {
      id: 'pi-agent',
      name: 'Pi Agent',
      type: 'pi-durable',
      mcps: [],
      knowledgeBaseIds: [knowledgeBaseOne.id]
    } as any
    const savedSkill = {
      filename: 'deploy.md',
      name: 'Deploy',
      description: 'Deploy app',
      source: 'user'
    } as any
    mocks.knowledgeBases = [knowledgeBaseOne]
    mocks.availableSkills = [savedSkill]
    MockCacheUtils.setInitialState({
      memory: [
        [
          'agent.composer_draft.session_session-pi',
          {
            text: `use ${knowledgeBaseToken(knowledgeBaseOne).promptText}`,
            tokens: [
              knowledgeBaseToken(knowledgeBaseOne),
              {
                id: 'skill:deploy.md',
                kind: 'skill',
                label: 'Deploy',
                index: 1,
                textOffset: 0
              }
            ],
            files: [],
            knowledgeBaseIds: [knowledgeBaseOne.id],
            workspaceKey: 'system',
            agentId: piAgent.id,
            shouldValidateSkills: true
          }
        ]
      ]
    })

    const makeState = (sessionId: string, activeAgent: any) => ({
      sessionId,
      session: { workspace: null, environment: null, workspaceId: null },
      activeAgent,
      activeModel: undefined,
      workspaceWarning: null,
      suggestSubscriptionModel: false,
      providerQuotaExhausted: false,
      queuedSessionDeliveries: [],
      promptSuggestionMessages: undefined
    })

    const view = render(
      <AgentComposerStateProvider value={makeState('session-local', localAgent)}>
        <AgentComposer
          agentId={localAgent.id}
          sessionId="session-local"
          sendMessage={vi.fn()}
          stop={mocks.stop}
          isStreaming={false}
        />
      </AgentComposerStateProvider>
    )

    view.rerender(
      <AgentComposerStateProvider value={makeState('session-pi', piAgent)}>
        <AgentComposer
          agentId={piAgent.id}
          sessionId="session-pi"
          sendMessage={vi.fn()}
          stop={mocks.stop}
          isStreaming={false}
        />
      </AgentComposerStateProvider>
    )

    await waitFor(() => {
      expect(mocks.selectedKnowledgeBases).toEqual([knowledgeBaseOne])
      expect(mocks.surfaceProps?.tokens.some((token) => token.kind === 'skill' && token.id === 'skill:deploy.md')).toBe(
        true
      )
    })
    expect(cacheService.get('agent.composer_draft.session_session-pi')).toMatchObject({
      knowledgeBaseIds: [knowledgeBaseOne.id],
      tokens: expect.arrayContaining([
        expect.objectContaining({ kind: 'knowledge', id: `knowledge:${knowledgeBaseOne.id}` }),
        expect.objectContaining({ kind: 'skill', id: 'skill:deploy.md' })
      ])
    })
  })

  it('ignores stale setFiles calls from a previous ComposerToolProvider scope after switching sessions', () => {
    let latestDispatch: ReturnType<typeof useComposerToolProviderDispatch> | undefined
    let latestState: ReturnType<typeof useComposerToolProviderState> | undefined
    function Probe() {
      latestDispatch = useComposerToolProviderDispatch()
      latestState = useComposerToolProviderState()
      return null
    }

    const actions = { addNewTopic: vi.fn(), onTextChange: vi.fn() }
    const view = render(
      <ComposerToolProvider scopeKey="session-a:default:agent-1:system" actions={actions}>
        <Probe />
      </ComposerToolProvider>
    )
    const setFilesFromSessionA = latestDispatch!.setFiles

    view.rerender(
      <ComposerToolProvider scopeKey="session-b:default:agent-1:system" actions={actions}>
        <Probe />
      </ComposerToolProvider>
    )
    expect(latestDispatch!.setFiles).not.toBe(setFilesFromSessionA)

    act(() => {
      setFilesFromSessionA((prev) => [
        ...prev,
        {
          fileTokenSourceId: 'stale-file',
          name: 'stale.txt',
          origin_name: 'stale.txt',
          path: '/tmp/stale.txt' as AbsoluteFilePath,
          ext: '.txt',
          size: 10,
          type: FILE_TYPE.TEXT
        }
      ])
    })
    expect(latestState!.files).toEqual([])
  })
})
