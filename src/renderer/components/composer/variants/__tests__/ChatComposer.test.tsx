import { createMockCacheService, MockCacheUtils } from '@test-mocks/renderer/CacheService'
import { MockDataApiUtils } from '@test-mocks/renderer/DataApiService'
import { createFollowupQueueHarness } from '@test-mocks/renderer/followupQueue'
import { MockUseCacheUtils } from '@test-mocks/renderer/useCache'
import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {
  Children,
  type ComponentType,
  createContext,
  Fragment,
  isValidElement,
  type ReactElement,
  type ReactNode,
  use,
  useEffect
} from 'react'
import type * as ReactI18nextModule from 'react-i18next'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import * as ui from '@cherrystudio/ui'
import { cacheService } from '@data/CacheService'
import { MessageEditingProvider, useMessageEditing } from '@renderer/components/chat/editing/MessageEditingContext'
import { KeepAliveActivity } from '@renderer/components/layout/KeepAliveActivity'
import type * as ModelSpeedControlModule from '@renderer/components/ModelSpeedControl'
import { QuickPanelProvider } from '@renderer/components/QuickPanel'
import { ChatWriteProvider } from '@renderer/hooks/chat/ChatWriteContext'
import type * as ChatWriteContextModule from '@renderer/hooks/chat/ChatWriteContext'
import type * as CommandHooks from '@renderer/hooks/command'
import type { CherryCloudQuotaExhaustion } from '@renderer/hooks/useCherryCloudQuotaExhaustion'
import type * as UseProviderModule from '@renderer/hooks/useProvider'
import en from '@renderer/i18n/locales/en-us.json'
import { composerDraftService } from '@renderer/services/ComposerDraftService'
import { messageEditingSessionService } from '@renderer/services/MessageEditingSessionService'
import { popup } from '@renderer/services/popup'
import { toast } from '@renderer/services/toast'
import { voiceTargetManager } from '@renderer/services/voice'
import {
  COMPOSER_CLIPBOARD_FRAGMENT_MIME,
  createComposerClipboardFragment
} from '@renderer/utils/message/composerClipboard'
import type { ContextUsageDisplayFormat, WebSearchProvider } from '@shared/data/preference/preferenceTypes'
import { getDefaultValue } from '@shared/data/preference/preferenceUtils'
import { PRESETS_WEB_SEARCH_PROVIDERS } from '@shared/data/presets/webSearchProviders'
import type { KnowledgeBase } from '@shared/data/types/knowledge'
import { createUniqueModelId, type Model, MODEL_CAPABILITY, ENDPOINT_TYPE, SERVER_TOOL } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import type * as SharedModelUtils from '@shared/utils/model'

import type * as ComposerSurfaceModule from '../../ComposerSurface'
import type { ComposerSurfaceProps } from '../../ComposerSurface'
import * as toolRuntime from '../../ComposerToolRuntime'
import { QueuedFollowupsDock } from '../../QueuedFollowupsDock'
import type { ComposerSuggestionItem } from '../../quickPanel'
import type { ComposerSerializedToken } from '../../tokens'
import type { ComposerToolFooterAction } from '../../toolLauncher'
import { ChatComposerStateProvider } from '../chat/ChatComposerStateContext'
import { readChatDraftPresence, subscribeChatDraftCache } from '../chat/chatDraftCache'
import ChatComposer, { ChatHomeComposer, ChatPlacementComposer } from '../ChatComposer'

const followupQueue = createFollowupQueueHarness()
const wireFollowupQueueToChatSend = (send: (text: string, payload: any) => unknown) => {
  followupQueue.setDispatcher(async (_topicId, item) => (await send(item.payload.text, item.payload)) !== false)
}

const mocks = vi.hoisted(() => ({
  contextUsageFormat: undefined as ContextUsageDisplayFormat | undefined,
  contextWindow: 100,
  webSearchProviders: [] as WebSearchProvider[],
  webSearchProvidersLoading: false,
  quotaExhaustion: null as CherryCloudQuotaExhaustion | null,
  exhaustedTargets: new Set<string>(),
  availabilityRevision: 1,
  createTopic: vi.fn(),
  updateTopic: vi.fn(),
  setModel: vi.fn(),
  setDefaultModel: vi.fn(),
  setFiles: vi.fn(),
  setMentionedModels: vi.fn(),
  setSelectedKnowledgeBases: vi.fn(),
  setIsExpanded: vi.fn(),
  updateAssistant: vi.fn(),
  updateAssistantSettings: vi.fn(),
  focusComposer: vi.fn(),
  insertToken: vi.fn(),
  replaceDraft: vi.fn(),
  toggleExpanded: vi.fn(),
  getDraft: vi.fn(),
  getNoteReferenceItems: vi.fn(async (): Promise<ComposerSuggestionItem[]> => []),
  reconcileTokens: vi.fn(),
  commandHandlers: new Map<string, () => void>(),
  commandOptions: new Map<string, { enabled?: boolean }>(),
  eventListeners: new Map<string, (payload: unknown) => void>(),
  eventEmit: vi.fn(),
  eventOn: vi.fn(),
  mentionedModels: undefined as Model[] | undefined,
  selectedKnowledgeBases: undefined as KnowledgeBase[] | undefined,
  knowledgeBases: [] as KnowledgeBase[],
  knowledgeBasesLoading: false,
  knowledgeBasesOnlyWhenEnabled: false,
  assistant: undefined as any,
  model: undefined as Model | undefined,
  modelB: undefined as Model | undefined,
  modelsRecords: undefined as Model[] | undefined,
  assistantLoading: false,
  modelPending: false,
  lastModelAudio: false,
  historicalModel: undefined as Model | undefined,
  modelsLoading: false,
  modelMissing: undefined as boolean | undefined,
  selectedModel: undefined as Model | undefined,
  modelSelectorProps: [] as any[],
  topicPending: false,
  topicFulfilled: false,
  awaitingApproval: false,
  surfaceProps: undefined as ComposerSurfaceProps | undefined,
  realSurface: undefined as ComponentType<ComposerSurfaceProps> | undefined,
  toolRuntimeModel: undefined as Model | undefined,
  derivedToolState: undefined as { couldAddImageFile: boolean; extensions: string[] } | undefined,
  toolLaunchers: [] as any[],
  toolLaunchersVersion: 0,
  registeredFooterActions: new Map<string, ComposerToolFooterAction[]>(),
  dispatchLauncher: vi.fn(),
  unifiedPanelOpen: vi.fn(),
  unifiedPanelAvailable: true,
  pinnedToolIds: ['composer:new-conversation', 'web-search'] as string[],
  renderAsMarkdown: false,
  ipcListeners: new Map<string, (payload: unknown) => void>(),
  ipcOn: vi.fn(),
  chatWrite: undefined as any,
  providerPreset: undefined as string | undefined,
  files: undefined as any[] | undefined,
  topicLayout: undefined as string | undefined,
  inputAdapterFocus: vi.fn(),
  assistantHookArgs: [] as unknown[][],
  knowledgeBaseHookArgs: [] as unknown[][],
  modelHookArgs: [] as unknown[][],
  providerHookArgs: [] as unknown[][],
  speedControlProps: undefined as
    | {
        model: Model
        reasoningEffort: string
        serviceTier: string
        fastMode: boolean
        onReasoningEffortChange: (effort: string) => void
        onServiceTierChange: (tier: 'standard' | 'auto' | 'fast' | 'flex') => void
        onFastModeChange: (enabled: boolean) => void
      }
    | undefined
}))

const originalResizeObserver = globalThis.ResizeObserver

const seedInputHistory = (items: string[]) => {
  MockUseCacheUtils.setPersistCacheValue('ui.composer.input_history', items)
}

const serializeComposerToken = (token: ComposerSurfaceProps['tokens'][number]) => ({
  ...token,
  index: 0,
  textOffset: 0
})

function createDeferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise
  })
  return { promise, resolve }
}

async function findDraftEditor(container: HTMLElement) {
  return waitFor(() => {
    const input = container.querySelector<HTMLElement>('[data-ui~="part:composer-input"] [contenteditable="true"]')
    expect(input).toBeInTheDocument()
    return input!
  })
}

async function focusDraftEditor(user: ReturnType<typeof userEvent.setup>, container: HTMLElement) {
  const textarea = within(container).queryByRole('textbox')
  if (textarea) await user.click(textarea)
  const editor = await findDraftEditor(container)
  act(() => editor.focus())
  return editor
}

function getFollowupsDock() {
  const feedback = mocks.surfaceProps?.queueContent
  const children =
    isValidElement<{ children: ReactNode }>(feedback) && feedback.type === Fragment ? feedback.props.children : feedback
  return Children.toArray(children).find(
    (child): child is ReactElement<any> => isValidElement(child) && child.type === QueuedFollowupsDock
  )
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
  id: 'provider::model-a',
  providerId: 'provider',
  apiModelId: 'model-a',
  name: 'Model A',
  capabilities: [],
  supportsStreaming: true,
  isEnabled: true,
  isHidden: false
} satisfies Model

const modelB = {
  id: 'provider::model-b',
  providerId: 'provider',
  apiModelId: 'model-b',
  name: 'Model B',
  capabilities: [],
  supportsStreaming: true,
  isEnabled: true,
  isHidden: false
} satisfies Model

const ipcRequestMock = vi.hoisted(() => vi.fn())
const fileMocks = vi.hoisted(() => ({ createInternalEntry: vi.fn(), getPhysicalPath: vi.fn() }))

// Send-time attachment metadata (buildFileParts) resolves through IpcApi.
vi.mock('@renderer/ipc', () => ({
  ipcApi: {
    request: (route: string, ...args: unknown[]) => {
      if (route === 'file.create_internal_entry') return fileMocks.createInternalEntry(...args)
      if (route === 'file.get_physical_path') return fileMocks.getPhysicalPath(...args)
      return ipcRequestMock(route, ...args)
    },
    on: (event: string, listener: (payload: unknown) => void) => mocks.ipcOn(event, listener)
  },
  useIpcOn: (event: string, callback: (payload: unknown) => void) => {
    useEffect(() => {
      mocks.eventListeners.set(event, callback)
      return () => {
        mocks.eventListeners.delete(event)
      }
    }, [event, callback])
  }
}))

vi.mock('@renderer/components/composer/ComposerSurface', () => {
  function MockComposerSurface(props: ComposerSurfaceProps) {
    useEffect(() => {
      props.onActionsChange?.({
        focus: mocks.focusComposer,
        onTextChange: (updater) => {
          const nextText = typeof updater === 'function' ? updater(props.text) : updater
          props.onTextChange(nextText)
        },
        toggleExpanded: mocks.toggleExpanded,
        removeToken: vi.fn(),
        insertToken: mocks.insertToken,
        replaceDraft: mocks.replaceDraft,
        appendText: (message) => {
          const next = message ? (props.text ? `${props.text}\n${message}` : message) : props.text
          if (next.length > 40000) return false
          props.onTextChange(next)
          return true
        },
        // Bind the draft getter to this surface instance; during topic switches the old surface can unmount after the new renders.
        // Avoid reading shared `surfaceProps`, which would point at the new topic.
        getDraft: () => mocks.getDraft(props)
      })
    }, [props])

    const inputAdapter = {
      focus: mocks.inputAdapterFocus,
      getText: () => props.text,
      insertText: vi.fn(),
      insertToken: vi.fn(),
      deleteTriggerRange: vi.fn()
    }
    const unifiedPanelControl = {
      available: mocks.unifiedPanelAvailable,
      open: mocks.unifiedPanelOpen
    }

    const sendAccessory =
      typeof props.sendAccessory === 'function'
        ? props.sendAccessory(inputAdapter, unifiedPanelControl)
        : props.sendAccessory
    return (
      <div>
        <div data-testid="composer-left-controls">{props.renderLeftControls?.(inputAdapter, unifiedPanelControl)}</div>
        <div data-testid="composer-below-controls">
          {props.renderBelowControls?.(inputAdapter, unifiedPanelControl)}
        </div>
        <div data-testid="composer-compact-controls">
          {props.compactWhenSingleLine ? props.renderCompactControls?.(inputAdapter, unifiedPanelControl) : null}
        </div>
        <div data-testid="composer-send-accessory">
          <QuickPanelProvider>{sendAccessory}</QuickPanelProvider>
        </div>
      </div>
    )
  }

  return {
    default: (props: ComposerSurfaceProps) => {
      mocks.surfaceProps = props
      const Surface = mocks.realSurface ?? MockComposerSurface
      return <Surface {...props} />
    }
  }
})

vi.mock('../chat/useNoteReferenceMentionItems', () => ({
  useNoteReferenceMentionItems: () => ({
    getItems: mocks.getNoteReferenceItems
  })
}))

vi.mock('@renderer/services/EventService', () => ({
  EVENT_NAMES: {
    ADD_CHAT_COMPOSER_IMAGE_REFERENCE: 'ADD_CHAT_COMPOSER_IMAGE_REFERENCE',
    FOCUS_CHAT_COMPOSER: 'FOCUS_CHAT_COMPOSER',
    LOCATE_MESSAGE: 'LOCATE_MESSAGE',
    PREFILL_COMPOSER: 'PREFILL_COMPOSER',
    SEND_MESSAGE: 'SEND_MESSAGE'
  },
  EventEmitter: {
    emit: mocks.eventEmit,
    on: mocks.eventOn
  }
}))

vi.mock('@renderer/components/composer/ComposerToolRuntime', () => ({
  ComposerToolRuntimeProvider: ({
    children,
    initialState
  }: {
    children: ReactNode
    initialState?: { files?: any[]; mentionedModels?: Model[]; selectedKnowledgeBases?: KnowledgeBase[] }
  }) => {
    if (mocks.files === undefined) {
      mocks.files = initialState?.files ?? []
    }
    if (mocks.mentionedModels === undefined) {
      mocks.mentionedModels = initialState?.mentionedModels ?? []
    }
    if (mocks.selectedKnowledgeBases === undefined) {
      mocks.selectedKnowledgeBases = initialState?.selectedKnowledgeBases ?? []
    }
    return <>{children}</>
  },
  ComposerToolDerivedStateProvider: ({
    children,
    couldAddImageFile,
    extensions
  }: {
    children: ReactNode
    couldAddImageFile: boolean
    extensions: string[]
  }) => {
    mocks.derivedToolState = { couldAddImageFile, extensions }
    return <>{children}</>
  },
  ComposerToolRuntimeHost: ({ model }: { model?: Model }) => {
    mocks.toolRuntimeModel = model
    return null
  },
  ComposerToolMenu: () => <button type="button">tool menu</button>,
  ComposerActiveToolControls: () => null,
  ComposerToolFooterActionsSync: () => null,
  ComposerPinnedToolsProvider: ({ children }: { children: ReactNode }) => children,
  useComposerPinnedTools: () => mocks.pinnedToolIds,
  useComposerTokenReconcile: () => mocks.reconcileTokens,
  useComposerToolState: () => ({
    files: mocks.files ?? [],
    mentionedModels: mocks.mentionedModels ?? [],
    selectedKnowledgeBases: mocks.selectedKnowledgeBases ?? [],
    isExpanded: false,
    couldAddImageFile: false,
    extensions: []
  }),
  useComposerToolDispatch: () => ({
    setFiles: mocks.setFiles,
    setMentionedModels: mocks.setMentionedModels,
    setSelectedKnowledgeBases: mocks.setSelectedKnowledgeBases,
    setIsExpanded: mocks.setIsExpanded,
    addNewTopic: vi.fn(),
    onTextChange: vi.fn(),
    toolsRegistry: {
      registerLaunchers: vi.fn((key: string, _entries: unknown[], footerActions: ComposerToolFooterAction[] = []) => {
        mocks.registeredFooterActions.set(key, footerActions)
        return vi.fn()
      })
    },
    triggers: {
      getFooterActions: () => [],
      getLaunchers: vi.fn(() => []),
      version: 0
    }
  }),
  useComposerToolLauncherController: () => ({
    getLaunchers: vi.fn(() => mocks.toolLaunchers),
    dispatchLauncher: mocks.dispatchLauncher
  }),
  useComposerToolLauncherActions: () => ({
    getLaunchers: vi.fn(() => mocks.toolLaunchers),
    dispatchLauncher: mocks.dispatchLauncher
  }),
  useComposerToolLauncherVersion: () => mocks.toolLaunchersVersion
}))

vi.mock('@renderer/components/ModelSpeedControl', async (importOriginal) => {
  const actual = await importOriginal<typeof ModelSpeedControlModule>()
  return {
    ...actual,
    ModelSpeedControl: (props: {
      model: Model
      reasoningEffort: string
      serviceTier: string
      fastMode: boolean
      onReasoningEffortChange: (effort: string) => void
      onServiceTierChange: (tier: 'standard' | 'auto' | 'fast' | 'flex') => void
      onFastModeChange: (enabled: boolean) => void
    }) => {
      mocks.speedControlProps = props
      return <div data-testid="chat-speed-control" />
    },
    ModelSpeedControlPanel: (props: {
      model: Model
      reasoningEffort: string
      serviceTier: string
      fastMode: boolean
      onReasoningEffortChange: (effort: string) => void
      onServiceTierChange: (tier: 'standard' | 'auto' | 'fast' | 'flex') => void
      onFastModeChange: (enabled: boolean) => void
    }) => {
      mocks.speedControlProps = props
      return <div data-testid="chat-speed-control" />
    }
  }
})

vi.mock('@renderer/components/Avatar/ModelAvatar', () => ({
  default: () => <span data-testid="model-avatar" />
}))

vi.mock('../SelectedModelsTrigger', () => ({
  SelectedModelsTrigger: ({
    models,
    providers,
    assistantModel,
    fallbackLabel,
    iconOnly,
    className,
    disabled,
    suppressSelectionPopover,
    onModelsChange,
    onRestore
  }: any) => (
    <div
      data-testid="selected-models-trigger"
      className={className}
      data-assistant-model-id={assistantModel?.id ?? ''}
      data-model-count={String(models.length)}
      data-disabled={String(Boolean(disabled))}
      data-suppress-selection-popover={String(Boolean(suppressSelectionPopover))}>
      <span className={iconOnly ? 'sr-only' : undefined}>
        {models.length === 0
          ? fallbackLabel
          : `${models[0].name} | ${providers.find((provider: Provider) => provider.id === models[0].providerId)?.name}`}
      </span>
      <button
        type="button"
        onClick={() => onModelsChange(models.filter((currentModel: Model) => currentModel.id !== modelB.id))}>
        trigger remove model 2
      </button>
      <button type="button" onClick={() => onModelsChange([])}>
        trigger clear models
      </button>
      <button type="button" onClick={onRestore}>
        trigger restore model
      </button>
    </div>
  )
}))

vi.mock('@renderer/components/cherryCloud/CherryCloudModelSelector', async () => {
  const selector = await import('@renderer/components/ModelSelector')
  return {
    CherryCloudModelSelector: selector.ModelSelector
  }
})

vi.mock('@renderer/components/ModelSelector', () => ({
  getProviderDisplayName: (provider: Provider) => provider.name,
  ModelSelector: (props: any) => {
    const {
      onSelect,
      trigger,
      multiple,
      open,
      onOpenChange,
      value,
      defaultMultiSelectMode,
      multiSelectMode,
      onMultiSelectModeChange
    } = props
    mocks.modelSelectorProps.push(props)

    return (
      <div
        data-testid="model-selector"
        data-multiple={String(multiple)}
        data-open={String(Boolean(open))}
        data-default-multi-select={String(Boolean(defaultMultiSelectMode))}
        data-multi-select-mode={String(Boolean(multiSelectMode))}
        data-value-count={Array.isArray(value) ? String(value.length) : ''}>
        {trigger}
        {onOpenChange ? (
          <>
            <button type="button" onClick={() => onOpenChange(true)}>
              open model selector popup
            </button>
            <button type="button" onClick={() => onOpenChange(false)}>
              close model selector popup
            </button>
          </>
        ) : null}
        <button
          type="button"
          onClick={() => {
            const selectedModel = mocks.selectedModel ?? modelB
            onSelect(multiple ? [selectedModel] : selectedModel)
          }}>
          select model 2
        </button>
        {multiple ? (
          <>
            <button type="button" onClick={() => onMultiSelectModeChange?.(!multiSelectMode)}>
              toggle model multi select
            </button>
            <button type="button" onClick={() => onSelect([model, modelB])}>
              select models 1 and 2
            </button>
            <button type="button" onClick={() => onSelect([])}>
              clear model selection
            </button>
          </>
        ) : null}
      </div>
    )
  }
}))

vi.mock('@renderer/components/resourceCatalog/selectors', () => ({
  AssistantSelector: ({ autoSelectOnCreate, onChange, trigger, value }: any) => (
    <div
      data-testid="assistant-selector"
      data-value={value ?? ''}
      data-auto-select-on-create={String(Boolean(autoSelectOnCreate))}>
      {trigger}
      <button type="button" onClick={() => onChange('assistant-2')}>
        select assistant 2
      </button>
    </div>
  )
}))

vi.mock('@renderer/components/resourceCatalog/dialogs/ResourceEditDialogEventHost', () => ({
  ResourceEditDialogEventHost: () => null,
  openResourceEditDialog: vi.fn()
}))

vi.mock('@renderer/utils/model', () => ({
  // Mirrors the real reconcile logic with no provider built-in search, which reduces to the function-call check.
  canModelUseAssistantWebSearch: (currentModel?: Model) =>
    currentModel?.capabilities.includes(MODEL_CAPABILITY.FUNCTION_CALL) ?? false,
  isOpenAIWebSearchModel: (currentModel?: Model) => currentModel?.providerId === 'openai',
  resolveReasoningEffortForModel: (currentModel: Model, currentEffort?: string) => {
    const supported = ['default', ...(currentModel.reasoning?.selectableEfforts ?? [])]
    if (supported.length === 1) return undefined
    return currentEffort && supported.includes(currentEffort) ? currentEffort : supported[0]
  }
}))

vi.mock('@renderer/data/hooks/useCache', async () => {
  const { MockUseCache } = await import('@test-mocks/renderer/useCache')

  return {
    ...MockUseCache,
    useCache: (key: string) => (key === 'chat.multi_select_mode' ? [false] : [false, vi.fn()])
  }
})

vi.mock('@renderer/data/hooks/usePreference', () => ({
  usePreference: (key: string) => {
    const values: Record<string, unknown> = {
      'app.spell_check.enabled': true,
      'chat.message.font_size': 14,
      'chat.narrow_mode': false,
      'chat.web_search.model_tools_preferred': true,
      'chat.input.send_message_shortcut': 'Enter',
      'chat.input.context_usage_format': mocks.contextUsageFormat,
      'chat.input.toolbar.pinned_tools': mocks.pinnedToolIds,
      'chat.message.render_as_markdown': mocks.renderAsMarkdown,
      'topic.tab.display_mode': mocks.topicLayout === 'classic' ? 'assistant' : 'time'
    }
    return [values[key]]
  }
}))

vi.mock('@renderer/hooks/chat/ChatWriteContext', async (importOriginal) => {
  const actual = await importOriginal<typeof ChatWriteContextModule>()
  return {
    ...actual,
    useChatWrite: () => actual.useChatWrite() ?? mocks.chatWrite ?? { pause: vi.fn(), startNewContext: vi.fn() }
  }
})

vi.mock('@renderer/hooks/useWebSearch', () => ({
  useWebSearchProviders: () => ({
    providers: mocks.webSearchProviders,
    defaultSearchKeywordsProvider: mocks.webSearchProviders[0],
    defaultFetchUrlsProvider: undefined,
    isLoading: mocks.webSearchProvidersLoading
  })
}))

vi.mock('@renderer/hooks/useAssistant', () => ({
  useAssistant: (...args: unknown[]) => {
    mocks.assistantHookArgs.push(args)
    return {
      assistant: mocks.assistant,
      isLoading: mocks.assistantLoading,
      model: mocks.model,
      isModelPending: mocks.modelPending,
      isModelMissing: mocks.modelMissing ?? (!mocks.assistantLoading && !mocks.modelPending && !mocks.model),
      setModel: mocks.setModel,
      updateAssistant: mocks.updateAssistant,
      updateAssistantSettings: mocks.updateAssistantSettings
    }
  }
}))

vi.mock('@renderer/hooks/useKnowledgeBase', () => ({
  useKnowledgeBases: (...args: unknown[]) => {
    mocks.knowledgeBaseHookArgs.push(args)
    const enabled = (args[0] as { enabled?: boolean } | undefined)?.enabled ?? true
    if (mocks.knowledgeBasesOnlyWhenEnabled && !enabled) {
      return { bases: [], isLoading: false }
    }
    return { bases: mocks.knowledgeBases, isLoading: mocks.knowledgeBasesLoading }
  }
}))

vi.mock('@renderer/hooks/useModel', () => ({
  useDefaultModel: () => ({ setDefaultModel: mocks.setDefaultModel }),
  useModelById: (modelId?: string) => ({
    model: modelId
      ? {
          ...(modelId === mocks.historicalModel?.id ? mocks.historicalModel : modelId === modelB.id ? modelB : model),
          ...(mocks.lastModelAudio ? { capabilities: [MODEL_CAPABILITY.AUDIO_RECOGNITION] } : {}),
          id: modelId,
          contextWindow: mocks.contextWindow
        }
      : undefined
  }),
  useModels: (...args: unknown[]) => {
    mocks.modelHookArgs.push(args)
    return {
      models: mocks.modelsRecords ?? [mocks.model ?? model, mocks.modelB ?? modelB],
      isLoading: mocks.modelsLoading
    }
  }
}))

vi.mock('@renderer/hooks/useProvider', async (importOriginal) => {
  const actual = await importOriginal<typeof UseProviderModule>()

  return {
    ...actual,
    getProviderDisplayName: () => 'Provider',
    useProviders: (...args: unknown[]) => {
      mocks.providerHookArgs.push(args)
      const options = args[1] as { enabled?: boolean } | undefined
      return {
        providers:
          options?.enabled === false
            ? []
            : [
                {
                  id: 'provider',
                  name: 'Provider',
                  presetProviderId: mocks.providerPreset,
                  serverTools:
                    mocks.providerPreset === 'openai'
                      ? [{ id: SERVER_TOOL.WEB_SEARCH, modelScope: 'model-dependent' }]
                      : [],
                  defaultChatEndpoint:
                    mocks.providerPreset === 'aihubmix'
                      ? ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
                      : ENDPOINT_TYPE.OPENAI_RESPONSES,
                  endpointConfigs: { [ENDPOINT_TYPE.OPENAI_RESPONSES]: { baseUrl: 'https://test.invalid' } },
                  models: [mocks.model ?? model, mocks.modelB ?? modelB]
                }
              ]
      }
    }
  }
})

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

vi.mock('@renderer/hooks/cherryCloud/useHasCurrentPaidPlan', () => ({
  useHasCurrentPaidPlan: (enabled: boolean) => enabled
}))

vi.mock('@renderer/hooks/command', async (importOriginal) => ({
  ...(await importOriginal<typeof CommandHooks>()),
  useCommandRuntime: () => ({ execute: vi.fn() }),
  useCommandHandler: (command: string, handler: () => void, options?: { enabled?: boolean }) => {
    mocks.commandHandlers.set(command, handler)
    mocks.commandOptions.set(command, options ?? {})
  }
}))

vi.mock('@renderer/hooks/tab', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useIsActiveTab: () => true
}))

vi.mock('@renderer/hooks/useTopic', () => ({
  useTopicMutations: () => ({
    createTopic: mocks.createTopic,
    updateTopic: mocks.updateTopic
  })
}))

vi.mock('@renderer/hooks/useTopicAwaitingApproval', () => ({
  useTopicAwaitingApproval: () => false
}))

vi.mock('@renderer/hooks/useTopicStreamStatus', () => ({
  useTopicAwaitingApproval: () => mocks.awaitingApproval,
  useTopicStreamStatus: () => ({
    isPending: mocks.topicPending,
    isFulfilled: mocks.topicFulfilled,
    status: mocks.topicFulfilled ? 'done' : mocks.topicPending ? 'streaming' : undefined,
    lastCompletedAt: mocks.topicFulfilled ? 100 : null,
    markSeen: () => {}
  })
}))

vi.mock('@shared/utils/model', async (importOriginal) => {
  const actual = await importOriginal<typeof SharedModelUtils>()
  return {
    ...actual,
    isAudioModel: actual.isAudioModel,
    isFunctionCallingModel: (currentModel?: Model) =>
      currentModel?.capabilities.includes(MODEL_CAPABILITY.FUNCTION_CALL) ?? false,
    isGPT5SeriesReasoningModel: actual.isGPT5SeriesReasoningModel,
    isNonChatModel: actual.isNonChatModel,
    isReasoningModel: (currentModel?: Model) =>
      currentModel?.capabilities.includes(MODEL_CAPABILITY.REASONING) ?? false,
    isVideoModel: actual.isVideoModel,
    isVisionModel: actual.isVisionModel,
    isWebSearchModel: () => false
  }
})

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof ReactI18nextModule>()
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string, options?: Record<string, unknown>) => {
        if (key === 'common.selectedItems') return `${options?.count ?? 0} selected`
        if (key === 'chat.input.knowledge_base_retrieval_label') return 'Retrieval'
        if (
          key === 'error.chat.provider_sign_in_required' ||
          key === 'error.chat.provider_disabled' ||
          key === 'error.chat.provider_disabled_locked'
        )
          return en[key].replace('{{provider}}', String(options?.provider))
        if (key === 'code.open_provider_settings') return en[key]
        return String(options?.defaultValue ?? key)
      },
      i18n: { resolvedLanguage: 'en-US' }
    })
  }
})

const topic = {
  id: 'topic-1',
  assistantId: 'assistant-1',
  type: 'chat'
} as any

const unlinkedTopic = {
  id: 'topic-unlinked',
  assistantId: undefined,
  type: 'chat'
} as any

const missingAssistantTopic = {
  id: 'topic-missing',
  assistantId: 'missing-assistant',
  type: 'chat'
} as any

const StartEditingOnMount = ({ enabled = true, message, parts }: { enabled?: boolean; message: any; parts: any }) => {
  const { startEditing } = useMessageEditing()

  useEffect(() => {
    if (!enabled) return
    startEditing(message, parts)
  }, [enabled, message, parts, startEditing])

  return null
}

const StartEditingWithLockedModelsOnMount = ({
  message,
  parts,
  lockedMentionedModels
}: {
  message: any
  parts: any
  lockedMentionedModels: Model[]
}) => {
  const { startEditing } = useMessageEditing()

  useEffect(() => {
    startEditing(message, parts, { lockedMentionedModels })
  }, [lockedMentionedModels, message, parts, startEditing])

  return null
}

const StartEditingButton = ({ message, parts }: { message: any; parts: any }) => {
  const { startEditing } = useMessageEditing()

  return (
    <button type="button" onClick={() => startEditing(message, parts)}>
      start editing
    </button>
  )
}

const originalFetch = globalThis.fetch

describe('ChatComposer', () => {
  beforeEach(() => {
    mocks.webSearchProvidersLoading = false
    mocks.webSearchProviders = []
    mocks.providerPreset = undefined
    mocks.historicalModel = undefined
    mocks.contextUsageFormat = getDefaultValue('chat.input.context_usage_format')
    mocks.contextWindow = 100
    messageEditingSessionService.clearAll()
    mocks.quotaExhaustion = null
    mocks.exhaustedTargets.clear()
    mocks.availabilityRevision = 1
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      blob: async () => new Blob([new Uint8Array(42)], { type: 'image/png' })
    })) as unknown as typeof fetch
    mocks.registeredFooterActions.clear()
    MockCacheUtils.resetMocks()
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

    vi.mocked(cacheService.get).mockReset()
    vi.mocked(cacheService.set).mockReset()
    vi.mocked(cacheService.subscribe).mockReset()
    vi.mocked(cacheService.getCasual).mockReset()
    vi.mocked(cacheService.setCasual).mockReset()
    mocks.createTopic.mockReset()
    mocks.updateTopic.mockReset()
    mocks.setModel.mockReset()
    mocks.setModel.mockResolvedValue(undefined)
    mocks.setDefaultModel.mockReset()
    mocks.setFiles.mockReset()
    mocks.setFiles.mockImplementation((value) => {
      mocks.files = typeof value === 'function' ? value(mocks.files ?? []) : value
    })
    mocks.setMentionedModels.mockReset()
    mocks.setMentionedModels.mockImplementation((nextModels: Model[] | ((previous: Model[]) => Model[])) => {
      mocks.mentionedModels = typeof nextModels === 'function' ? nextModels(mocks.mentionedModels ?? []) : nextModels
    })
    mocks.setSelectedKnowledgeBases.mockReset()
    mocks.setSelectedKnowledgeBases.mockImplementation(
      (nextBases: KnowledgeBase[] | ((previousBases: KnowledgeBase[]) => KnowledgeBase[])) => {
        const previousBases = mocks.selectedKnowledgeBases ?? []
        mocks.selectedKnowledgeBases = typeof nextBases === 'function' ? nextBases(previousBases) : nextBases
      }
    )
    mocks.setIsExpanded.mockReset()
    mocks.updateAssistant.mockReset()
    mocks.updateAssistantSettings.mockReset()
    mocks.updateAssistantSettings.mockResolvedValue(undefined)
    mocks.focusComposer.mockReset()
    mocks.insertToken.mockReset()
    mocks.replaceDraft.mockReset()
    mocks.toggleExpanded.mockReset()
    mocks.getDraft.mockReset()
    mocks.getDraft.mockReturnValue({ text: 'original draft', tokens: [] })
    mocks.getNoteReferenceItems.mockReset()
    mocks.getNoteReferenceItems.mockResolvedValue([])
    mocks.reconcileTokens.mockReset()
    mocks.reconcileTokens.mockImplementation((draftTokens: readonly ComposerSerializedToken[]) => {
      const knowledgeTokenIds = new Set(
        draftTokens.filter((token) => token.kind === 'knowledge').map((token) => token.id)
      )
      const configuredKnowledgeBaseIds = new Set(mocks.assistant?.knowledgeBaseIds ?? [])
      const selectableKnowledgeBases =
        configuredKnowledgeBaseIds.size === 0
          ? mocks.knowledgeBases
          : mocks.knowledgeBases.filter((base) => configuredKnowledgeBaseIds.has(base.id))
      mocks.setSelectedKnowledgeBases((previousBases: KnowledgeBase[]) => {
        const nextBases = previousBases.filter((base) => knowledgeTokenIds.has(`knowledge:${base.id}`))
        const nextBaseIds = new Set(nextBases.map((base) => `knowledge:${base.id}`))
        let changed = nextBases.length !== previousBases.length

        for (const base of selectableKnowledgeBases) {
          const tokenId = `knowledge:${base.id}`
          if (!knowledgeTokenIds.has(tokenId) || nextBaseIds.has(tokenId)) continue
          nextBases.push(base)
          nextBaseIds.add(tokenId)
          changed = true
        }

        return changed ? nextBases : previousBases
      })
    })
    mocks.commandHandlers.clear()
    mocks.commandOptions.clear()
    mocks.eventListeners.clear()
    mocks.eventEmit.mockReset()
    mocks.eventOn.mockReset()
    mocks.eventOn.mockImplementation((eventName: string, listener: (payload: unknown) => void) => {
      mocks.eventListeners.set(eventName, listener)
      return () => mocks.eventListeners.delete(eventName)
    })
    mocks.mentionedModels = undefined
    mocks.selectedKnowledgeBases = undefined
    mocks.files = undefined
    mocks.knowledgeBases = []
    mocks.knowledgeBasesLoading = false
    mocks.assistant = {
      id: 'assistant-1',
      name: 'Assistant 1',
      emoji: 'A',
      modelId: model.id,
      settings: { enableWebSearch: true },
      knowledgeBaseIds: []
    }
    mocks.model = model
    mocks.modelB = undefined
    mocks.modelsRecords = undefined
    mocks.assistantLoading = false
    mocks.modelPending = false
    mocks.modelsLoading = false
    mocks.modelMissing = undefined
    mocks.selectedModel = undefined
    mocks.modelSelectorProps = []
    mocks.topicPending = false
    mocks.topicFulfilled = false
    mocks.awaitingApproval = false
    mocks.surfaceProps = undefined
    mocks.realSurface = undefined
    mocks.derivedToolState = undefined
    mocks.toolLaunchers = []
    mocks.toolLaunchersVersion = 0
    mocks.dispatchLauncher.mockReset()
    mocks.unifiedPanelOpen.mockReset()
    mocks.unifiedPanelAvailable = true
    mocks.pinnedToolIds = ['composer:new-conversation', 'web-search']
    mocks.renderAsMarkdown = false
    mocks.ipcListeners.clear()
    mocks.ipcOn.mockReset()
    mocks.chatWrite = undefined
    mocks.topicLayout = undefined
    mocks.assistantHookArgs = []
    mocks.knowledgeBaseHookArgs = []
    mocks.knowledgeBasesOnlyWhenEnabled = false
    mocks.modelHookArgs = []
    mocks.providerHookArgs = []
    mocks.speedControlProps = undefined
    mocks.ipcOn.mockImplementation((channel: string, listener: (payload: unknown) => void) => {
      mocks.ipcListeners.set(channel, listener)
      return () => mocks.ipcListeners.delete(channel)
    })
    MockUseCacheUtils.resetMocks()
    MockDataApiUtils.resetMocks()
    Object.defineProperty(window, 'electron', {
      configurable: true,
      value: {
        ipcRenderer: {
          on: mocks.ipcOn
        }
      }
    })
    followupQueue.reset()
    ipcRequestMock.mockReset()
    ipcRequestMock.mockImplementation(async (route: string, input: unknown) => {
      const followup = await followupQueue.handle(route, input)
      if (followup.handled) return followup.result
      return route === 'file.get_metadata' ? { kind: 'file', mime: 'application/pdf', size: 1, mtime: 0 } : {}
    })
    fileMocks.createInternalEntry.mockReset().mockImplementation(async () => ({ id: 'fe-1', ext: 'pdf' }))
    fileMocks.getPhysicalPath.mockReset().mockImplementation(async () => '/p/fe-1.pdf')
    Object.defineProperty(window, 'api', { configurable: true, value: { file: {} } })
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    globalThis.ResizeObserver = originalResizeObserver
  })

  it.each([true, false])('renders Markdown in place only while user messages render as Markdown (%s)', (enabled) => {
    mocks.renderAsMarkdown = enabled
    render(<ChatComposer topic={topic} onSend={vi.fn()} />)

    expect(mocks.surfaceProps?.markdownLivePreview).toBe(enabled)
  })

  it('keeps draft submission available while recognition is Off', async () => {
    MockUsePreferenceUtils.setPreferenceValue('feature.voice.recognition.model_id', 'off')
    const onSend = vi.fn()
    render(<ChatComposer topic={topic} onSend={onSend} />)
    act(() => mocks.surfaceProps?.onTextChange('Off still sends'))
    expect(mocks.surfaceProps?.text).toBe('Off still sends')
    expect(mocks.surfaceProps?.sendDisabled).toBe(false)
    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text: 'Off still sends', tokens: [] })
    })
    expect(onSend).toHaveBeenCalledWith('Off still sends', expect.anything())
    MockUsePreferenceUtils.setPreferenceValue('feature.voice.recognition.model_id', '')
  })

  it('blocks sending and shows the quota notice while the current model is out of quota', () => {
    mocks.quotaExhaustion = { reason: 'quota_exhausted', isFreeModel: true, isSubscribed: false }

    render(<ChatComposer topic={topic} onSend={vi.fn()} />)

    expect(mocks.surfaceProps?.sendDisabled).toBe(true)
    // The notice explains the block; a send-blocked toast would repeat it.
    expect(mocks.surfaceProps?.sendBlockedReason).toBeUndefined()
    render(<>{mocks.surfaceProps?.queueContent}</>)
    expect(screen.getByRole('button', { name: 'settings.subscription.go_to_subscribe' })).toBeInTheDocument()
  })

  it('does not flash the quota notice banner while Cherry Cloud availability is unknown or stale', () => {
    mocks.quotaExhaustion = { reason: 'unknown', state: 'loading', isFreeModel: false, isSubscribed: undefined }

    render(<ChatComposer topic={topic} onSend={vi.fn()} />)
    act(() => {
      mocks.surfaceProps?.onTextChange('hello')
    })

    expect(mocks.surfaceProps?.sendDisabled).toBe(false)
    render(<>{mocks.surfaceProps?.queueContent}</>)
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })

  it('switches the conversation to the subscription model picked from the provider-failure notice', async () => {
    const cloudModel = { ...modelB, id: 'cherryai-subscription::cloud' as const, providerId: 'cherryai-subscription' }
    mocks.selectedModel = cloudModel

    render(<ChatComposer topic={topic} onSend={vi.fn()} suggestSubscriptionModel />)
    render(<>{mocks.surfaceProps?.queueContent}</>)
    const notice = screen.getByRole('status')
    fireEvent.click(within(notice).getByRole('button', { name: 'chat.input.subscription_notice.switch' }))
    fireEvent.click(await within(notice).findByText('select model 2'))

    expect(mocks.setModel).toHaveBeenCalledWith(cloudModel, {})
  })

  it('switches the assistant model from the provider-failure notice while multi-select is on', async () => {
    const cloudModel = { ...modelB, id: 'cherryai-subscription::cloud' as const, providerId: 'cherryai-subscription' }
    mocks.selectedModel = cloudModel

    render(<ChatComposer topic={topic} onSend={vi.fn()} useMentionedModelSelector suggestSubscriptionModel />)
    fireEvent.click(screen.getByText('toggle model multi select'))
    render(<>{mocks.surfaceProps?.queueContent}</>)
    const notice = screen.getByRole('status')
    fireEvent.click(within(notice).getByRole('button', { name: 'chat.input.subscription_notice.switch' }))
    fireEvent.click(await within(notice).findByText('select model 2'))

    expect(mocks.setModel).toHaveBeenCalledWith(cloudModel, {})
    expect(cacheService.get('chat.composer_draft.topic-1')).toMatchObject({
      mentionedModelIds: [cloudModel.id],
      modelMultiSelectMode: false
    })
  })

  it('withholds the provider-failure notice while an edit locks the model selection', async () => {
    const message = {
      id: 'message-1',
      role: 'user',
      topicId: topic.id,
      createdAt: '2026-01-01T00:00:00.000Z',
      status: 'success'
    } as const

    render(
      <MessageEditingProvider>
        <StartEditingWithLockedModelsOnMount
          message={message as any}
          parts={[{ type: 'text', text: 'old prompt' }] as any[]}
          lockedMentionedModels={[model, modelB]}
        />
        <ChatComposer topic={topic} onSend={vi.fn()} useMentionedModelSelector suggestSubscriptionModel />
      </MessageEditingProvider>
    )
    await waitFor(() => expect(mocks.surfaceProps?.editingState?.messageId).toBe('message-1'))
    render(<>{mocks.surfaceProps?.queueContent}</>)

    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })

  it('suggests a subscription after a provider ran out of quota, until the user sends or moves to Cherry Cloud', () => {
    const queueHasNotice = () => {
      const { unmount } = render(<>{mocks.surfaceProps?.queueContent}</>)
      const shown = screen.queryByTestId('provider-quota-notice') !== null
      unmount()
      return shown
    }

    const { rerender } = render(<ChatComposer topic={topic} onSend={vi.fn()} providerQuotaExhausted />)
    expect(queueHasNotice()).toBe(true)

    mocks.topicPending = true
    rerender(<ChatComposer topic={topic} onSend={vi.fn()} providerQuotaExhausted />)
    expect(queueHasNotice()).toBe(false)

    mocks.topicPending = false
    mocks.model = {
      ...model,
      id: createUniqueModelId('cherryai-subscription', 'qwen'),
      providerId: 'cherryai-subscription'
    }
    rerender(<ChatComposer topic={topic} onSend={vi.fn()} providerQuotaExhausted />)
    expect(queueHasNotice()).toBe(false)
  })

  it('appends a screenshot and its message to the draft without sending', async () => {
    const onSend = vi.fn()
    const metadata = {
      imageUrl: 'cherry-media://image/capture',
      name: 'capture.png',
      origin_name: 'capture.png',
      ext: '.png',
      size: 42,
      type: 'image'
    }
    render(<ChatComposer topic={topic} onSend={onSend} />)
    act(() => mocks.surfaceProps?.onTextChange('Existing draft'))
    await act(async () => {
      mocks.eventListeners.get('chat.screenshot.attachment')?.({
        ...metadata,
        text: 'Explain this',
        scopeKey: ipcRequestMock.mock.calls.findLast(([route]) => route === 'chat.screenshot.target')?.[1].scopeKey,
        deliveryId: 'capture-1'
      })
    })
    expect(mocks.surfaceProps?.text).toBe('Existing draft\nExplain this')
    expect(mocks.files).toEqual([expect.objectContaining({ blob: expect.any(Blob), type: 'image' })])
    expect(onSend).not.toHaveBeenCalled()
    await act(async () => {
      mocks.eventListeners.get('chat.screenshot.attachment')?.({
        ...metadata,
        text: 'Explain this',
        scopeKey: ipcRequestMock.mock.calls.findLast(([route]) => route === 'chat.screenshot.target')?.[1].scopeKey,
        deliveryId: 'capture-1'
      })
    })
    expect(mocks.files).toHaveLength(1)
    expect(mocks.surfaceProps?.text).toBe('Existing draft\nExplain this')
    await act(async () => {
      mocks.eventListeners.get('chat.screenshot.attachment')?.({
        imageUrl: metadata.imageUrl,
        text: 'Wrong chat',
        scopeKey: 'another-topic'
      })
    })
    expect(mocks.surfaceProps?.text).toBe('Existing draft\nExplain this')
    expect(mocks.files).toHaveLength(1)
  })
  it('rejects a screenshot when its receiver changes while media is loading', async () => {
    const loading = createDeferred<Response>()
    vi.mocked(fetch).mockReturnValueOnce(loading.promise)
    const message = { id: 'edit-target', role: 'user', topicId: topic.id, createdAt: '2026-01-01', status: 'success' }
    render(
      <MessageEditingProvider>
        <StartEditingButton message={message} parts={[{ type: 'text', text: 'Old message' }]} />
        <ChatComposer topic={topic} onSend={vi.fn()} />
      </MessageEditingProvider>
    )
    const scopeKey = ipcRequestMock.mock.calls.findLast(([route]) => route === 'chat.screenshot.target')?.[1].scopeKey
    act(() =>
      mocks.eventListeners.get('chat.screenshot.attachment')?.({
        deliveryId: 'loading-capture',
        scopeKey,
        imageUrl: 'cherry-media://image/capture',
        name: 'capture.png',
        size: 42,
        text: 'Wrong draft'
      })
    )
    fireEvent.click(screen.getByRole('button', { name: 'start editing' }))
    await waitFor(() => expect(mocks.surfaceProps?.editingState?.messageId).toBe('edit-target'))
    await act(async () =>
      loading.resolve({
        ok: true,
        blob: async () => new Blob([new Uint8Array(42)], { type: 'image/png' })
      } as Response)
    )
    expect(mocks.files).toHaveLength(0)
    expect(mocks.surfaceProps?.text).toBe('Old message')
    expect(ipcRequestMock).toHaveBeenCalledWith('chat.screenshot.received', {
      deliveryId: 'loading-capture',
      accepted: false
    })
  })

  it('rejects a screenshot message that would overflow without adding its image', async () => {
    render(<ChatComposer topic={topic} onSend={vi.fn()} />)
    act(() => mocks.surfaceProps?.onTextChange('a'.repeat(39995)))
    const scopeKey = ipcRequestMock.mock.calls.findLast(([route]) => route === 'chat.screenshot.target')?.[1].scopeKey
    await act(async () => {
      mocks.eventListeners.get('chat.screenshot.attachment')?.({
        deliveryId: 'overflow',
        imageUrl: 'cherry-media://image/capture',
        name: 'capture.png',
        size: 42,
        text: 'Explain this',
        scopeKey
      })
    })
    expect(mocks.surfaceProps?.text).toBe('a'.repeat(39995))
    expect(mocks.files).toHaveLength(0)
    expect(ipcRequestMock).toHaveBeenCalledWith('chat.screenshot.received', { deliveryId: 'overflow', accepted: false })
  })

  it.each(['', 'Explain this'])(
    'rejects capture during direct send and accepts a retry afterward (%j)',
    async (text) => {
      const pendingSend = createDeferred<boolean>()
      const onSend = vi.fn(() => pendingSend.promise)
      mocks.getDraft.mockImplementation((surfaceProps?: ComposerSurfaceProps) => ({
        text: surfaceProps?.text ?? '',
        tokens: surfaceProps?.draftTokens?.map(serializeComposerToken) ?? []
      }))
      render(<ChatComposer topic={topic} onSend={onSend} />)
      act(() => mocks.surfaceProps?.onTextChange('Original draft'))
      let sending: Promise<unknown> | undefined
      act(() => {
        sending = Promise.resolve(mocks.surfaceProps?.onSendDraft({ text: 'Original draft', tokens: [] }))
      })
      await waitFor(() => expect(onSend).toHaveBeenCalledOnce())
      const capture = {
        deliveryId: `pending-send-${text}`,
        imageUrl: 'cherry-media://image/capture',
        name: 'capture.png',
        size: 42,
        text,
        scopeKey: ipcRequestMock.mock.calls.findLast(([route]) => route === 'chat.screenshot.target')?.[1].scopeKey
      }
      await act(async () => mocks.eventListeners.get('chat.screenshot.attachment')?.(capture))
      expect(mocks.files).toHaveLength(0)
      expect(mocks.surfaceProps?.text).toBe('Original draft')
      expect(ipcRequestMock).toHaveBeenCalledWith('chat.screenshot.received', {
        deliveryId: capture.deliveryId,
        accepted: false
      })
      await act(async () => {
        pendingSend.resolve(true)
        await sending
      })
      expect(mocks.surfaceProps?.text).toBe('')
      await act(async () =>
        mocks.eventListeners.get('chat.screenshot.attachment')?.({
          ...capture,
          deliveryId: capture.deliveryId + '-retry'
        })
      )
      expect(mocks.files).toEqual([expect.objectContaining({ blob: expect.any(Blob) })])
      expect(mocks.surfaceProps?.text).toBe(text)
      expect(ipcRequestMock).toHaveBeenCalledWith('chat.screenshot.received', {
        deliveryId: capture.deliveryId + '-retry',
        accepted: true
      })
      expect(onSend).toHaveBeenCalledOnce()
    }
  )

  it('rejects a capture started before entering message editing in the same chat', async () => {
    const message = { id: 'edit-target', role: 'user', topicId: topic.id, createdAt: '2026-01-01', status: 'success' }
    render(
      <MessageEditingProvider>
        <StartEditingButton message={message} parts={[{ type: 'text', text: 'Old message' }]} />
        <ChatComposer topic={topic} onSend={vi.fn()} />
      </MessageEditingProvider>
    )
    const scopeKey = ipcRequestMock.mock.calls.findLast(([route]) => route === 'chat.screenshot.target')?.[1].scopeKey
    fireEvent.click(screen.getByRole('button', { name: 'start editing' }))
    await waitFor(() => expect(mocks.surfaceProps?.editingState?.messageId).toBe('edit-target'))
    const before = mocks.surfaceProps?.text
    await act(async () => {
      mocks.eventListeners.get('chat.screenshot.attachment')?.({
        deliveryId: 'stale-edit',
        imageUrl: 'cherry-media://image/capture',
        name: 'capture.png',
        size: 42,
        text: 'Explain this',
        scopeKey
      })
    })
    expect(mocks.files).toHaveLength(0)
    expect(mocks.surfaceProps?.text).toBe(before)
    expect(ipcRequestMock).toHaveBeenCalledWith('chat.screenshot.received', {
      deliveryId: 'stale-edit',
      accepted: false
    })
  })

  it('includes Notes results in the chat @ reference source', async () => {
    const noteItem: ComposerSuggestionItem = {
      id: 'note-reference:/notes/Daily.md',
      label: 'Daily',
      command: vi.fn()
    }
    mocks.getNoteReferenceItems.mockResolvedValue([noteItem])
    MockDataApiUtils.setCustomResponse('/search/entities', 'GET', { groups: [] })

    render(<ChatComposer topic={topic} onSend={vi.fn()} />)

    const source = mocks.surfaceProps?.suggestionSources?.find((candidate) => candidate.char === '@')
    expect(source?.title).toBe('chat.input.reference_panel.title')
    await expect(source?.items({ query: 'daily', editor: {} as never })).resolves.toEqual([noteItem])
    expect(mocks.getNoteReferenceItems).toHaveBeenCalledWith({ query: 'daily', editor: {} })
  })

  it('keeps the toolbar space reserved without showing stale usage during a reply handoff', () => {
    const onSend = vi.fn()
    const composer = (contextTokens: number | 'pending' | null) => (
      <ChatComposer
        topic={topic}
        contextUsage={contextTokens === null ? null : { contextTokens, modelId: model.id }}
        onSend={onSend}
      />
    )
    const view = render(composer(42))
    // The reserved slot is the layout contract; Electron checks its rendered width.
    const usageSlot = () => view.container.querySelector('[data-composer-context-usage]')
    const slot = usageSlot()
    expect(slot).toContainElement(screen.getByRole('meter', { name: 'agent.right_pane.info.context_usage 42%' }))

    const hint = 'chat.input.context_usage_pending'
    view.rerender(composer('pending'))
    const pending = screen.getByRole('status', { name: hint })
    expect(pending).toHaveAttribute('tabindex', '0')
    expect(slot).toContainElement(pending)
    expect(screen.queryByRole('meter')).not.toBeInTheDocument()

    view.rerender(composer(null))
    expect(usageSlot()).toBe(slot)
    expect(slot).toBeEmptyDOMElement()
    expect(screen.queryByRole('meter')).not.toBeInTheDocument()

    view.rerender(composer(53))
    expect(screen.queryByRole('status', { name: hint })).not.toBeInTheDocument()
    expect(slot).toContainElement(screen.getByRole('meter', { name: 'agent.right_pane.info.context_usage 53%' }))
  })

  it('keeps the waiting hint hidden when the model has no context window', () => {
    mocks.contextWindow = 0
    render(
      <ChatComposer topic={topic} contextUsage={{ contextTokens: 'pending', modelId: model.id }} onSend={vi.fn()} />
    )
    expect(screen.queryByRole('status', { name: 'chat.input.context_usage_pending' })).not.toBeInTheDocument()
    expect(screen.queryByRole('meter')).not.toBeInTheDocument()
  })

  it('exposes context usage as a focusable meter', () => {
    render(<ChatComposer topic={topic} contextUsage={{ contextTokens: 42, modelId: model.id }} onSend={vi.fn()} />)

    const sendAccessory = screen.getByTestId('composer-send-accessory')
    const indicator = within(sendAccessory).getByRole('meter', {
      name: 'agent.right_pane.info.context_usage 42%'
    })
    expect(indicator).toHaveAttribute('tabindex', '0')
    expect(indicator).toHaveAttribute('aria-valuenow', '42')
  })

  it('updates context usage text when the format preference changes', ({ onTestFinished }) => {
    const tooltip = vi.spyOn(ui, 'NormalTooltip').mockImplementation(({ children, content }) => (
      <>
        {children}
        {content}
      </>
    ))
    onTestFinished(() => tooltip.mockRestore())
    mocks.contextWindow = 1_048_576
    const props = {
      topic,
      contextUsage: { contextTokens: 55_198, modelId: model.id },
      onSend: vi.fn()
    }
    const view = render(<ChatComposer {...props} />)

    expect(screen.getByText('55K / 1M (5%)')).toBeInTheDocument()

    mocks.contextUsageFormat = 'exact'
    view.rerender(<ChatComposer {...props} />)

    expect(screen.getByText('55,198 / 1,048,576 (5%)')).toBeInTheDocument()
  })

  it('snapshots a newly selected reasoning effort before its assistant PATCH finishes', async () => {
    mocks.model = {
      ...model,
      capabilities: [MODEL_CAPABILITY.REASONING],
      reasoning: {
        controls: [{ kind: 'effort' as const, values: ['low' as const, 'high' as const] }],
        selectableEfforts: ['low' as const, 'high' as const]
      }
    }
    const onSend = vi.fn()
    let finishPatch: (() => void) | undefined
    mocks.updateAssistantSettings.mockReturnValue(
      new Promise<void>((resolve) => {
        finishPatch = resolve
      })
    )

    render(<ChatComposer topic={topic} onSend={onSend} />)

    act(() => mocks.speedControlProps?.onReasoningEffortChange('high'))
    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text: 'hello', tokens: [] })
    })

    expect(mocks.updateAssistantSettings).toHaveBeenCalledWith({ reasoning_effort: 'high' })
    expect(onSend).toHaveBeenCalledWith('hello', expect.objectContaining({ reasoningEffort: 'high' }))

    await act(async () => finishPatch?.())
  })

  it('persists and snapshots a newly selected service tier before its Assistant PATCH finishes', async () => {
    mocks.model = {
      ...model,
      requestControls: { serviceTier: { default: 'standard', options: ['standard', 'fast', 'flex'] } }
    }
    const onSend = vi.fn()
    mocks.updateAssistantSettings.mockReturnValue(new Promise(() => undefined))

    render(<ChatComposer topic={topic} onSend={onSend} />)

    act(() => mocks.speedControlProps?.onServiceTierChange('flex'))
    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text: 'use flex', tokens: [] })
    })

    expect(mocks.updateAssistantSettings).toHaveBeenCalledWith({ service_tier: 'flex' })
    expect(onSend).toHaveBeenCalledWith('use flex', expect.objectContaining({ serviceTier: 'flex' }))
  })

  it('submits Fast for an eligible Codex model', async () => {
    mocks.model = { ...model, providerId: 'openai-codex', supportsFastMode: true }
    const onSend = vi.fn()

    render(<ChatComposer topic={topic} onSend={onSend} />)

    act(() => mocks.speedControlProps?.onFastModeChange(true))
    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text: 'fast please', tokens: [] })
    })

    expect(onSend).toHaveBeenCalledWith('fast please', expect.objectContaining({ fastMode: true }))
  })

  it('reports updated turnOptions in onConversationControlsChange without changing new-message sends', async () => {
    mocks.model = {
      ...model,
      providerId: 'openai-codex',
      supportsFastMode: true,
      capabilities: [MODEL_CAPABILITY.REASONING],
      reasoning: {
        controls: [{ kind: 'effort' as const, values: ['low' as const, 'high' as const] }],
        selectableEfforts: ['low' as const, 'high' as const]
      },
      requestControls: { serviceTier: { default: 'standard', options: ['standard', 'fast', 'flex'] } }
    }
    const onSend = vi.fn()
    const onConversationControlsChange = vi.fn()
    mocks.updateAssistantSettings.mockReturnValue(new Promise(() => undefined))

    render(<ChatComposer topic={topic} onSend={onSend} onConversationControlsChange={onConversationControlsChange} />)

    act(() => {
      mocks.speedControlProps?.onReasoningEffortChange('high')
      mocks.speedControlProps?.onServiceTierChange('flex')
      mocks.speedControlProps?.onFastModeChange(true)
    })

    await waitFor(() => {
      expect(onConversationControlsChange).toHaveBeenLastCalledWith(
        expect.objectContaining({
          scopeKey: topic.id,
          turnOptions: { reasoningEffort: 'high', serviceTier: 'flex', fastMode: true }
        })
      )
    })

    act(() => mocks.speedControlProps?.onFastModeChange(false))

    await waitFor(() => {
      expect(onConversationControlsChange).toHaveBeenLastCalledWith(
        expect.objectContaining({
          scopeKey: topic.id,
          turnOptions: { reasoningEffort: 'high', serviceTier: 'flex', fastMode: false }
        })
      )
    })

    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text: 'follow up', tokens: [] })
    })

    expect(onSend).toHaveBeenCalledWith(
      'follow up',
      expect.objectContaining({ reasoningEffort: 'high', serviceTier: 'flex' })
    )
    expect(onSend.mock.calls[0][1]).not.toHaveProperty('fastMode')
  })

  it('submits the lower middle application tier when the model has no declared default', async () => {
    mocks.model = {
      ...model,
      capabilities: [MODEL_CAPABILITY.REASONING],
      reasoning: {
        controls: [{ kind: 'effort', values: ['none', 'low', 'high'] }],
        selectableEfforts: ['none', 'low', 'high']
      }
    }
    const onSend = vi.fn()

    render(<ChatComposer topic={topic} onSend={onSend} />)
    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text: 'match the UI', tokens: [] })
    })

    expect(onSend).toHaveBeenCalledWith('match the UI', expect.objectContaining({ reasoningEffort: 'low' }))
  })

  it('derives Fast from the explicitly submitted unlinked-home model', async () => {
    mocks.assistant = undefined
    mocks.model = undefined
    mocks.selectedModel = { ...modelB, providerId: 'openai-codex', supportsFastMode: true }
    const onSend = vi.fn()

    render(<ChatHomeComposer topic={unlinkedTopic} onSend={onSend} />)
    fireEvent.click(screen.getByText('select model 2'))

    act(() => mocks.speedControlProps?.onFastModeChange(true))
    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text: 'fast please', tokens: [] })
    })

    expect(onSend).toHaveBeenCalledWith('fast please', expect.objectContaining({ fastMode: true }))
  })

  it('hides the speed control and clears Fast for a multi-model submission', async () => {
    mocks.model = { ...model, supportsFastMode: true }
    const onSend = vi.fn()

    render(<ChatComposer topic={topic} onSend={onSend} useMentionedModelSelector />)
    await waitFor(() => expect(screen.getByTestId('chat-speed-control')).toBeInTheDocument())
    act(() => mocks.speedControlProps?.onFastModeChange(true))

    fireEvent.click(screen.getByText('toggle model multi select'))
    fireEvent.click(screen.getByText('select models 1 and 2'))

    expect(screen.queryByTestId('chat-speed-control')).not.toBeInTheDocument()
    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text: 'compare', tokens: [] })
    })
    expect(onSend).toHaveBeenCalledWith('compare', expect.not.objectContaining({ fastMode: true }))
  })

  it('sends the visible available default without persisting it, and restores the range when search is off', async () => {
    mocks.providerPreset = 'openai'
    mocks.model = {
      ...model,
      apiModelId: 'gpt-5',
      capabilities: [MODEL_CAPABILITY.REASONING, MODEL_CAPABILITY.FUNCTION_CALL],
      reasoning: { selectableEfforts: ['minimal', 'low', 'medium', 'high'] }
    }
    const onSend = vi.fn()
    const { rerender } = render(<ChatComposer topic={topic} onSend={onSend} />)
    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text: 'search on', tokens: [] })
    })
    expect(onSend).toHaveBeenLastCalledWith('search on', expect.objectContaining({ reasoningEffort: 'medium' }))
    expect(mocks.updateAssistantSettings).not.toHaveBeenCalled()

    mocks.assistant = { ...mocks.assistant, settings: { enableWebSearch: false } }
    rerender(<ChatComposer topic={topic} onSend={onSend} />)
    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text: 'search off', tokens: [] })
    })
    expect(onSend).toHaveBeenLastCalledWith('search off', expect.objectContaining({ reasoningEffort: 'low' }))
    expect(mocks.updateAssistantSettings).not.toHaveBeenCalled()
  })

  it('restores a hidden saved Minimal when client search becomes available, and accepts selecting it', async () => {
    mocks.providerPreset = 'openai'
    mocks.model = {
      ...model,
      apiModelId: 'gpt-5',
      capabilities: [MODEL_CAPABILITY.REASONING, MODEL_CAPABILITY.FUNCTION_CALL],
      reasoning: { selectableEfforts: ['minimal', 'low', 'medium', 'high'] }
    }
    mocks.webSearchProvidersLoading = true
    mocks.assistant.settings.reasoning_effort = 'minimal'
    const onSend = vi.fn()
    const { rerender } = render(<ChatComposer topic={topic} onSend={onSend} />)
    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text: 'native only', tokens: [] })
    })
    expect(onSend).toHaveBeenLastCalledWith('native only', expect.objectContaining({ reasoningEffort: 'medium' }))
    expect(mocks.updateAssistantSettings).not.toHaveBeenCalled()

    mocks.webSearchProvidersLoading = false
    const searchProvider = PRESETS_WEB_SEARCH_PROVIDERS.find((provider) => provider.id === 'tavily')!
    mocks.webSearchProviders = [
      {
        ...searchProvider,
        capabilities: [...searchProvider.capabilities],
        apiKeys: ['test-key'],
        engines: [],
        basicAuthUsername: '',
        basicAuthPassword: ''
      }
    ]
    rerender(<ChatComposer topic={topic} onSend={onSend} />)
    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text: 'client fallback', tokens: [] })
    })
    expect(onSend).toHaveBeenLastCalledWith('client fallback', expect.objectContaining({ reasoningEffort: 'minimal' }))
    expect(mocks.updateAssistantSettings).not.toHaveBeenCalled()
    act(() => mocks.speedControlProps?.onReasoningEffortChange('minimal'))
    expect(mocks.updateAssistantSettings).toHaveBeenCalledWith({ reasoning_effort: 'minimal' })
    expect(toast.warning).not.toHaveBeenCalled()
  })

  it('rolls back a local reasoning selection when its assistant PATCH fails', async () => {
    mocks.model = {
      ...model,
      capabilities: [MODEL_CAPABILITY.REASONING],
      reasoning: {
        controls: [{ kind: 'effort' as const, values: ['low' as const, 'high' as const] }],
        selectableEfforts: ['low' as const, 'high' as const]
      }
    }
    mocks.updateAssistantSettings.mockRejectedValue(new Error('write failed'))

    render(<ChatComposer topic={topic} onSend={vi.fn()} />)

    act(() => mocks.speedControlProps?.onReasoningEffortChange('high'))
    await waitFor(() => expect(mocks.speedControlProps?.reasoningEffort).toBe('default'))
  })

  it('runs clear context from the QuickPanel while the toolbar button is hidden', async () => {
    const startNewContext = vi.fn().mockResolvedValue(undefined)
    mocks.chatWrite = { pause: vi.fn(), startNewContext }

    render(<ChatComposer topic={topic} onSend={vi.fn()} />)

    const clearContextQuickPanelItem = mocks.surfaceProps?.rootPanelAdditionalItems?.find(
      (item) => item.id === 'composer:clear-context'
    )
    act(() => {
      clearContextQuickPanelItem?.action?.({} as any)
    })

    await waitFor(() => expect(startNewContext).toHaveBeenCalledOnce())
    expect(mocks.focusComposer).toHaveBeenCalledWith('end')
  })

  it('runs clear context from the toolbar when the user pins it without changing the draft', async () => {
    const startNewContext = vi.fn().mockResolvedValue(undefined)
    mocks.chatWrite = { pause: vi.fn(), startNewContext }
    mocks.pinnedToolIds = ['composer:new-conversation', 'composer:clear-context', 'thinking', 'web-search']

    render(<ChatComposer topic={topic} onSend={vi.fn()} />)

    const clearContextButton = within(screen.getByTestId('composer-left-controls')).getByRole('button', {
      name: 'chat.input.new.context'
    })

    const draftBefore = mocks.surfaceProps?.text

    fireEvent.click(clearContextButton)

    await waitFor(() => expect(startNewContext).toHaveBeenCalledOnce())
    expect(mocks.focusComposer).toHaveBeenCalledWith('end')
    expect(mocks.surfaceProps?.text).toBe(draftBefore)
  })

  it('runs clear context before a model is configured', async () => {
    const startNewContext = vi.fn().mockResolvedValue(undefined)
    mocks.chatWrite = { pause: vi.fn(), startNewContext }
    mocks.pinnedToolIds = ['composer:clear-context']
    mocks.model = undefined
    mocks.modelMissing = true

    render(<ChatComposer topic={topic} onSend={vi.fn()} />)

    fireEvent.click(
      within(screen.getByTestId('composer-left-controls')).getByRole('button', {
        name: 'chat.input.new.context'
      })
    )

    await waitFor(() => expect(startNewContext).toHaveBeenCalledOnce())
    expect(toast.error).not.toHaveBeenCalledWith('code.model_required')
  })

  it.each([
    ['streaming', true, false],
    ['awaiting approval', false, true]
  ])('disables clear context while %s', (_label, pending, awaitingApproval) => {
    const startNewContext = vi.fn().mockResolvedValue(undefined)
    mocks.chatWrite = { pause: vi.fn(), startNewContext }
    mocks.pinnedToolIds = ['composer:clear-context']
    mocks.topicPending = pending
    mocks.awaitingApproval = awaitingApproval

    render(<ChatComposer topic={topic} onSend={vi.fn()} />)

    const clearContextButton = within(screen.getByTestId('composer-left-controls')).getByRole('button', {
      name: 'chat.input.new.context'
    })
    expect(clearContextButton).toBeDisabled()

    fireEvent.click(clearContextButton)
    expect(startNewContext).not.toHaveBeenCalled()
  })

  it('reflects a clear-context operation started outside the composer', () => {
    const startNewContext = vi.fn().mockResolvedValue(undefined)
    mocks.chatWrite = { pause: vi.fn(), startNewContext, canStartNewContext: false }
    mocks.pinnedToolIds = ['composer:clear-context']

    render(<ChatComposer topic={topic} onSend={vi.fn()} />)

    const clearContextButton = within(screen.getByTestId('composer-left-controls')).getByRole('button', {
      name: 'chat.input.new.context'
    })
    expect(clearContextButton).toBeDisabled()
  })

  it('keeps clear context disabled until its write finishes', async () => {
    const deferred = createDeferred<void>()
    const startNewContext = vi.fn(() => deferred.promise)
    mocks.chatWrite = { pause: vi.fn(), startNewContext }
    mocks.pinnedToolIds = ['composer:clear-context']

    render(<ChatComposer topic={topic} onSend={vi.fn()} />)

    const clearContextButton = within(screen.getByTestId('composer-left-controls')).getByRole('button', {
      name: 'chat.input.new.context'
    })
    fireEvent.click(clearContextButton)

    await waitFor(() => expect(clearContextButton).toBeDisabled())

    await act(async () => deferred.resolve())
    await waitFor(() => expect(clearContextButton).toBeEnabled())
  })

  it('runs clear context from Cmd/Ctrl+K command registration', async () => {
    const startNewContext = vi.fn().mockResolvedValue(undefined)
    mocks.chatWrite = { pause: vi.fn(), startNewContext }

    render(<ChatComposer topic={topic} onSend={vi.fn()} />)

    act(() => mocks.commandHandlers.get('chat.context.toggle_new')?.())

    await waitFor(() => expect(startNewContext).toHaveBeenCalledOnce())
    expect(mocks.focusComposer).toHaveBeenCalledWith('end')
  })

  it('focuses only the current topic composer from the focus event', async () => {
    render(<ChatComposer topic={topic} onSend={vi.fn()} />)

    await waitFor(() => {
      expect(mocks.eventOn).toHaveBeenCalledWith('FOCUS_CHAT_COMPOSER', expect.any(Function))
    })

    act(() => {
      mocks.eventListeners.get('FOCUS_CHAT_COMPOSER')?.({ topicId: 'other-topic' })
    })
    expect(mocks.focusComposer).not.toHaveBeenCalled()

    act(() => {
      mocks.eventListeners.get('FOCUS_CHAT_COMPOSER')?.({ topicId: 'topic-1' })
    })
    expect(mocks.focusComposer).toHaveBeenCalledTimes(1)
  })

  it('adds a generated image reference only to its matching image-capable topic composer', async () => {
    mocks.model = { ...model, capabilities: [MODEL_CAPABILITY.IMAGE_RECOGNITION] }
    const onConversationControlsChange = vi.fn()
    render(<ChatComposer topic={topic} onSend={vi.fn()} onConversationControlsChange={onConversationControlsChange} />)

    await waitFor(() => {
      expect(mocks.eventListeners.has('ADD_CHAT_COMPOSER_IMAGE_REFERENCE')).toBe(true)
      expect(onConversationControlsChange).toHaveBeenLastCalledWith(
        expect.objectContaining({ supportsImageInput: true })
      )
    })
    const addReference = mocks.eventListeners.get('ADD_CHAT_COMPOSER_IMAGE_REFERENCE')! as (
      payload: unknown
    ) => Promise<void>

    await act(async () => {
      await addReference({
        topicId: 'other-topic',
        url: 'data:image/png;base64,AAAA',
        name: 'generated.png'
      })
    })
    expect(mocks.files).toEqual([])

    await act(async () => {
      await addReference({
        topicId: topic.id,
        url: 'data:image/png;base64,AAAA',
        name: 'generated.png'
      })
    })
    expect(mocks.setFiles).toHaveBeenCalled()
    expect(mocks.files).toMatchObject([
      {
        name: 'generated',
        origin_name: 'generated.png',
        size: 3,
        ext: '.png',
        type: 'image'
      }
    ])
    expect(mocks.files?.[0].blob).toBeInstanceOf(Blob)
  })

  it('adds a generated image to the edited message without changing the ordinary draft', async () => {
    mocks.model = { ...model, capabilities: [MODEL_CAPABILITY.IMAGE_RECOGNITION] }
    const message = { id: 'edit-target', role: 'user', topicId: topic.id, createdAt: '2026-01-01', status: 'success' }
    render(
      <MessageEditingProvider>
        <StartEditingButton message={message} parts={[{ type: 'text', text: 'Edited' }]} />
        <ChatComposer topic={topic} onSend={vi.fn()} />
      </MessageEditingProvider>
    )
    act(() => mocks.surfaceProps?.onTextChange('Unsent'))
    fireEvent.click(screen.getByRole('button', { name: 'start editing' }))
    expect(mocks.surfaceProps?.text).toBe('Edited')
    await act(async () =>
      mocks.eventListeners.get('ADD_CHAT_COMPOSER_IMAGE_REFERENCE')?.({
        topicId: topic.id,
        url: 'data:image/png;base64,AAAA',
        name: 'generated.png'
      })
    )
    expect(mocks.files).toMatchObject([{ origin_name: 'generated.png' }])
    act(() => mocks.surfaceProps?.editingState?.onCancel())
    expect(mocks.surfaceProps?.text).toBe('Unsent')
    expect(mocks.files).toEqual([])
  })

  it('inserts quoted selected text as a quote token from the main-window quote IPC', async () => {
    vi.mocked(cacheService.get).mockReturnValue({
      text: 'Existing draft',
      tokens: [],
      files: [],
      knowledgeBaseIds: []
    })

    render(<ChatComposer topic={topic} onSend={vi.fn()} />)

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

  it('updates the topic assistant from the composer toolbar', () => {
    render(<ChatComposer topic={topic} onSend={vi.fn()} />)

    fireEvent.click(screen.getByText('select assistant 2'))

    expect(mocks.updateTopic).toHaveBeenCalledWith('topic-1', { assistantId: 'assistant-2' })
  })

  it('updates the assistant model from the composer toolbar', () => {
    render(<ChatComposer topic={topic} onSend={vi.fn()} />)

    fireEvent.click(screen.getByText('select model 2'))

    expect(mocks.setModel).toHaveBeenCalledWith(modelB, {})
  })

  it('filters reranker models from the composer model selector', () => {
    const rerankerModel = { ...modelB, capabilities: [MODEL_CAPABILITY.RERANK] }

    render(<ChatComposer topic={topic} onSend={vi.fn()} />)

    expect(mocks.modelSelectorProps.at(-1)?.filter?.(rerankerModel)).toBe(false)
  })

  // The composer no longer duplicates the web-search reconciliation: `setModel` does it with an
  // ungated providers list, while the composer's own list is deferred and empty here.

  it('uses mentioned-model multi-select when requested by the composer toolbar', () => {
    render(<ChatComposer topic={topic} onSend={vi.fn()} useMentionedModelSelector />)

    fireEvent.click(screen.getByText('toggle model multi select'))
    fireEvent.click(screen.getByText('select models 1 and 2'))

    expect(mocks.setMentionedModels).toHaveBeenCalledWith([model, modelB])
    expect(mocks.setModel).not.toHaveBeenCalled()
  })

  it('sends a reopened draft to the provider selected before closing the topic', async () => {
    const cache = createMockCacheService()
    vi.mocked(cacheService.get).mockImplementation(cache.get)
    vi.mocked(cacheService.set).mockImplementation(cache.set)
    mocks.getDraft.mockImplementation((props?: ComposerSurfaceProps) => ({ text: props?.text ?? '', tokens: [] }))
    const selected = { ...modelB, providerId: 'other', id: 'other::model-b' as const }
    mocks.selectedModel = selected
    mocks.modelsRecords = [model, selected]
    const onSend = vi.fn()
    const composer = <ChatHomeComposer topic={topic} onSend={onSend} lastUsedModelId={model.id} />
    const view = render(composer)
    fireEvent.click(screen.getByText('select model 2'))
    expect(mocks.setModel).toHaveBeenCalledWith(selected, {})

    // The assistant query catches up with the selection before the draft is saved.
    mocks.assistant = { ...mocks.assistant, modelId: selected.id }
    mocks.model = selected
    view.rerender(<ChatHomeComposer topic={topic} onSend={onSend} lastUsedModelId={model.id} />)
    expect(mocks.mentionedModels).toEqual([])
    expect(readChatDraftPresence(topic.id)).toBe(false)
    act(() => mocks.surfaceProps?.onTextChange('send on reopen'))
    view.unmount()

    mocks.mentionedModels = []
    render(composer)
    expect(mocks.surfaceProps?.text).toBe('send on reopen')
    await waitFor(() => expect(screen.getByTestId('composer-send-accessory')).toHaveTextContent('Model B'))
    await mocks.surfaceProps?.onSendDraft({ text: 'send on reopen', tokens: [] })
    expect(onSend).toHaveBeenCalledWith('send on reopen', expect.objectContaining({ mentionedModels: [selected.id] }))
  })

  it('clears draft presence immediately after sending a reopened single-model draft and stays cleared on reopen', async () => {
    const cache = createMockCacheService()
    vi.mocked(cacheService.get).mockImplementation(cache.get)
    vi.mocked(cacheService.set).mockImplementation(cache.set)
    vi.mocked(cacheService.subscribe).mockImplementation(cache.subscribe)
    mocks.getDraft.mockImplementation((props?: ComposerSurfaceProps) => ({ text: props?.text ?? '', tokens: [] }))
    const selected = { ...modelB, providerId: 'other', id: 'other::model-b' as const }
    mocks.selectedModel = selected
    mocks.modelsRecords = [model, selected]
    const onSend = vi.fn().mockResolvedValue(undefined)
    const composer = <ChatHomeComposer topic={topic} onSend={onSend} lastUsedModelId={model.id} />
    const view = render(composer)

    fireEvent.click(screen.getByText('select model 2'))
    mocks.assistant = { ...mocks.assistant, modelId: selected.id }
    mocks.model = selected
    view.rerender(<ChatHomeComposer topic={topic} onSend={onSend} lastUsedModelId={model.id} />)
    act(() => mocks.surfaceProps?.onTextChange('send on reopen'))
    await waitFor(() =>
      expect(cache.get('chat.composer_draft.topic-1')).toMatchObject({
        text: 'send on reopen',
        mentionedModelIds: [selected.id]
      })
    )
    view.unmount()

    mocks.mentionedModels = []
    const reopened = render(composer)
    await waitFor(() => expect(screen.getByTestId('composer-send-accessory')).toHaveTextContent('Model B'))
    expect(mocks.surfaceProps?.text).toBe('send on reopen')
    expect(readChatDraftPresence(topic.id)).toBe(true)

    const snapshots: boolean[] = []
    const unsubscribe = subscribeChatDraftCache(topic.id, () => {
      snapshots.push(readChatDraftPresence(topic.id))
    })
    try {
      await act(async () => {
        await mocks.surfaceProps?.onSendDraft({ text: 'send on reopen', tokens: [] })
      })

      expect(onSend).toHaveBeenCalledWith('send on reopen', expect.objectContaining({ mentionedModels: [selected.id] }))
      expect(snapshots).toContain(false)
      expect(snapshots.at(-1)).toBe(false)
      expect(readChatDraftPresence(topic.id)).toBe(false)
      expect(cache.get('chat.composer_draft.topic-1')).toMatchObject({
        text: '',
        mentionedModelIds: [],
        modelMultiSelectMode: false
      })
      expect(screen.getByTestId('composer-send-accessory')).toHaveTextContent('Model B')

      reopened.unmount()
      expect(readChatDraftPresence(topic.id)).toBe(false)

      mocks.mentionedModels = []
      render(<ChatHomeComposer topic={topic} onSend={onSend} lastUsedModelId={selected.id} />)
      expect(mocks.surfaceProps?.text).toBe('')
      expect(mocks.surfaceProps?.sendDisabled).toBe(true)
      expect(readChatDraftPresence(topic.id)).toBe(false)
    } finally {
      unsubscribe()
    }
  })

  it('preserves a reopened single-model draft when text is edited without sending', async () => {
    const cache = createMockCacheService()
    vi.mocked(cacheService.get).mockImplementation(cache.get)
    vi.mocked(cacheService.set).mockImplementation(cache.set)
    mocks.getDraft.mockImplementation((props?: ComposerSurfaceProps) => ({ text: props?.text ?? '', tokens: [] }))
    const selected = { ...modelB, providerId: 'other', id: 'other::model-b' as const }
    mocks.selectedModel = selected
    mocks.modelsRecords = [model, selected]
    const onSend = vi.fn()
    const composer = <ChatHomeComposer topic={topic} onSend={onSend} lastUsedModelId={model.id} />
    const view = render(composer)

    fireEvent.click(screen.getByText('select model 2'))
    mocks.assistant = { ...mocks.assistant, modelId: selected.id }
    mocks.model = selected
    view.rerender(<ChatHomeComposer topic={topic} onSend={onSend} lastUsedModelId={model.id} />)
    act(() => mocks.surfaceProps?.onTextChange('send on reopen'))
    await waitFor(() =>
      expect(cache.get('chat.composer_draft.topic-1')).toMatchObject({
        text: 'send on reopen',
        mentionedModelIds: [selected.id]
      })
    )
    view.unmount()

    mocks.mentionedModels = []
    const reopened = render(composer)
    await waitFor(() => expect(screen.getByTestId('composer-send-accessory')).toHaveTextContent('Model B'))
    act(() => mocks.surfaceProps?.onTextChange('edited before closing again'))
    await waitFor(() =>
      expect(cache.get('chat.composer_draft.topic-1')).toMatchObject({
        text: 'edited before closing again',
        mentionedModelIds: [selected.id]
      })
    )
    expect(readChatDraftPresence(topic.id)).toBe(true)
    reopened.unmount()

    mocks.mentionedModels = []
    render(composer)
    expect(mocks.surfaceProps?.text).toBe('edited before closing again')
    await waitFor(() => expect(screen.getByTestId('composer-send-accessory')).toHaveTextContent('Model B'))
    expect(readChatDraftPresence(topic.id)).toBe(true)
  })

  it('clears the originating single-model draft when switching topics during an in-flight send', async () => {
    const cache = createMockCacheService()
    vi.mocked(cacheService.get).mockImplementation(cache.get)
    vi.mocked(cacheService.set).mockImplementation(cache.set)
    mocks.getDraft.mockImplementation((props?: ComposerSurfaceProps) => ({ text: props?.text ?? '', tokens: [] }))
    const selected = { ...modelB, providerId: 'other', id: 'other::model-b' as const }
    mocks.selectedModel = selected
    mocks.modelsRecords = [model, selected]
    const sendGate = createDeferred<void>()
    const onSend = vi.fn(() => sendGate.promise)
    const topicTwo = { ...topic, id: 'topic-2' }
    const view = render(<ChatHomeComposer topic={topic} onSend={onSend} lastUsedModelId={model.id} />)

    fireEvent.click(screen.getByText('select model 2'))
    mocks.assistant = { ...mocks.assistant, modelId: selected.id }
    mocks.model = selected
    view.rerender(<ChatHomeComposer topic={topic} onSend={onSend} lastUsedModelId={model.id} />)
    act(() => mocks.surfaceProps?.onTextChange('send on reopen'))
    await waitFor(() =>
      expect(cache.get('chat.composer_draft.topic-1')).toMatchObject({
        text: 'send on reopen',
        mentionedModelIds: [selected.id]
      })
    )
    view.unmount()

    mocks.mentionedModels = []
    const reopened = render(<ChatHomeComposer topic={topic} onSend={onSend} lastUsedModelId={model.id} />)
    await waitFor(() => expect(screen.getByTestId('composer-send-accessory')).toHaveTextContent('Model B'))

    let sendPromise!: Promise<void>
    act(() => {
      sendPromise = mocks.surfaceProps!.onSendDraft({ text: 'send on reopen', tokens: [] }) as Promise<void>
    })
    reopened.rerender(<ChatHomeComposer topic={topicTwo} onSend={onSend} lastUsedModelId={model.id} />)
    act(() => mocks.surfaceProps?.onTextChange('draft on topic 2'))
    await waitFor(() => expect(readChatDraftPresence('topic-2')).toBe(true))

    await act(async () => {
      sendGate.resolve()
      await sendPromise
    })

    expect(cache.get('chat.composer_draft.topic-1')).toMatchObject({
      text: '',
      mentionedModelIds: []
    })
    expect(readChatDraftPresence('topic-1')).toBe(false)
    expect(readChatDraftPresence('topic-2')).toBe(true)
  })

  it('drops draft presence and cached model selection when clearing text on a reopened single-model draft', async () => {
    const cache = createMockCacheService()
    vi.mocked(cacheService.get).mockImplementation(cache.get)
    vi.mocked(cacheService.set).mockImplementation(cache.set)
    mocks.getDraft.mockImplementation((props?: ComposerSurfaceProps) => ({ text: props?.text ?? '', tokens: [] }))
    const selected = { ...modelB, providerId: 'other', id: 'other::model-b' as const }
    mocks.selectedModel = selected
    mocks.modelsRecords = [model, selected]
    const composer = <ChatHomeComposer topic={topic} onSend={vi.fn()} lastUsedModelId={model.id} />
    const view = render(composer)

    fireEvent.click(screen.getByText('select model 2'))
    mocks.assistant = { ...mocks.assistant, modelId: selected.id }
    mocks.model = selected
    view.rerender(composer)
    act(() => mocks.surfaceProps?.onTextChange('send on reopen'))
    await waitFor(() =>
      expect(cache.get('chat.composer_draft.topic-1')).toMatchObject({
        text: 'send on reopen',
        mentionedModelIds: [selected.id]
      })
    )
    view.unmount()

    mocks.mentionedModels = []
    render(composer)
    await waitFor(() => expect(screen.getByTestId('composer-send-accessory')).toHaveTextContent('Model B'))
    expect(readChatDraftPresence(topic.id)).toBe(true)

    act(() => mocks.surfaceProps?.onTextChange(''))
    await waitFor(() => expect(readChatDraftPresence(topic.id)).toBe(false))
    expect(cache.get('chat.composer_draft.topic-1')).toMatchObject({
      text: '',
      mentionedModelIds: []
    })
  })

  it('preserves a reopened single-model draft model when closing during an earlier message edit', async () => {
    const cache = createMockCacheService()
    vi.mocked(cacheService.get).mockImplementation(cache.get)
    vi.mocked(cacheService.set).mockImplementation(cache.set)
    vi.mocked(cacheService.subscribe).mockImplementation(cache.subscribe)
    mocks.getDraft.mockImplementation((props?: ComposerSurfaceProps) => ({ text: props?.text ?? '', tokens: [] }))
    const selected = { ...modelB, providerId: 'other', id: 'other::model-b' as const }
    mocks.selectedModel = selected
    mocks.modelsRecords = [model, selected]
    const onSend = vi.fn().mockResolvedValue(undefined)
    const view = render(<ChatHomeComposer topic={topic} onSend={onSend} lastUsedModelId={model.id} />)

    fireEvent.click(screen.getByText('select model 2'))
    mocks.assistant = { ...mocks.assistant, modelId: selected.id }
    mocks.model = selected
    view.rerender(<ChatHomeComposer topic={topic} onSend={onSend} lastUsedModelId={model.id} />)
    act(() => mocks.surfaceProps?.onTextChange('send on reopen'))
    await waitFor(() =>
      expect(cache.get('chat.composer_draft.topic-1')).toMatchObject({
        text: 'send on reopen',
        mentionedModelIds: [selected.id]
      })
    )
    view.unmount()

    mocks.mentionedModels = []
    const earlierMessage = {
      id: 'earlier-msg-1',
      role: 'user',
      topicId: topic.id,
      createdAt: '2026-01-01T00:00:00.000Z',
      status: 'success'
    } as const
    const reopened = render(
      <MessageEditingProvider>
        <StartEditingButton message={earlierMessage} parts={[{ type: 'text', text: 'earlier message' }]} />
        <ChatHomeComposer topic={topic} onSend={onSend} lastUsedModelId={model.id} />
      </MessageEditingProvider>
    )
    await waitFor(() => expect(screen.getByTestId('composer-send-accessory')).toHaveTextContent('Model B'))
    expect(mocks.surfaceProps?.text).toBe('send on reopen')

    fireEvent.click(screen.getByRole('button', { name: 'start editing' }))
    await waitFor(() => expect(mocks.surfaceProps?.editingState?.messageId).toBe('earlier-msg-1'))
    expect(readChatDraftPresence(topic.id)).toBe(true)

    reopened.unmount()
    expect(cache.get('chat.composer_draft.topic-1')).toMatchObject({
      text: 'send on reopen',
      mentionedModelIds: [selected.id],
      modelMultiSelectMode: false
    })

    mocks.mentionedModels = []
    // Simulate a fresh renderer process on app reopen (in-memory edit sessions do not persist across restarts).
    messageEditingSessionService.clearAll()
    render(<ChatHomeComposer topic={topic} onSend={onSend} lastUsedModelId={model.id} />)
    expect(mocks.surfaceProps?.text).toBe('send on reopen')
    await waitFor(() => expect(screen.getByTestId('composer-send-accessory')).toHaveTextContent('Model B'))
    expect(readChatDraftPresence(topic.id)).toBe(true)

    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text: 'send on reopen', tokens: [] })
    })
    expect(onSend).toHaveBeenCalledWith('send on reopen', expect.objectContaining({ mentionedModels: [selected.id] }))
    expect(readChatDraftPresence(topic.id)).toBe(false)
    expect(cache.get('chat.composer_draft.topic-1')).toMatchObject({
      text: '',
      mentionedModelIds: [],
      modelMultiSelectMode: false
    })
  })

  it('retains the visible model when enabling multi-select on a reopened single-model draft', async () => {
    const cache = createMockCacheService()
    vi.mocked(cacheService.get).mockImplementation(cache.get)
    vi.mocked(cacheService.set).mockImplementation(cache.set)
    vi.mocked(cacheService.subscribe).mockImplementation(cache.subscribe)
    mocks.getDraft.mockImplementation((props?: ComposerSurfaceProps) => ({ text: props?.text ?? '', tokens: [] }))
    const selected = { ...modelB, providerId: 'other', id: 'other::model-b' as const }
    mocks.selectedModel = selected
    mocks.modelsRecords = [model, selected]
    const onSend = vi.fn().mockResolvedValue(undefined)
    const composer = <ChatHomeComposer topic={topic} onSend={onSend} lastUsedModelId={model.id} />
    const view = render(composer)

    fireEvent.click(screen.getByText('select model 2'))
    mocks.assistant = { ...mocks.assistant, modelId: selected.id }
    mocks.model = selected
    view.rerender(composer)
    act(() => mocks.surfaceProps?.onTextChange('send on reopen'))
    await waitFor(() =>
      expect(cache.get('chat.composer_draft.topic-1')).toMatchObject({
        text: 'send on reopen',
        mentionedModelIds: [selected.id]
      })
    )
    view.unmount()

    mocks.mentionedModels = []
    const reopened = render(composer)
    await waitFor(() => expect(screen.getByTestId('composer-send-accessory')).toHaveTextContent('Model B'))

    fireEvent.click(screen.getByText('toggle model multi select'))
    await waitFor(() => {
      expect(screen.getByTestId('model-selector')).toHaveAttribute('data-multi-select-mode', 'true')
      expect(screen.getByTestId('model-selector')).toHaveAttribute('data-value-count', '1')
      expect(screen.getByTestId('composer-send-accessory')).toHaveTextContent('Model B')
      expect(cache.get('chat.composer_draft.topic-1')).toMatchObject({
        text: 'send on reopen',
        mentionedModelIds: [selected.id],
        modelMultiSelectMode: true
      })
    })
    reopened.unmount()

    mocks.mentionedModels = []
    render(composer)
    await waitFor(() => {
      expect(screen.getByTestId('model-selector')).toHaveAttribute('data-multi-select-mode', 'true')
      expect(screen.getByTestId('model-selector')).toHaveAttribute('data-value-count', '1')
      expect(screen.getByTestId('composer-send-accessory')).toHaveTextContent('Model B')
    })
    expect(mocks.surfaceProps?.text).toBe('send on reopen')
    expect(mocks.surfaceProps?.sendDisabled).toBe(false)

    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text: 'send on reopen', tokens: [] })
    })
    expect(onSend).toHaveBeenCalledWith('send on reopen', expect.objectContaining({ mentionedModels: [selected.id] }))
  })

  it('clears draft presence when sending a reopened single-model draft after canceling an earlier message edit', async () => {
    const cache = createMockCacheService()
    vi.mocked(cacheService.get).mockImplementation(cache.get)
    vi.mocked(cacheService.set).mockImplementation(cache.set)
    vi.mocked(cacheService.subscribe).mockImplementation(cache.subscribe)
    mocks.getDraft.mockImplementation((props?: ComposerSurfaceProps) => ({ text: props?.text ?? '', tokens: [] }))
    const selected = { ...modelB, providerId: 'other', id: 'other::model-b' as const }
    mocks.selectedModel = selected
    mocks.modelsRecords = [model, selected]
    const onSend = vi.fn().mockResolvedValue(undefined)
    const view = render(<ChatHomeComposer topic={topic} onSend={onSend} lastUsedModelId={model.id} />)

    fireEvent.click(screen.getByText('select model 2'))
    mocks.assistant = { ...mocks.assistant, modelId: selected.id }
    mocks.model = selected
    view.rerender(<ChatHomeComposer topic={topic} onSend={onSend} lastUsedModelId={model.id} />)
    act(() => mocks.surfaceProps?.onTextChange('send on reopen'))
    await waitFor(() =>
      expect(cache.get('chat.composer_draft.topic-1')).toMatchObject({
        text: 'send on reopen',
        mentionedModelIds: [selected.id]
      })
    )
    view.unmount()

    mocks.mentionedModels = []
    const earlierMessage = {
      id: 'earlier-msg-2',
      role: 'user',
      topicId: topic.id,
      createdAt: '2026-01-01T00:00:00.000Z',
      status: 'success'
    } as const
    render(
      <MessageEditingProvider>
        <StartEditingButton message={earlierMessage} parts={[{ type: 'text', text: 'earlier message' }]} />
        <ChatHomeComposer topic={topic} onSend={onSend} lastUsedModelId={model.id} />
      </MessageEditingProvider>
    )
    await waitFor(() => expect(screen.getByTestId('composer-send-accessory')).toHaveTextContent('Model B'))

    fireEvent.click(screen.getByRole('button', { name: 'start editing' }))
    await waitFor(() => expect(mocks.surfaceProps?.editingState?.messageId).toBe('earlier-msg-2'))

    act(() => {
      mocks.surfaceProps?.editingState?.onCancel()
    })
    await waitFor(() => expect(mocks.surfaceProps?.editingState).toBeUndefined())
    expect(mocks.surfaceProps?.text).toBe('send on reopen')
    expect(screen.getByTestId('composer-send-accessory')).toHaveTextContent('Model B')

    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text: 'send on reopen', tokens: [] })
    })
    expect(onSend).toHaveBeenCalledWith('send on reopen', expect.objectContaining({ mentionedModels: [selected.id] }))
    expect(readChatDraftPresence(topic.id)).toBe(false)
    expect(cache.get('chat.composer_draft.topic-1')).toMatchObject({
      text: '',
      mentionedModelIds: [],
      modelMultiSelectMode: false
    })
  })

  it('still accepts a different model pushed by the assistant', async () => {
    const view = render(<ChatHomeComposer topic={topic} onSend={vi.fn()} />)
    fireEvent.click(screen.getByText('select model 2'))
    mocks.model = { ...modelB, id: 'other::model-c', name: 'Model C' }
    view.rerender(<ChatHomeComposer topic={topic} onSend={vi.fn()} />)
    await waitFor(() => expect(screen.getByTestId('composer-send-accessory')).toHaveTextContent('Model C'))
    expect(mocks.setMentionedModels).toHaveBeenLastCalledWith([])
  })

  it('restores the topic model selection without keeping unavailable models', async () => {
    MockCacheUtils.setInitialState({
      memory: [
        [
          'chat.composer_draft.topic-1',
          {
            text: 'cached draft',
            tokens: [],
            files: [],
            knowledgeBaseIds: [],
            mentionedModelIds: [model.id, 'missing-provider::missing-model', modelB.id],
            modelMultiSelectMode: true
          }
        ]
      ]
    })

    render(<ChatHomeComposer topic={topic} onSend={vi.fn()} />)

    await waitFor(() => {
      expect(screen.getByTestId('model-selector')).toHaveAttribute('data-multi-select-mode', 'true')
      expect(screen.getByTestId('model-selector')).toHaveAttribute('data-value-count', '2')
    })
    expect(screen.getByTestId('selected-models-trigger')).toHaveAttribute('data-model-count', '2')
    expect(mocks.setModel).not.toHaveBeenCalled()

    act(() => {
      mocks.surfaceProps?.onTextChange('updated draft')
    })
    await waitFor(() => {
      expect(cacheService.set).toHaveBeenCalledWith(
        'chat.composer_draft.topic-1',
        expect.objectContaining({
          mentionedModelIds: [model.id, modelB.id],
          modelMultiSelectMode: true
        }),
        undefined
      )
    })
  })

  it('sets the assistant model from the first mentioned model before sending when multi-selecting without a configured model', async () => {
    mocks.assistant = {
      ...mocks.assistant,
      modelId: null
    }
    mocks.model = undefined
    const onSend = vi.fn()

    render(<ChatComposer topic={topic} onSend={onSend} useMentionedModelSelector />)

    fireEvent.click(screen.getByText('toggle model multi select'))
    fireEvent.click(screen.getByText('select models 1 and 2'))

    expect(mocks.setMentionedModels).toHaveBeenCalledWith([model, modelB])
    expect(mocks.setModel).not.toHaveBeenCalled()

    await mocks.surfaceProps?.onSendDraft({ text: 'hello', tokens: [] })

    expect(mocks.setModel).toHaveBeenCalledWith(model, {})
    expect(onSend).toHaveBeenCalledWith(
      'hello',
      expect.objectContaining({
        mentionedModels: [model.id, modelB.id]
      })
    )
  })

  it('updates the assistant model from the home model selector in single-select mode', () => {
    render(<ChatHomeComposer topic={topic} onSend={vi.fn()} />)

    fireEvent.click(screen.getByText('select model 2'))

    expect(mocks.setModel).toHaveBeenCalledWith(modelB, {})
    expect(mocks.setMentionedModels).toHaveBeenCalledWith([modelB])
  })

  it('updates mentioned models when the selected-model trigger removes one model', () => {
    render(<ChatComposer topic={topic} onSend={vi.fn()} useMentionedModelSelector />)

    fireEvent.click(screen.getByText('toggle model multi select'))
    fireEvent.click(screen.getByText('select models 1 and 2'))
    expect(screen.getByTestId('selected-models-trigger')).toHaveAttribute('data-model-count', '2')

    fireEvent.click(screen.getByText('trigger remove model 2'))

    expect(mocks.setMentionedModels).toHaveBeenLastCalledWith([model])
    expect(screen.getByTestId('model-selector')).toHaveAttribute('data-value-count', '1')
    expect(mocks.setModel).not.toHaveBeenCalled()
  })

  it('keeps an empty mentioned-model selection when the selected-model trigger removes the last model', () => {
    render(<ChatComposer topic={topic} onSend={vi.fn()} useMentionedModelSelector />)

    fireEvent.click(screen.getByText('toggle model multi select'))
    fireEvent.click(screen.getByText('select models 1 and 2'))

    fireEvent.click(screen.getByText('trigger clear models'))

    expect(mocks.setMentionedModels).toHaveBeenLastCalledWith([])
    expect(screen.getByTestId('model-selector')).toHaveAttribute('data-value-count', '0')
    expect(screen.getByTestId('model-selector')).toHaveAttribute('data-multi-select-mode', 'true')
    expect(mocks.surfaceProps?.sendDisabled).toBe(true)
    expect(mocks.surfaceProps?.sendBlockedReason).toBe('code.model_required')
    expect(mocks.setModel).not.toHaveBeenCalled()
  })

  it('restores the selected-model trigger to the current assistant model', () => {
    render(<ChatComposer topic={topic} onSend={vi.fn()} useMentionedModelSelector />)

    fireEvent.click(screen.getByText('toggle model multi select'))
    fireEvent.click(screen.getByText('select models 1 and 2'))

    fireEvent.click(screen.getByText('trigger restore model'))

    expect(screen.getByTestId('model-selector')).toHaveAttribute('data-multi-select-mode', 'false')
    expect(screen.getByTestId('model-selector')).toHaveAttribute('data-value-count', '1')
    expect(screen.getByTestId('selected-models-trigger')).toHaveAttribute('data-assistant-model-id', model.id)
    expect(mocks.setMentionedModels).toHaveBeenLastCalledWith([])
    expect(mocks.setModel).not.toHaveBeenCalled()
  })

  it('does not update the default model while a persisted assistant is loading', () => {
    mocks.assistant = undefined
    mocks.model = undefined

    render(<ChatComposer topic={topic} onSend={vi.fn()} />)

    fireEvent.click(screen.getByText('select model 2'))

    expect(mocks.setDefaultModel).not.toHaveBeenCalled()
    expect(mocks.setModel).not.toHaveBeenCalled()
  })

  it('shows model selection instead of a fallback model when the assistant has no configured model', () => {
    mocks.assistant = {
      ...mocks.assistant,
      modelId: null
    }
    mocks.model = undefined

    render(<ChatComposer topic={topic} onSend={vi.fn()} />)

    expect(screen.getByText('button.select_model')).toBeInTheDocument()
    expect(mocks.surfaceProps?.sendDisabled).toBe(true)
    expect(mocks.surfaceProps?.sendBlockedReason).toBe('code.model_required')
  })

  it('opens a classic-layout empty topic with the selected assistant from the toolbar, slash action, and shortcut', () => {
    mocks.topicLayout = 'classic'
    const onCreateEmptyTopic = vi.fn()

    render(<ChatComposer topic={topic} onSend={vi.fn()} onCreateEmptyTopic={onCreateEmptyTopic} />)

    const leftControls = screen.getByTestId('composer-left-controls')
    const newTopicButton = within(leftControls).getByRole('button', { name: 'chat.conversation.new' })

    fireEvent.click(newTopicButton)
    expect(onCreateEmptyTopic).toHaveBeenCalledWith({ assistantId: 'assistant-1' })

    const newTopicItem = mocks.surfaceProps?.rootPanelLeadingItems?.[0]

    render(<div data-testid="new-topic-panel-icon">{newTopicItem?.icon}</div>)

    newTopicItem?.action?.({
      context: {} as any,
      action: 'enter',
      item: newTopicItem
    })

    expect(onCreateEmptyTopic).toHaveBeenCalledTimes(2)
    expect(onCreateEmptyTopic).toHaveBeenLastCalledWith({ assistantId: 'assistant-1' })

    mocks.commandHandlers.get('topic.create')?.()
    expect(onCreateEmptyTopic).toHaveBeenCalledTimes(3)
    expect(onCreateEmptyTopic).toHaveBeenLastCalledWith({ assistantId: 'assistant-1' })

    act(() => {
      mocks.registeredFooterActions.get('composer-toolbar-settings')?.[0]?.action?.({} as any)
    })
  })

  it('disables the classic-layout empty topic slash action while the assistant is loading', () => {
    mocks.topicLayout = 'classic'
    mocks.assistantLoading = true
    const onCreateEmptyTopic = vi.fn()

    render(<ChatComposer topic={topic} onSend={vi.fn()} onCreateEmptyTopic={onCreateEmptyTopic} />)

    expect(mocks.surfaceProps?.rootPanelLeadingItems?.[0]).toEqual(
      expect.objectContaining({
        id: 'composer:new-conversation',
        disabled: true
      })
    )
    expect(
      within(screen.getByTestId('composer-left-controls')).getByRole('button', {
        name: 'chat.conversation.new'
      })
    ).toBeDisabled()

    mocks.commandHandlers.get('topic.create')?.()

    expect(onCreateEmptyTopic).not.toHaveBeenCalled()
  })

  it('routes the modern-layout new topic slash action to the empty topic handler', () => {
    mocks.topicLayout = 'modern'
    const onNewTopic = vi.fn()
    const onCreateEmptyTopic = vi.fn()

    render(
      <ChatComposer topic={topic} onSend={vi.fn()} onNewTopic={onNewTopic} onCreateEmptyTopic={onCreateEmptyTopic} />
    )

    const newTopicItem = mocks.surfaceProps?.rootPanelLeadingItems?.[0]

    newTopicItem?.action?.({
      context: {} as any,
      action: 'enter',
      item: newTopicItem
    })

    expect(onCreateEmptyTopic).toHaveBeenCalledWith({ assistantId: 'assistant-1' })
    expect(onNewTopic).not.toHaveBeenCalled()
  })

  it('sends unlinked home topics through the default model fallback', async () => {
    mocks.assistant = undefined
    const onSend = vi.fn()

    render(<ChatHomeComposer topic={unlinkedTopic} onSend={onSend} />)

    await mocks.surfaceProps?.onSendDraft({ text: 'hello', tokens: [] })

    expect(onSend).toHaveBeenCalledWith(
      'hello',
      expect.objectContaining({
        mentionedModels: undefined
      })
    )
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('sends an explicitly selected model when an unlinked home topic has no default', async () => {
    mocks.assistant = undefined
    mocks.model = undefined
    const onSend = vi.fn()

    render(<ChatHomeComposer topic={unlinkedTopic} onSend={onSend} />)

    fireEvent.click(screen.getByText('select model 2'))
    await mocks.surfaceProps?.onSendDraft({ text: 'hello', tokens: [] })

    expect(onSend).toHaveBeenCalledWith(
      'hello',
      expect.objectContaining({
        mentionedModels: [modelB.id]
      })
    )
    expect(toast.error).not.toHaveBeenCalledWith('code.model_required')
  })

  it('keeps an explicit unlinked-home selection when the runtime default rolls back', async () => {
    mocks.assistant = undefined
    const onSend = vi.fn()
    const view = render(<ChatHomeComposer topic={unlinkedTopic} onSend={onSend} />)

    fireEvent.click(screen.getByText('select model 2'))

    mocks.model = modelB
    view.rerender(<ChatHomeComposer topic={unlinkedTopic} onSend={onSend} />)
    mocks.model = model
    view.rerender(<ChatHomeComposer topic={unlinkedTopic} onSend={onSend} />)

    await waitFor(() => {
      expect(screen.getByTestId('composer-send-accessory')).toHaveTextContent('Model B')
    })
    await mocks.surfaceProps?.onSendDraft({ text: 'hello', tokens: [] })

    expect(onSend).toHaveBeenCalledWith(
      'hello',
      expect.objectContaining({
        mentionedModels: [modelB.id]
      })
    )
  })

  it('reopens in single-select mode when the picker collapses two models in the same event', async () => {
    mocks.assistant = undefined
    const composer = <ChatHomeComposer topic={unlinkedTopic} onSend={vi.fn()} />
    const view = render(composer)
    fireEvent.click(screen.getByText('toggle model multi select'))
    fireEvent.click(screen.getByText('select models 1 and 2'))
    const picker = mocks.modelSelectorProps.at(-1)
    expect(picker.value).toHaveLength(2)
    act(() => {
      picker.onMultiSelectModeChange(false)
      picker.onSelect(picker.value.slice(0, 1))
    })
    view.unmount()
    mocks.mentionedModels = undefined
    render(composer)
    await waitFor(() => expect(mocks.modelSelectorProps.at(-1).value.map((item: Model) => item.id)).toEqual([model.id]))
    expect(screen.getByTestId('model-selector')).toHaveAttribute('data-multi-select-mode', 'false')
  })

  it('keeps the remaining model in the payload when multi-select is disabled', async () => {
    mocks.assistant = undefined
    mocks.model = undefined
    const onSend = vi.fn()

    render(<ChatHomeComposer topic={unlinkedTopic} onSend={onSend} />)

    fireEvent.click(screen.getByText('toggle model multi select'))
    fireEvent.click(screen.getByText('select model 2'))
    fireEvent.click(screen.getByText('toggle model multi select'))
    await mocks.surfaceProps?.onSendDraft({ text: 'hello', tokens: [] })

    expect(onSend).toHaveBeenCalledWith(
      'hello',
      expect.objectContaining({
        mentionedModels: [modelB.id]
      })
    )
  })

  it('blocks sends for missing-assistant topics until a new assistant is selected', async () => {
    mocks.assistant = undefined
    const onSend = vi.fn()

    render(<ChatComposer topic={missingAssistantTopic} onSend={onSend} />)

    await mocks.surfaceProps?.onSendDraft({ text: 'hello', tokens: [] })
    fireEvent.click(screen.getByText('select assistant 2'))

    expect(onSend).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledWith('button.select_assistant')
    expect(mocks.updateTopic).toHaveBeenCalledWith('topic-missing', { assistantId: 'assistant-2' })
    expect(mocks.setDefaultModel).not.toHaveBeenCalled()
  })

  it('blocks send with a model-required toast when the assistant has no configured model', async () => {
    mocks.assistant = {
      ...mocks.assistant,
      modelId: null
    }
    mocks.model = undefined
    const onSend = vi.fn()

    render(<ChatComposer topic={topic} onSend={onSend} />)

    await mocks.surfaceProps?.onSendDraft({ text: 'hello', tokens: [] })

    expect(onSend).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledWith('code.model_required')
  })

  it('queues a follow-up while the topic is streaming (does not send directly)', async () => {
    mocks.topicPending = true
    const onSend = vi.fn().mockResolvedValue(undefined)

    render(<ChatComposer topic={topic} onSend={onSend} />)

    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text: 'hello', tokens: [] })
    })

    // Busy → the message is queued, not sent; the dock surfaces through `queueContent`.
    expect(onSend).not.toHaveBeenCalled()
    expect(getFollowupsDock()).toBeDefined()
  })

  it('restores queued knowledge selection from the user-message parts', async () => {
    const knowledgeBase = {
      id: 'kb-1',
      name: 'Knowledge One',
      documentCount: 1
    } as KnowledgeBase
    mocks.topicPending = true
    mocks.knowledgeBases = [knowledgeBase]

    const view = render(<ChatComposer topic={topic} onSend={vi.fn()} />)

    mocks.selectedKnowledgeBases = [knowledgeBase]
    view.rerender(<ChatComposer topic={topic} onSend={vi.fn()} />)

    const [knowledgeToken] = mocks.surfaceProps?.tokens ?? []
    expect(knowledgeToken).toMatchObject({ id: 'knowledge:kb-1', kind: 'knowledge' })
    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({
        text: 'queued knowledge question',
        tokens: [serializeComposerToken(knowledgeToken)]
      })
    })

    mocks.selectedKnowledgeBases = []
    const queueContent = getFollowupsDock()!
    await act(async () => {
      await queueContent.props.onEdit(queueContent.props.items[0].id)
    })

    expect(mocks.selectedKnowledgeBases).toEqual([knowledgeBase])
  })

  it('keeps the saved Default choice when editing a queued request whose available range is filtered', async () => {
    mocks.topicPending = true
    mocks.providerPreset = 'openai'
    mocks.model = {
      ...model,
      apiModelId: 'gpt-5',
      capabilities: [MODEL_CAPABILITY.REASONING, MODEL_CAPABILITY.FUNCTION_CALL],
      reasoning: {
        selectableEfforts: ['minimal', 'low', 'medium', 'high']
      }
    }
    render(<ChatComposer topic={topic} onSend={vi.fn()} />)
    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text: 'queued with Default', tokens: [] })
    })

    const dock = getFollowupsDock()!
    expect(dock.props.items[0].payload.reasoningEffort).toBe('medium')
    mocks.updateAssistantSettings.mockClear()
    await act(async () => dock.props.onEdit(dock.props.items[0].id))

    expect(mocks.speedControlProps?.reasoningEffort).toBe('default')
    expect(mocks.updateAssistantSettings).not.toHaveBeenCalledWith({ reasoning_effort: expect.anything() })
    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text: 'edited text only', tokens: [] })
    })
    expect(getFollowupsDock()!.props.items[0].payload).toMatchObject({
      reasoningEffort: 'medium',
      reasoningEffortSelection: 'default'
    })
  })

  it('restores queued model, reasoning, and Fast controls when editing the item', async () => {
    mocks.topicPending = true
    mocks.model = {
      ...model,
      providerId: 'openai-codex',
      supportsFastMode: true,
      capabilities: [MODEL_CAPABILITY.REASONING],
      reasoning: {
        controls: [{ kind: 'effort', values: ['low', 'high'] }],
        selectableEfforts: ['low', 'high']
      },
      requestControls: { serviceTier: { default: 'standard', options: ['standard', 'fast', 'flex'] } }
    }
    mocks.mentionedModels = [mocks.model]
    mocks.updateAssistantSettings.mockReturnValue(new Promise(() => undefined))
    render(<ChatHomeComposer topic={topic} onSend={vi.fn()} />)

    act(() => {
      mocks.speedControlProps?.onReasoningEffortChange('high')
      mocks.speedControlProps?.onServiceTierChange('flex')
      mocks.speedControlProps?.onFastModeChange(true)
    })
    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text: 'queued controls', tokens: [] })
    })

    fireEvent.click(screen.getByText('select model 2'))
    act(() => {
      mocks.speedControlProps?.onReasoningEffortChange('low')
      mocks.speedControlProps?.onServiceTierChange('standard')
    })
    const queueContent = getFollowupsDock()!
    await act(async () => {
      await queueContent.props.onEdit(queueContent.props.items[0].id)
    })

    await waitFor(() => expect(mocks.speedControlProps?.reasoningEffort).toBe('high'))
    expect(mocks.speedControlProps?.serviceTier).toBe('flex')
    expect(mocks.speedControlProps?.fastMode).toBe(true)
    expect(mocks.setMentionedModels).toHaveBeenLastCalledWith([
      expect.objectContaining({ id: model.id, supportsFastMode: true })
    ])
  })

  it('consumes queued items without swapping the edited message into the queue', async () => {
    mocks.topicPending = true
    const message = { id: 'msg-1', topicId: topic.id }
    render(
      <MessageEditingProvider>
        <StartEditingButton message={message} parts={[{ type: 'text', text: 'original message' }]} />
        <ChatComposer topic={topic} onSend={vi.fn()} />
      </MessageEditingProvider>
    )
    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text: 'queued A', tokens: [] })
    })
    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text: 'queued B', tokens: [] })
    })
    const dock = () => getFollowupsDock()!
    const [queuedA, queuedB] = dock().props.items

    fireEvent.click(screen.getByText('start editing'))
    await act(async () => dock().props.onEdit(queuedA.id))
    await act(async () => dock().props.onEdit(queuedB.id))

    expect(mocks.surfaceProps?.text).toBe('queued B')
    expect(getFollowupsDock()).toBeUndefined()
  })

  it('atomically restores a same-text queued draft with unmanaged tokens from a history preview', async () => {
    seedInputHistory(['queued draft'])
    mocks.topicPending = true
    const queuedFile = { fileTokenSourceId: 'queued-source', name: 'queued.pdf', path: '/tmp/queued.pdf' } as any
    const queuedQuote = {
      id: 'quote:queued',
      kind: 'quote' as const,
      label: 'Queued quote',
      promptText: 'quoted context',
      index: 0,
      textOffset: 0
    }
    mocks.files = [queuedFile]
    mocks.getDraft.mockImplementation(() => ({
      text: mocks.surfaceProps?.text ?? '',
      tokens: mocks.surfaceProps?.tokens.map(serializeComposerToken) ?? []
    }))

    render(<ChatComposer topic={topic} onSend={vi.fn()} />)

    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({
        text: 'queued draft',
        tokens: [
          queuedQuote,
          {
            id: 'file:queued-source',
            kind: 'file',
            label: 'queued.pdf',
            payload: queuedFile,
            index: 1,
            textOffset: 0
          }
        ]
      })
    })

    act(() => {
      expect(mocks.surfaceProps?.onInputHistoryNavigate?.('up')).toBe(true)
    })
    await waitFor(() => expect(mocks.surfaceProps?.text).toBe('queued draft'))

    const queueContent = getFollowupsDock()!
    const itemId = queueContent.props.items[0].id
    await act(async () => {
      await queueContent.props.onEdit(itemId)
    })
    await waitFor(() => expect(mocks.surfaceProps?.text).toBe('queued draft'))
    await waitFor(() =>
      expect(getFollowupsDock()?.props.items).toEqual([expect.objectContaining({ id: itemId, editing: true })])
    )
    expect(mocks.files).toEqual([queuedFile])
    expect(mocks.replaceDraft).toHaveBeenLastCalledWith({
      text: 'queued draft',
      tokens: [queuedQuote, expect.objectContaining({ id: 'file:queued-source', kind: 'file' })]
    })

    act(() => {
      expect(mocks.surfaceProps?.onInputHistoryNavigate?.('down')).toBe(false)
    })
    expect(mocks.surfaceProps?.text).toBe('queued draft')

    act(() => {
      expect(mocks.surfaceProps?.onInputHistoryNavigate?.('up')).toBe(true)
    })
    await waitFor(() => expect(mocks.surfaceProps?.text).toBe('queued draft'))
    act(() => {
      expect(mocks.surfaceProps?.onInputHistoryNavigate?.('down')).toBe(true)
    })
    await waitFor(() => expect(mocks.surfaceProps?.text).toBe('queued draft'))
    expect(mocks.files).toEqual([queuedFile])
  })

  it('stays sendable with attachments but no text (pure-attachment, matching the v1 Inputbar)', () => {
    mocks.files = [{ fileTokenSourceId: 'src-1', name: 'doc.pdf', path: '/tmp/doc.pdf' } as any]

    render(<ChatComposer topic={topic} onSend={vi.fn()} />)

    // No text typed, but a file is attached → the composer must not disable send.
    expect(mocks.surfaceProps?.sendDisabled).toBe(false)
  })

  it('does not submit a file-only draft before the file token is reflected in the editor', async () => {
    mocks.files = [{ fileTokenSourceId: 'src-1', name: 'doc.pdf', path: '/tmp/doc.pdf' } as any]
    const onSend = vi.fn().mockResolvedValue(undefined)

    render(<ChatComposer topic={topic} onSend={onSend} />)

    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text: '', tokens: [] })
    })

    expect(onSend).not.toHaveBeenCalled()
    expect(toast.errorFromException).not.toHaveBeenCalled()
  })

  it('does not submit a text draft before a newly attached file token is reflected in the editor', async () => {
    mocks.files = [{ fileTokenSourceId: 'src-1', name: 'doc.pdf', path: '/tmp/doc.pdf' } as any]
    const onSend = vi.fn().mockResolvedValue(undefined)

    render(<ChatComposer topic={topic} onSend={onSend} />)

    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text: 'summarize this', tokens: [] })
    })

    expect(onSend).not.toHaveBeenCalled()
    expect(mocks.files).toHaveLength(1)
    expect(toast.errorFromException).not.toHaveBeenCalled()
  })

  it('does not submit a text draft while only some attached file tokens are reflected in the editor', async () => {
    const syncedFile = { fileTokenSourceId: 'src-1', name: 'first.pdf', path: '/tmp/first.pdf' } as any
    const unsyncedFile = { fileTokenSourceId: 'src-2', name: 'second.pdf', path: '/tmp/second.pdf' } as any
    mocks.files = [syncedFile, unsyncedFile]
    const onSend = vi.fn().mockResolvedValue(undefined)

    render(<ChatComposer topic={topic} onSend={onSend} />)

    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({
        text: 'summarize these',
        tokens: [
          {
            id: 'file:src-1',
            kind: 'file',
            label: 'first.pdf',
            payload: syncedFile,
            index: 0,
            textOffset: 0
          }
        ]
      })
    })

    expect(onSend).not.toHaveBeenCalled()
    expect(mocks.files).toEqual([syncedFile, unsyncedFile])
    expect(toast.errorFromException).not.toHaveBeenCalled()
  })

  it('keeps a steered follow-up paused in the main-owned dock when its manual send fails', async () => {
    mocks.topicPending = true
    followupQueue.setDispatcher(() => false)
    const onSend = vi.fn().mockResolvedValue(undefined)

    render(<ChatComposer topic={topic} onSend={onSend} />)

    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text: 'queued', tokens: [] })
    })
    const itemId = getFollowupsDock()!.props.items[0].id

    await act(async () => {
      await getFollowupsDock()!.props.onSteer(itemId)
    })

    const snapshot = followupQueue.snapshot(topic.id)
    expect(snapshot?.items.map((entry) => entry.id)).toContain(itemId)
    expect(snapshot?.paused).toBe(true)
    expect(onSend).not.toHaveBeenCalled()
    expect(MockUseCacheUtils.getPersistCacheValue('ui.composer.input_history')).toEqual([])
  })

  it('keeps a queued reserved-branch message bound to its captured target until the stream is idle', async () => {
    mocks.topicPending = true
    const onSend = vi.fn().mockResolvedValue(undefined)
    wireFollowupQueueToChatSend(onSend)
    const reservedTarget = { parentAnchorId: 'reserved-user', mode: 'reserved-branch' } as const
    const view = render(<ChatComposer topic={topic} chatTarget={reservedTarget} onSend={onSend} />)

    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text: 'reserved follow-up', tokens: [] })
    })

    let queueContent = getFollowupsDock()!
    const queuedItem = queueContent.props.items[0]
    expect(queuedItem.payload.chatTarget).toEqual(reservedTarget)
    expect(queueContent.props.isSteerDisabled(queuedItem)).toBe(true)
    expect(onSend).not.toHaveBeenCalled()

    mocks.topicPending = false
    view.rerender(
      <ChatComposer
        topic={topic}
        chatTarget={{ parentAnchorId: 'different-active-node', mode: 'active-path' }}
        onSend={onSend}
      />
    )
    queueContent = getFollowupsDock()!
    expect(queueContent.props.isSteerDisabled(queueContent.props.items[0])).toBe(false)

    await act(async () => {
      await queueContent.props.onSteer(queuedItem.id)
    })

    expect(onSend).toHaveBeenCalledWith('reserved follow-up', expect.objectContaining({ chatTarget: reservedTarget }))
  })

  describe('input history', () => {
    it('saves the sent text to input history after onSend resolves', async () => {
      const onSend = vi.fn().mockResolvedValue(undefined)

      render(<ChatComposer topic={topic} onSend={onSend} />)

      await act(async () => {
        await mocks.surfaceProps?.onSendDraft({ text: 'final message', tokens: [] })
      })

      // saveHistory fires after onSend resolves; wait for the awaited promise to settle.
      await waitFor(() => {
        expect(MockUseCacheUtils.getPersistCacheValue('ui.composer.input_history')).toEqual(['final message'])
      })
    })

    it('strips the knowledge sentence from the saved entry', async () => {
      // Input history is the one composer path backed by localStorage, so it is the only place a
      // knowledge token's prompt text could outlive its `data-knowledge-scope` part across a restart —
      // replayed as prose it would claim a base the kb_* tools were never authorized for.
      const knowledgePrompt = 'The user attached knowledge base "Base 1" (id: base-1).'
      const onSend = vi.fn().mockResolvedValue(undefined)

      render(<ChatComposer topic={topic} onSend={onSend} />)

      await act(async () => {
        await mocks.surfaceProps?.onSendDraft({
          text: `summarize ${knowledgePrompt} now`,
          tokens: [
            {
              id: 'knowledge:base-1',
              kind: 'knowledge',
              label: 'Base 1',
              promptText: knowledgePrompt,
              index: 0,
              textOffset: 'summarize '.length
            }
          ]
        })
      })

      await waitFor(() => expect(onSend).toHaveBeenCalled())
      const [saved = ''] = MockUseCacheUtils.getPersistCacheValue('ui.composer.input_history') ?? []
      expect(saved).not.toContain('base-1')
      expect(saved).not.toContain(knowledgePrompt)
      expect(saved).toContain('summarize')
      expect(saved).toContain('now')
    })

    it('does NOT save input history when onSend rejects', async () => {
      const onSend = vi.fn().mockRejectedValue(new Error('send failed'))

      render(<ChatComposer topic={topic} onSend={onSend} />)

      await act(async () => {
        await mocks.surfaceProps?.onSendDraft({ text: 'doomed message', tokens: [] })
      })

      // onSend rejected → saveHistory must NOT have been called.
      expect(MockUseCacheUtils.getPersistCacheValue('ui.composer.input_history')).toEqual([])
    })

    it('does NOT save input history for queued steer follow-ups during streaming', async () => {
      mocks.topicPending = true
      const onSend = vi.fn().mockResolvedValue(undefined)

      render(<ChatComposer topic={topic} onSend={onSend} />)

      await act(async () => {
        await mocks.surfaceProps?.onSendDraft({ text: 'queued steer', tokens: [] })
      })

      // The follow-up is queued (not actually sent), so history must stay clean.
      // onSend should also NOT have been called directly — it goes through the dock.
      expect(onSend).not.toHaveBeenCalled()
      expect(MockUseCacheUtils.getPersistCacheValue('ui.composer.input_history')).toEqual([])

      // Manual steering crosses the main-owned queue IPC boundary rather than invoking
      // the renderer's direct-send callback, so renderer input history remains unchanged.
      const queueContent = getFollowupsDock()!
      const itemId = queueContent.props.items[0].id
      await act(async () => {
        await queueContent.props.onSteer(itemId)
      })

      expect(ipcRequestMock).toHaveBeenCalledWith('ai.followups.send', { topicId: topic.id, id: itemId })
      expect(onSend).not.toHaveBeenCalled()
      expect(MockUseCacheUtils.getPersistCacheValue('ui.composer.input_history')).toEqual([])
    })
  })

  it('keeps the current text, attachment, and draft tokens untouched when Main blocks the send', async () => {
    const file = { fileTokenSourceId: 'source-1', name: 'draft.pdf', path: '/tmp/draft.pdf' } as any
    const fileToken = {
      id: 'file:source-1',
      kind: 'file',
      label: 'draft.pdf',
      payload: file,
      index: 0,
      textOffset: 0
    } as ComposerSerializedToken
    const quoteToken = {
      id: 'quote-1',
      kind: 'quote',
      label: 'Quote',
      promptText: 'quoted text',
      index: 1,
      textOffset: 0
    } as ComposerSerializedToken
    const draft = { text: 'draft message', tokens: [fileToken, quoteToken] }
    const pendingSend = createDeferred<boolean>()
    const onSend = vi.fn().mockReturnValue(pendingSend.promise)
    mocks.files = [file]
    vi.mocked(cacheService.get).mockReturnValue({
      text: draft.text,
      tokens: draft.tokens,
      files: [file],
      knowledgeBaseIds: []
    })

    render(<ChatComposer topic={topic} onSend={onSend} />)

    await waitFor(() => {
      expect(mocks.surfaceProps?.text).toBe('draft message')
      expect(mocks.surfaceProps?.draftTokens).toEqual([fileToken, quoteToken])
    })

    let sendPromise: Promise<void | undefined> | undefined
    act(() => {
      sendPromise = Promise.resolve(mocks.surfaceProps?.onSendDraft(draft))
    })

    await waitFor(() => expect(onSend).toHaveBeenCalled())
    expect(mocks.surfaceProps?.text).toBe('draft message')
    expect(mocks.surfaceProps?.editable).toBe(false)
    expect(mocks.surfaceProps?.sendDisabled).toBe(true)

    await act(async () => {
      await mocks.surfaceProps?.onSendDraft(draft)
    })
    expect(onSend).toHaveBeenCalledTimes(1)

    await act(async () => {
      pendingSend.resolve(false)
      await sendPromise
    })

    expect(onSend).toHaveBeenCalledWith(
      'draft message',
      expect.objectContaining({
        userMessageParts: expect.arrayContaining([expect.objectContaining({ type: 'text', text: 'draft message' })])
      })
    )
    expect(mocks.surfaceProps?.text).toBe('draft message')
    expect(mocks.files).toEqual([file])
    expect(mocks.surfaceProps?.draftTokens).toEqual([fileToken, quoteToken])
    expect(mocks.surfaceProps?.editable).toBe(true)
    expect(MockUseCacheUtils.getPersistCacheValue('ui.composer.input_history')).toEqual([])
    expect(toast.errorFromException).not.toHaveBeenCalled()
  })

  it('wires ArrowUp input history navigation and applies the latest history text to the composer', async () => {
    seedInputHistory(['previous chat prompt'])

    // getDraft() is called by handleInputHistoryNavigate to snapshot the entry
    // draft. Default vi.fn() returns undefined, which would cause useInputHistory
    // to treat the snapshot as missing and restore the empty fallback. Return the
    // current text/tokens prop to simulate the live composer draft.
    mocks.getDraft.mockImplementation(() => ({
      text: mocks.surfaceProps?.text ?? '',
      tokens: []
    }))

    render(<ChatComposer topic={topic} onSend={vi.fn()} />)

    act(() => {
      expect(mocks.surfaceProps?.onInputHistoryNavigate?.('up')).toBe(true)
    })

    await waitFor(() => {
      expect(mocks.surfaceProps?.text).toBe('previous chat prompt')
    })
  })

  it('replaces the full composer draft when recalling history with the same text', async () => {
    seedInputHistory(['same prompt'])
    mocks.getDraft.mockReturnValue({
      text: 'same prompt',
      tokens: [
        {
          id: 'quote-1',
          kind: 'quote',
          label: 'Quote',
          promptText: 'same prompt',
          index: 0,
          textOffset: 0
        }
      ]
    })

    render(<ChatComposer topic={topic} onSend={vi.fn()} />)
    act(() => {
      mocks.surfaceProps?.onTextChange('same prompt')
    })
    await waitFor(() => expect(mocks.surfaceProps?.text).toBe('same prompt'))

    act(() => {
      expect(mocks.surfaceProps?.onInputHistoryNavigate?.('up')).toBe(true)
    })

    expect(mocks.replaceDraft).toHaveBeenCalledWith({ text: 'same prompt', tokens: [] })
  })

  it('does not overwrite the cached draft while previewing input history', async () => {
    seedInputHistory(['history entry'])
    mocks.getDraft.mockImplementation(() => ({
      text: mocks.surfaceProps?.text ?? '',
      tokens: []
    }))

    render(<ChatComposer topic={topic} onSend={vi.fn()} />)

    act(() => {
      mocks.surfaceProps?.onTextChange('real draft')
    })
    expect(cacheService.get('chat.composer_draft.topic-1')).toMatchObject({ text: 'real draft' })
    vi.mocked(cacheService.set).mockClear()
    act(() => {
      expect(mocks.surfaceProps?.onInputHistoryNavigate?.('up')).toBe(true)
    })
    await waitFor(() => expect(mocks.surfaceProps?.text).toBe('history entry'))
    act(() => {
      expect(mocks.surfaceProps?.onInputHistoryNavigate?.('down')).toBe(true)
    })
    expect(mocks.surfaceProps?.text).toBe('real draft')
    expect(cacheService.set).not.toHaveBeenCalled()
  })

  it('wires ArrowDown input history navigation to restore the entry draft', async () => {
    seedInputHistory(['history entry'])

    render(<ChatComposer topic={topic} onSend={vi.fn()} />)

    // Walk in then out: the last applied value must be the original draft.
    act(() => {
      mocks.surfaceProps?.onTextChange('my original draft')
    })
    await waitFor(() => expect(mocks.surfaceProps?.text).toBe('my original draft'))

    act(() => {
      expect(mocks.surfaceProps?.onInputHistoryNavigate?.('up')).toBe(true)
    })
    await waitFor(() => expect(mocks.surfaceProps?.text).toBe('history entry'))

    act(() => {
      expect(mocks.surfaceProps?.onInputHistoryNavigate?.('down')).toBe(true)
    })
    await waitFor(() => expect(mocks.surfaceProps?.text).toBe('my original draft'))
  })

  it('resets input history navigation after a successful send, so a subsequent ArrowDown does not restore the recalled draft', async () => {
    // Regression: clearCurrentDraft must also drop useInputHistory's nav state.
    // Without that, recalling a history item, sending it, then pressing ArrowDown
    // would restore the already-sent draft instead of staying on the fresh empty
    // composer; ArrowUp would also resume from the stale index.
    seedInputHistory(['sent history entry'])
    mocks.getDraft.mockImplementation(() => ({
      text: mocks.surfaceProps?.text ?? '',
      tokens: []
    }))

    const onSend = vi.fn().mockResolvedValue(undefined)
    render(<ChatComposer topic={topic} onSend={onSend} />)

    // Recall the history entry — composer text becomes the recalled content.
    act(() => {
      expect(mocks.surfaceProps?.onInputHistoryNavigate?.('up')).toBe(true)
    })
    await waitFor(() => expect(mocks.surfaceProps?.text).toBe('sent history entry'))

    // Send the recalled draft without any further edits.
    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text: 'sent history entry', tokens: [] })
    })
    await waitFor(() => expect(mocks.surfaceProps?.text).toBe(''))

    // ArrowDown after a successful send must NOT restore the recalled draft;
    // it should leave the composer empty (and ArrowUp should restart from -1,
    // i.e. recall the latest history entry on the next press).
    act(() => {
      mocks.surfaceProps?.onInputHistoryNavigate?.('down')
    })
    expect(mocks.surfaceProps?.text).toBe('')

    act(() => {
      expect(mocks.surfaceProps?.onInputHistoryNavigate?.('up')).toBe(true)
    })
    await waitFor(() => expect(mocks.surfaceProps?.text).toBe('sent history entry'))
  })

  it('preserves in-progress draftTokens when navigating to history (does not clear them)', async () => {
    seedInputHistory(['history entry'])

    const inProgressSkillToken: ComposerSerializedToken = {
      id: 'skill:pdf',
      kind: 'skill',
      label: 'pdf',
      index: 0,
      textOffset: 0
    }
    const liveDraft = { text: 'partial @pdf', tokens: [inProgressSkillToken] }
    mocks.getDraft.mockReturnValue(liveDraft)
    render(<ChatComposer topic={topic} onSend={vi.fn()} />)
    act(() => mocks.surfaceProps?.onDraftChange?.(liveDraft))
    act(() => {
      expect(mocks.surfaceProps?.onInputHistoryNavigate?.('up')).toBe(true)
    })
    await waitFor(() => expect(mocks.surfaceProps?.text).toBe('history entry'))
    expect(mocks.surfaceProps?.draftTokens).toEqual([])

    // Exit history. The entry draft (with the skill token) must come back.
    act(() => {
      expect(mocks.surfaceProps?.onInputHistoryNavigate?.('down')).toBe(true)
    })
    await waitFor(() => expect(mocks.surfaceProps?.text).toBe('partial @pdf'))
    expect(mocks.surfaceProps?.draftTokens).toEqual([inProgressSkillToken])
  })

  it('clears chat tool state while previewing plain-text history and restores the entry draft tools', async () => {
    seedInputHistory(['history entry'])
    const file = { fileTokenSourceId: 'source-1', name: 'doc.pdf', path: '/tmp/doc.pdf' } as any
    const knowledgeBase = { id: 'kb-1', name: 'Knowledge One', documentCount: 1 } as KnowledgeBase
    mocks.files = [file]
    mocks.knowledgeBases = [knowledgeBase]
    mocks.assistant = {
      ...mocks.assistant,
      knowledgeBaseIds: ['kb-1']
    }
    mocks.getDraft.mockImplementation(() => ({
      text: mocks.surfaceProps?.text ?? '',
      tokens: mocks.surfaceProps?.tokens.map(serializeComposerToken) ?? []
    }))

    const onSend = vi.fn()
    const view = render(<ChatComposer topic={topic} onSend={onSend} />)
    mocks.selectedKnowledgeBases = [knowledgeBase]
    view.rerender(<ChatComposer topic={topic} onSend={onSend} />)

    expect(mocks.surfaceProps?.tokens).toEqual([
      expect.objectContaining({ id: 'file:source-1' }),
      expect.objectContaining({ id: 'knowledge:kb-1' })
    ])
    expect(mocks.selectedKnowledgeBases).toEqual([knowledgeBase])

    act(() => {
      mocks.surfaceProps?.onDraftChange?.({
        text: 'chat draft',
        tokens: mocks.surfaceProps.tokens.map(serializeComposerToken)
      })
    })
    await waitFor(() => expect(mocks.surfaceProps?.text).toBe('chat draft'))

    act(() => {
      expect(mocks.surfaceProps?.onInputHistoryNavigate?.('up')).toBe(true)
    })
    await waitFor(() => expect(mocks.surfaceProps?.text).toBe('history entry'))
    expect(mocks.files).toEqual([])
    expect(mocks.selectedKnowledgeBases).toEqual([])
    expect(mocks.surfaceProps?.tokens).toEqual([])

    act(() => {
      expect(mocks.surfaceProps?.onInputHistoryNavigate?.('down')).toBe(true)
    })
    await waitFor(() => expect(mocks.surfaceProps?.text).toBe('chat draft'))
    expect(mocks.files).toEqual([file])
    expect(mocks.selectedKnowledgeBases).toEqual([knowledgeBase])
    expect(mocks.surfaceProps?.tokens).toEqual([
      expect.objectContaining({ id: 'file:source-1' }),
      expect.objectContaining({ id: 'knowledge:kb-1' })
    ])
  })

  it('preserves mentioned models while previewing plain-text history before sending', async () => {
    seedInputHistory(['history entry'])
    mocks.mentionedModels = [model, modelB]
    mocks.getDraft.mockImplementation(() => ({
      text: mocks.surfaceProps?.text ?? '',
      tokens: []
    }))
    const onSend = vi.fn().mockResolvedValue(undefined)

    render(<ChatHomeComposer topic={topic} onSend={onSend} />)

    act(() => {
      expect(mocks.surfaceProps?.onInputHistoryNavigate?.('up')).toBe(true)
    })
    await waitFor(() => expect(mocks.surfaceProps?.text).toBe('history entry'))
    expect(mocks.mentionedModels).toEqual([model, modelB])

    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text: 'history entry', tokens: [] })
    })

    expect(onSend).toHaveBeenCalledWith(
      'history entry',
      expect.objectContaining({
        mentionedModels: [model.id, modelB.id]
      })
    )
  })

  it('restores mentioned models when leaving input history navigation', async () => {
    seedInputHistory(['history entry'])
    mocks.mentionedModels = [model, modelB]
    mocks.getDraft.mockImplementation(() => ({
      text: mocks.surfaceProps?.text ?? '',
      tokens: []
    }))

    render(<ChatHomeComposer topic={topic} onSend={vi.fn()} />)
    act(() => mocks.surfaceProps?.onTextChange('draft for both models'))

    act(() => {
      expect(mocks.surfaceProps?.onInputHistoryNavigate?.('up')).toBe(true)
    })
    await waitFor(() => expect(mocks.surfaceProps?.text).toBe('history entry'))

    act(() => {
      expect(mocks.surfaceProps?.onInputHistoryNavigate?.('down')).toBe(true)
    })
    await waitFor(() => expect(mocks.mentionedModels).toEqual([model, modelB]))
  })

  it('keeps a mentioned-model selection made while previewing history', async () => {
    seedInputHistory(['history entry'])
    mocks.mentionedModels = [model]
    mocks.getDraft.mockImplementation((surfaceProps?: ComposerSurfaceProps) => ({
      text: surfaceProps?.text ?? '',
      tokens: []
    }))

    render(<ChatHomeComposer topic={topic} onSend={vi.fn()} />)

    act(() => {
      expect(mocks.surfaceProps?.onInputHistoryNavigate?.('up')).toBe(true)
    })
    await waitFor(() => expect(mocks.surfaceProps?.text).toBe('history entry'))
    vi.mocked(cacheService.set).mockClear()

    fireEvent.click(screen.getByText('toggle model multi select'))
    expect(cacheService.set).not.toHaveBeenCalled()
    fireEvent.click(screen.getByText('select models 1 and 2'))
    expect(mocks.mentionedModels).toEqual([model, modelB])
    expect(cacheService.set).toHaveBeenCalledWith(
      'chat.composer_draft.topic-1',
      {
        text: 'history entry',
        tokens: [],
        files: [],
        knowledgeBaseIds: [],
        mentionedModelIds: [model.id, modelB.id],
        modelMultiSelectMode: true
      },
      undefined
    )

    act(() => {
      expect(mocks.surfaceProps?.onInputHistoryNavigate?.('down')).toBe(false)
    })
    expect(mocks.mentionedModels).toEqual([model, modelB])
  })

  it('does NOT save input history when editing a previous message via forkAndResend', async () => {
    const forkAndResend = vi.fn().mockResolvedValue(undefined)
    mocks.chatWrite = { pause: vi.fn(), editMessage: vi.fn(), resend: vi.fn(), forkAndResend }

    const message = { id: 'msg-1', topicId: topic.id }
    const parts = [{ type: 'text', text: 'original message' }]

    render(
      <MessageEditingProvider>
        <StartEditingOnMount message={message as any} parts={parts} />
        <ChatComposer topic={topic} onSend={vi.fn()} />
      </MessageEditingProvider>
    )

    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text: 'edited text', tokens: [] })
    })

    expect(forkAndResend).toHaveBeenCalled()
    // Edits do not represent new "things the user said" — they should not enter history.
    expect(MockUseCacheUtils.getPersistCacheValue('ui.composer.input_history')).toEqual([])
  })

  it('keeps save-only edits available out of quota while holding the resend', async () => {
    mocks.quotaExhaustion = { reason: 'quota_exhausted', isFreeModel: true, isSubscribed: false }
    const editMessage = vi.fn().mockResolvedValue(undefined)
    const resend = vi.fn()
    mocks.chatWrite = { pause: vi.fn(), editMessage, resend, forkAndResend: vi.fn() }
    const message = {
      id: 'msg-quota-edit',
      role: 'user',
      topicId: topic.id,
      createdAt: '2026-01-01T00:00:00.000Z',
      status: 'success'
    }

    render(
      <MessageEditingProvider>
        <StartEditingOnMount message={message as any} parts={[{ type: 'text', text: 'original' }]} />
        <ChatComposer topic={topic} onSend={vi.fn()} />
      </MessageEditingProvider>
    )
    await waitFor(() => expect(mocks.surfaceProps?.editingState?.messageId).toBe('msg-quota-edit'))

    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text: 'edited and resent', tokens: [] })
    })
    expect(editMessage).not.toHaveBeenCalled()
    expect(resend).not.toHaveBeenCalled()

    expect(mocks.surfaceProps?.sendDisabled).toBe(false)
    await act(async () => {
      await mocks.surfaceProps?.editingState?.onSave?.({ text: 'edited only', tokens: [] })
    })
    expect(editMessage).toHaveBeenCalledTimes(1)
    expect(resend).not.toHaveBeenCalled()
  })

  it('saves an answer-only edit when the existing reasoning part is empty', async () => {
    const editMessage = vi.fn().mockResolvedValue(undefined)
    mocks.chatWrite = { pause: vi.fn(), editMessage, resend: vi.fn(), forkAndResend: vi.fn() }

    const message = {
      id: 'msg-empty-reasoning',
      role: 'assistant',
      topicId: topic.id,
      createdAt: '2026-01-01T00:00:00.000Z',
      status: 'success'
    }
    const parts = [
      { type: 'reasoning', text: '', state: 'done' },
      { type: 'text', text: 'original answer' }
    ]

    render(
      <MessageEditingProvider>
        <StartEditingOnMount message={message as any} parts={parts} />
        <ChatComposer topic={topic} onSend={vi.fn()} />
      </MessageEditingProvider>
    )

    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text: 'edited answer', tokens: [] })
    })

    expect(editMessage).toHaveBeenCalledTimes(1)
  })

  it('persists reasoning Markdown whitespace exactly as edited', async () => {
    const editMessage = vi.fn().mockResolvedValue(undefined)
    mocks.chatWrite = { pause: vi.fn(), editMessage, resend: vi.fn(), forkAndResend: vi.fn() }

    const message = {
      id: 'msg-whitespace-reasoning',
      role: 'assistant',
      topicId: topic.id,
      createdAt: '2026-01-01T00:00:00.000Z',
      status: 'success'
    }
    const originalReasoning = '    x = 1\n    y = 2'
    const editedReasoning = '    x = 1\n    y = 3'
    const parts = [
      { type: 'reasoning', text: originalReasoning, state: 'done' },
      { type: 'text', text: 'original answer' }
    ]

    render(
      <MessageEditingProvider>
        <StartEditingOnMount message={message as any} parts={parts} />
        <ChatComposer topic={topic} onSend={vi.fn()} />
      </MessageEditingProvider>
    )

    act(() => {
      ;(mocks.surfaceProps as any)?.editingState?.reasoning?.onChange(editedReasoning)
    })

    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text: 'edited answer', tokens: [] })
    })

    const [, savedParts] = editMessage.mock.calls[0] as unknown as [string, Array<{ type: string; text: string }>]
    expect(savedParts.find((part) => part.type === 'reasoning')?.text).toBe(editedReasoning)
  })

  it('edits provider-signed reasoning and saves a think replay marker', async () => {
    const editMessage = vi.fn().mockResolvedValue(undefined)
    mocks.chatWrite = { pause: vi.fn(), editMessage, resend: vi.fn(), forkAndResend: vi.fn() }

    const message = {
      id: 'msg-signed-reasoning',
      role: 'assistant',
      topicId: topic.id,
      createdAt: '2026-01-01T00:00:00.000Z',
      status: 'success'
    }
    const parts = [
      {
        type: 'reasoning',
        text: 'signed thought',
        state: 'done',
        providerMetadata: { anthropic: { signature: 'sig' } }
      },
      { type: 'text', text: 'original answer' }
    ]

    render(
      <MessageEditingProvider>
        <StartEditingOnMount message={message as any} parts={parts} />
        <ChatComposer topic={topic} onSend={vi.fn()} />
      </MessageEditingProvider>
    )

    await waitFor(() => expect((mocks.surfaceProps as any)?.editingState?.reasoning).toBeDefined())

    act(() => {
      ;(mocks.surfaceProps as any)?.editingState?.reasoning?.onChange('corrected thought')
    })

    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text: 'edited answer', tokens: [] })
    })

    const [, savedParts] = editMessage.mock.calls[0] as unknown as [
      string,
      Array<{ type: string; text?: string; providerMetadata?: { cherry?: Record<string, unknown> } }>
    ]
    expect(savedParts.find((part) => part.type === 'reasoning')?.providerMetadata?.cherry).toMatchObject({
      editedReasoningReplay: 'think'
    })
  })

  it('restores file and quote tokens with attached files from the topic draft cache', async () => {
    const cachedFile = {
      id: 'file-1',
      name: 'doc.pdf',
      origin_name: 'doc.pdf',
      ext: '.pdf',
      type: 'document',
      size: 1,
      count: 1,
      path: '/tmp/doc.pdf',
      created_at: '2026-01-01T00:00:00.000Z',
      fileTokenSourceId: 'source-1'
    } as any
    const cachedFileToken = {
      id: 'file:source-1',
      kind: 'file',
      label: 'doc.pdf',
      payload: cachedFile,
      index: 0,
      textOffset: 0
    } as ComposerSerializedToken
    const cachedQuoteToken = {
      id: 'quote-1',
      kind: 'quote',
      label: 'Quote',
      promptText: 'quoted text',
      index: 1,
      textOffset: 0
    } as ComposerSerializedToken
    MockCacheUtils.setInitialState({
      memory: [
        [
          'chat.composer_draft.topic-1',
          { text: 'quoted text follow up', tokens: [cachedFileToken, cachedQuoteToken], files: [cachedFile] }
        ]
      ]
    })
    const onSend = vi.fn().mockResolvedValue(undefined)

    render(<ChatComposer topic={topic} onSend={onSend} />)

    expect(mocks.surfaceProps?.text).toBe('quoted text follow up')
    expect(mocks.surfaceProps?.draftTokens).toEqual([
      expect.objectContaining({ id: 'file:source-1', kind: 'file' }),
      expect.objectContaining({ id: 'quote-1', kind: 'quote' })
    ])
    // Files seed the tool provider synchronously, so the surface's managed-token sync (driven by
    // the derived `tokens` prop) keeps the restored file token instead of stripping it.
    expect(mocks.files).toEqual([cachedFile])
    expect(mocks.surfaceProps?.tokens).toEqual([expect.objectContaining({ id: 'file:source-1', kind: 'file' })])

    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({
        text: 'quoted text follow up',
        tokens: [cachedFileToken, cachedQuoteToken]
      })
    })

    // The FileEntry is created at send time: the sent file part carries both file identities,
    // a file:// URL, a real MIME, and the auto-reclaim cleanup policy instead of the raw path /
    // literal extension.
    expect(fileMocks.createInternalEntry).toHaveBeenCalledWith({
      source: 'path',
      path: '/tmp/doc.pdf',
      cleanupPolicy: 'delete_when_unreferenced'
    })
    const sentOptions = onSend.mock.calls[0]?.[1]
    expect(sentOptions?.userMessageParts).toEqual([
      expect.objectContaining({ type: 'text', text: 'quoted text follow up' }),
      {
        type: 'file',
        url: 'file:///p/fe-1.pdf',
        mediaType: 'application/pdf',
        filename: 'doc.pdf',
        providerMetadata: {
          cherry: { fileEntryId: 'fe-1', fileTokenSourceId: 'source-1', originalPath: '/tmp/doc.pdf' }
        }
      }
    ])
  })

  it('keeps a mounted draft beyond the idle TTL and clears protection with the editor', () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000)
    mocks.getDraft.mockImplementation((props?: ComposerSurfaceProps) => ({ text: props?.text ?? '', tokens: [] }))
    const view = render(<ChatComposer topic={topic} onSend={vi.fn()} />)
    try {
      act(() => mocks.surfaceProps?.onTextChange('Unsent draft'))
      expect(readChatDraftPresence(topic.id)).toBe(true)

      clock.mockReturnValue(1000 + 25 * 60 * 60 * 1000)
      expect(cacheService.get('chat.composer_draft.topic-1')).toMatchObject({ text: 'Unsent draft' })
      expect(mocks.surfaceProps?.text).toBe('Unsent draft')
      expect(readChatDraftPresence(topic.id)).toBe(true)

      act(() => mocks.surfaceProps?.onTextChange(''))
      expect(readChatDraftPresence(topic.id)).toBe(false)
    } finally {
      view.unmount()
      clock.mockRestore()
    }
  })

  it('treats whitespace-only text as empty for draft presence and persistence', async () => {
    const drafts = new Map<string, unknown>()
    vi.mocked(cacheService.get).mockImplementation((key: string) => drafts.get(key))
    vi.mocked(cacheService.set).mockImplementation((key: string, value: unknown) => {
      drafts.set(key, value)
    })
    mocks.getDraft.mockImplementation((props?: ComposerSurfaceProps) => ({ text: props?.text ?? '', tokens: [] }))
    const view = render(<ChatComposer topic={topic} onSend={vi.fn()} />)
    try {
      act(() => mocks.surfaceProps?.onTextChange('draft'))
      await waitFor(() => expect(drafts.get('chat.composer_draft.topic-1')).toMatchObject({ text: 'draft' }))
      act(() => mocks.surfaceProps?.onTextChange(' '))
      await waitFor(() => expect(drafts.get('chat.composer_draft.topic-1')).toMatchObject({ text: '' }))
      expect(readChatDraftPresence(topic.id)).toBe(false)
    } finally {
      view.unmount()
    }
  })

  it('protects a saved unsent draft behind an empty message edit until 24 hours after release', () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000)
    mocks.getDraft.mockImplementation((props?: ComposerSurfaceProps) => ({ text: props?.text ?? '', tokens: [] }))
    const message = { id: 'edit-target', role: 'user', topicId: topic.id, createdAt: '2026-01-01', status: 'success' }
    const view = render(
      <MessageEditingProvider>
        <StartEditingButton message={message} parts={[{ type: 'text', text: 'Old message' }]} />
        <ChatComposer topic={topic} onSend={vi.fn()} />
      </MessageEditingProvider>
    )
    try {
      act(() => mocks.surfaceProps?.onTextChange('Unsent draft'))
      fireEvent.click(screen.getByRole('button', { name: 'start editing' }))
      act(() => mocks.surfaceProps?.onTextChange(''))
      clock.mockReturnValue(1000 + 25 * 60 * 60 * 1000)
      expect(cacheService.get('chat.composer_draft.topic-1')).toMatchObject({ text: 'Unsent draft' })
      expect(mocks.surfaceProps?.text).toBe('')
      expect(readChatDraftPresence(topic.id)).toBe(true)
      view.unmount()
      clock.mockReturnValue(1000 + 48 * 60 * 60 * 1000)
      expect(readChatDraftPresence(topic.id)).toBe(true)
      clock.mockReturnValue(1000 + 49 * 60 * 60 * 1000 + 1)
      expect(readChatDraftPresence(topic.id)).toBe(false)
    } finally {
      view.unmount()
      clock.mockRestore()
    }
  })

  it('keeps separate drafts when switching away from an attachment', async () => {
    const cache = createMockCacheService()
    vi.mocked(cacheService.get).mockImplementation(cache.get)
    vi.mocked(cacheService.set).mockImplementation(cache.set)
    mocks.realSurface = (await vi.importActual<typeof ComposerSurfaceModule>('../../ComposerSurface')).default
    const composer = (id: string) => (
      <QuickPanelProvider>
        <ChatComposer topic={{ ...topic, id }} onSend={vi.fn()} />
      </QuickPanelProvider>
    )
    const user = userEvent.setup()
    const view = render(composer('topic-2'))
    const editor = await focusDraftEditor(user, view.container)
    await user.paste('Reply for B')
    view.rerender(composer(topic.id))
    await user.paste('Notes for A')
    mocks.files = [{ fileTokenSourceId: 'a', name: 'notes.txt', path: '/tmp/notes.txt' }]
    view.rerender(composer(topic.id))
    await waitFor(() => expect(editor).toHaveTextContent('notes.txt'))
    view.rerender(composer('topic-2'))
    expect(editor).toHaveTextContent(/^Reply for B$/)
    view.rerender(composer(topic.id))
    expect(editor).toHaveTextContent('Notes for A')
    expect(editor).toHaveTextContent('notes.txt')
    expect(cache.get('chat.composer_draft.topic-2')).toMatchObject({ text: 'Reply for B' })
  })

  it('isolates drafts when switching between topics', async () => {
    const drafts = new Map<string, unknown>()
    vi.mocked(cacheService.get).mockImplementation((key: string) => drafts.get(key))
    vi.mocked(cacheService.set).mockImplementation((key: string, value: unknown) => {
      drafts.set(key, value)
    })
    mocks.getDraft.mockImplementation((surfaceProps?: ComposerSurfaceProps) => ({
      text: surfaceProps?.text ?? '',
      tokens: []
    }))
    const topicTwo = { ...topic, id: 'topic-2' }
    const view = render(<ChatComposer topic={topic} onSend={vi.fn()} />)
    const composerControlsNode = screen.getByTestId('composer-below-controls')

    act(() => mocks.surfaceProps?.onTextChange('topic one draft'))
    await waitFor(() => expect(drafts.get('chat.composer_draft.topic-1')).toMatchObject({ text: 'topic one draft' }))

    view.rerender(<ChatComposer topic={topicTwo} onSend={vi.fn()} />)
    expect(screen.getByTestId('composer-below-controls')).toBe(composerControlsNode)
    expect(mocks.surfaceProps?.text).toBe('')
    act(() => mocks.surfaceProps?.onTextChange('topic two draft'))
    await waitFor(() => expect(drafts.get('chat.composer_draft.topic-2')).toMatchObject({ text: 'topic two draft' }))

    view.rerender(<ChatComposer topic={topic} onSend={vi.fn()} />)
    expect(screen.getByTestId('composer-below-controls')).toBe(composerControlsNode)
    expect(mocks.surfaceProps?.text).toBe('topic one draft')
  })

  it('projects a peer draft with ordered duplicate quotes, a file, knowledge and a model without echoing it', async () => {
    const key = 'chat.composer_draft.topic-1'
    const base = { id: 'base-1', name: 'Base 1' } as KnowledgeBase
    mocks.knowledgeBases = [base]
    const file = {
      fileTokenSourceId: 'source-1',
      name: 'doc.pdf',
      origin_name: 'doc.pdf',
      blob: new Blob(['pdf']),
      type: 'document' as const,
      ext: '.pdf',
      size: 3
    }
    const quote: ComposerSerializedToken = {
      id: 'q',
      kind: 'quote',
      label: 'Quote',
      promptText: 'same',
      index: 0,
      textOffset: 0
    }
    const tokens: ComposerSerializedToken[] = [
      quote,
      { ...quote, index: 1, textOffset: 5 },
      { id: 'file:source-1', kind: 'file', label: file.name, index: 2, textOffset: 9 },
      { id: 'knowledge:base-1', kind: 'knowledge', label: base.name, index: 3, textOffset: 9 }
    ]
    const peer = {
      text: 'same same',
      tokens,
      files: [file],
      knowledgeBaseIds: [base.id],
      mentionedModelIds: [modelB.id],
      modelMultiSelectMode: false
    }
    const view = render(<ChatHomeComposer topic={topic} onSend={vi.fn()} />)
    act(() => cacheService.set(key, peer))
    await waitFor(() => expect(screen.getByTestId('composer-send-accessory')).toHaveTextContent('Model B'))
    expect(mocks.surfaceProps?.draftTokens).toEqual(tokens)
    expect(mocks.files).toEqual([file])
    expect(mocks.selectedKnowledgeBases).toEqual([base])
    expect(mocks.replaceDraft).toHaveBeenLastCalledWith(
      { text: peer.text, tokens },
      { emitUpdate: false, resetHistory: true }
    )
    view.unmount()
    expect(cacheService.get(key)).toBe(peer)
  })

  it('restores knowledge tokens and selection from the topic draft cache', async () => {
    const base = { id: 'base-1', name: 'Base 1' } as KnowledgeBase
    mocks.knowledgeBases = [base]
    MockCacheUtils.setInitialState({
      memory: [
        [
          'chat.composer_draft.topic-1',
          {
            text: 'hello',
            tokens: [{ id: 'knowledge:base-1', kind: 'knowledge', label: 'Base 1', index: 0, textOffset: 0 }],
            files: [],
            knowledgeBaseIds: ['base-1']
          }
        ]
      ]
    })

    render(<ChatComposer topic={topic} onSend={vi.fn()} />)

    expect(mocks.surfaceProps?.text).toBe('hello')
    await waitFor(() => expect(mocks.selectedKnowledgeBases).toEqual([base]))
    expect(mocks.surfaceProps?.draftTokens).toEqual([
      expect.objectContaining({ id: 'knowledge:base-1', kind: 'knowledge' })
    ])
    expect(mocks.surfaceProps?.tokens).toContainEqual(
      expect.objectContaining({ id: 'knowledge:base-1', kind: 'knowledge' })
    )
  })

  it('waits for knowledge bases before reconciling a cached knowledge token', async () => {
    const base = { id: 'base-1', name: 'Base 1' } as KnowledgeBase
    mocks.knowledgeBasesLoading = true
    vi.mocked(cacheService.get).mockReturnValue({
      text: 'hello',
      tokens: [{ id: 'knowledge:base-1', kind: 'knowledge', label: 'Base 1', index: 0, textOffset: 0 }],
      files: [],
      knowledgeBaseIds: ['base-1']
    })
    const view = render(<ChatComposer topic={topic} onSend={vi.fn()} />)

    expect(mocks.selectedKnowledgeBases).toEqual([])
    expect(cacheService.set).not.toHaveBeenCalled()

    mocks.knowledgeBases = [base]
    mocks.knowledgeBasesLoading = false
    view.rerender(<ChatComposer topic={topic} onSend={vi.fn()} />)

    await waitFor(() => expect(mocks.selectedKnowledgeBases).toEqual([base]))

    expect(cacheService.set).not.toHaveBeenCalledWith(
      'chat.composer_draft.topic-1',
      expect.objectContaining({ knowledgeBaseIds: [] }),
      undefined
    )
  })

  it('persists the latest chat draft when the topic changes before tools finish loading', async () => {
    const draftCacheKey = 'chat.composer_draft.topic-1'
    const drafts = new Map<string, unknown>([
      [
        draftCacheKey,
        {
          text: 'cached chat draft',
          tokens: [],
          files: [],
          knowledgeBaseIds: ['pending-kb'],
          mentionedModelIds: [modelB.id],
          modelMultiSelectMode: true
        }
      ]
    ])
    vi.mocked(cacheService.get).mockImplementation((key: string) => drafts.get(key))
    vi.mocked(cacheService.set).mockImplementation((key: string, value: unknown) => {
      drafts.set(key, value)
    })
    mocks.knowledgeBasesLoading = true
    mocks.modelPending = true
    mocks.getDraft.mockImplementation((surfaceProps?: ComposerSurfaceProps) => ({
      text: surfaceProps?.text ?? '',
      tokens: surfaceProps?.draftTokens?.map(serializeComposerToken) ?? []
    }))
    const topicTwo = { ...topic, id: 'topic-2' }
    const view = render(<ChatHomeComposer topic={topic} onSend={vi.fn()} />)

    act(() => mocks.surfaceProps?.onTextChange('latest chat draft'))
    await waitFor(() => expect(mocks.surfaceProps?.text).toBe('latest chat draft'))

    view.rerender(<ChatHomeComposer topic={topicTwo} onSend={vi.fn()} />)

    expect(drafts.get(draftCacheKey)).toMatchObject({
      text: 'latest chat draft',
      knowledgeBaseIds: ['pending-kb'],
      mentionedModelIds: [modelB.id],
      modelMultiSelectMode: true
    })
  })

  it('keeps unresolved cached knowledge ids through ordinary text edits', async () => {
    vi.mocked(cacheService.get).mockReturnValue({
      text: 'cached draft',
      tokens: [],
      files: [],
      knowledgeBaseIds: ['missing-base']
    })
    mocks.getDraft.mockImplementation(() => ({ text: mocks.surfaceProps?.text ?? '', tokens: [] }))

    render(<ChatComposer topic={topic} onSend={vi.fn()} />)

    act(() => mocks.surfaceProps?.onTextChange('first edit'))
    await waitFor(() => {
      expect(cacheService.set).toHaveBeenCalledWith(
        'chat.composer_draft.topic-1',
        expect.objectContaining({ text: 'first edit', knowledgeBaseIds: ['missing-base'] }),
        undefined
      )
    })
    act(() => mocks.surfaceProps?.onTextChange('second edit'))
    await waitFor(() => {
      expect(cacheService.set).toHaveBeenLastCalledWith(
        'chat.composer_draft.topic-1',
        expect.objectContaining({ text: 'second edit', knowledgeBaseIds: ['missing-base'] }),
        undefined
      )
    })
  })

  it('persists the live draft with knowledge tokens, ids, and current files', async () => {
    const knowledgeBase = { id: 'base-1', name: 'Base 1' } as KnowledgeBase
    mocks.knowledgeBases = [knowledgeBase]
    const cachedFile = {
      name: 'doc.pdf',
      origin_name: 'doc.pdf',
      path: '/tmp/doc.pdf',
      fileTokenSourceId: 'source-1'
    } as any
    const cachedFileToken = {
      id: 'file:source-1',
      kind: 'file',
      label: 'doc.pdf',
      index: 0,
      textOffset: 0
    } as ComposerSerializedToken
    MockCacheUtils.setInitialState({
      memory: [['chat.composer_draft.topic-1', { text: '', tokens: [cachedFileToken], files: [cachedFile] }]]
    })

    render(<ChatComposer topic={topic} onSend={vi.fn()} />)
    expect(mocks.files).toEqual([cachedFile])

    // Deleting the file token in the editor prunes the attached file through reconcile.
    mocks.reconcileTokens.mockImplementation((draftTokens: readonly ComposerSerializedToken[]) => {
      const fileTokenIds = new Set(draftTokens.filter((token) => token.kind === 'file').map((token) => token.id))
      mocks.setFiles((previousFiles: any[]) =>
        previousFiles.filter((file) => fileTokenIds.has(`file:${file.fileTokenSourceId}`))
      )
    })
    act(() => {
      mocks.surfaceProps?.onTokensChange([])
    })
    expect(mocks.files).toEqual([])

    const quoteToken = {
      id: 'quote-1',
      kind: 'quote',
      label: 'Quote',
      promptText: 'quoted text',
      index: 0,
      textOffset: 0
    } as ComposerSerializedToken
    const knowledgeToken = {
      id: 'knowledge:base-1',
      kind: 'knowledge',
      label: 'Base 1',
      index: 1,
      textOffset: 11
    } as ComposerSerializedToken
    mocks.selectedKnowledgeBases = [knowledgeBase]
    mocks.getDraft.mockReturnValue({ text: 'quoted text', tokens: [quoteToken, knowledgeToken] })
    act(() => {
      mocks.surfaceProps?.onDraftChange?.({ text: 'quoted text', tokens: [quoteToken, knowledgeToken] })
    })

    await waitFor(() => {
      expect(cacheService.set).toHaveBeenCalledWith(
        'chat.composer_draft.topic-1',
        {
          text: 'quoted text',
          tokens: [quoteToken, knowledgeToken],
          files: [],
          knowledgeBaseIds: ['base-1'],
          mentionedModelIds: [],
          modelMultiSelectMode: false
        },
        undefined
      )
    })
  })

  it('persists text and tokens from the same live composer snapshot', async () => {
    const knowledgePrompt = 'The user attached knowledge base "Base 1" (id: base-1).'
    const liveDraft = {
      text: `summarize ${knowledgePrompt}`,
      tokens: [
        {
          id: 'knowledge:base-1',
          kind: 'knowledge',
          label: 'Base 1',
          promptText: knowledgePrompt,
          index: 0,
          textOffset: 'summarize '.length
        } as ComposerSerializedToken
      ]
    }
    mocks.getDraft.mockReturnValue(liveDraft)

    render(<ChatComposer topic={topic} onSend={vi.fn()} />)

    act(() => {
      mocks.surfaceProps?.onDraftChange?.(liveDraft)
    })

    await waitFor(() => {
      expect(cacheService.set).toHaveBeenCalledWith(
        'chat.composer_draft.topic-1',
        expect.objectContaining({
          text: liveDraft.text,
          tokens: liveDraft.tokens
        }),
        undefined
      )
    })
  })

  it('continues the newer draft when returning to the original tab and appending text', () => {
    const cache = createMockCacheService()
    vi.mocked(cacheService.get).mockImplementation(cache.get)
    vi.mocked(cacheService.set).mockImplementation(cache.set)
    vi.mocked(cacheService.subscribe).mockImplementation(cache.subscribe)
    mocks.getDraft.mockImplementation((props?: ComposerSurfaceProps) => ({ text: props?.text ?? '', tokens: [] }))
    const tab = (mode: 'visible' | 'hidden') => (
      <KeepAliveActivity mode={mode}>
        <ChatComposer topic={topic} onSend={vi.fn()} />
      </KeepAliveActivity>
    )

    const original = render(tab('visible'))
    act(() => mocks.surfaceProps?.onTextChange('Monday meeting\nBring notes'))
    original.rerender(tab('hidden'))
    const copy = render(tab('visible'))
    act(() => mocks.surfaceProps?.onTextChange('Friday meeting\nBring notes'))
    copy.unmount()

    original.rerender(tab('visible'))
    expect(mocks.surfaceProps?.text).toBe('Friday meeting\nBring notes')
    act(() => mocks.surfaceProps?.onTextChange(mocks.surfaceProps.text + '. Bring coffee.'))
    original.unmount()
    expect(cache.get('chat.composer_draft.topic-1')).toMatchObject({
      text: 'Friday meeting\nBring notes. Bring coffee.'
    })
  })

  it('does not let an unedited composer overwrite a newer draft from another tab on unmount', () => {
    const store = new Map<string, unknown>()
    vi.mocked(cacheService.get).mockImplementation((key: string) => store.get(key) as never)
    vi.mocked(cacheService.set).mockImplementation((key: string, value: unknown) => {
      store.set(key, value)
    })

    const tuesdayDraft = {
      text: 'Tuesday draft',
      tokens: [],
      files: [],
      knowledgeBaseIds: [],
      mentionedModelIds: [],
      modelMultiSelectMode: false
    }
    cacheService.set('chat.composer_draft.topic-1', tuesdayDraft, 60_000)
    mocks.getDraft.mockReturnValue({ text: 'Tuesday draft', tokens: [] })

    const originalTab = render(<ChatComposer topic={topic} onSend={vi.fn()} />)
    const secondTab = render(<ChatComposer topic={topic} onSend={vi.fn()} />)

    // Second tab edits the draft to Friday and unmounts
    cacheService.set('chat.composer_draft.topic-1', { ...tuesdayDraft, text: 'Friday draft' }, 60_000)
    mocks.getDraft.mockReturnValue({ text: 'Friday draft', tokens: [] })
    secondTab.unmount()

    // Original tab was never edited; its unmount must not overwrite Friday with Tuesday
    mocks.getDraft.mockReturnValue({ text: 'Tuesday draft', tokens: [] })
    originalTab.unmount()

    expect(cacheService.get('chat.composer_draft.topic-1')).toEqual(
      expect.objectContaining({
        text: 'Friday draft'
      })
    )
  })

  it('does not let an unedited empty composer clear a newer draft from another tab on topic switch', () => {
    const store = new Map<string, unknown>()
    vi.mocked(cacheService.get).mockImplementation((key: string) => store.get(key) as never)
    vi.mocked(cacheService.set).mockImplementation((key: string, value: unknown) => {
      store.set(key, value)
    })

    mocks.getDraft.mockReturnValue({ text: '', tokens: [] })

    const originalTab = render(<ChatComposer topic={topic} onSend={vi.fn()} />)

    // Another tab writes a new question for the same topic
    cacheService.set(
      'chat.composer_draft.topic-1',
      {
        text: 'New tab question',
        tokens: [],
        files: [],
        knowledgeBaseIds: [],
        mentionedModelIds: [],
        modelMultiSelectMode: false
      },
      60_000
    )

    // Original tab switches to another topic without ever editing topic-1
    originalTab.rerender(<ChatComposer topic={{ ...topic, id: 'topic-2' }} onSend={vi.fn()} />)

    expect(cacheService.get('chat.composer_draft.topic-1')).toEqual(
      expect.objectContaining({
        text: 'New tab question'
      })
    )
  })
  it('persists token-only draft changes when the serialized text stays unchanged', async () => {
    const url = 'https://example.com'
    const linkToken = {
      id: 'link:https://example.com/',
      kind: 'link',
      label: 'example.com',
      promptText: url,
      index: 0,
      textOffset: 0
    } as ComposerSerializedToken

    render(<ChatComposer topic={topic} onSend={vi.fn()} />)

    act(() => {
      mocks.surfaceProps?.onTextChange(url)
    })
    await waitFor(() => expect(mocks.surfaceProps?.text).toBe(url))
    vi.mocked(cacheService.set).mockClear()

    mocks.getDraft.mockReturnValue({ text: url, tokens: [linkToken] })
    act(() => {
      mocks.surfaceProps?.onDraftChange?.({ text: url, tokens: [linkToken] })
    })

    await waitFor(() => {
      expect(cacheService.set).toHaveBeenCalledWith(
        'chat.composer_draft.topic-1',
        {
          text: url,
          tokens: [linkToken],
          files: [],
          knowledgeBaseIds: [],
          mentionedModelIds: [],
          modelMultiSelectMode: false
        },
        undefined
      )
    })
  })

  it('clears the cached draft after a successful send', async () => {
    const onSend = vi.fn().mockResolvedValue(undefined)

    render(<ChatComposer topic={topic} onSend={onSend} />)

    act(() => {
      mocks.surfaceProps?.onTextChange('hello')
    })
    await waitFor(() => expect(mocks.surfaceProps?.text).toBe('hello'))

    mocks.getDraft.mockImplementation((surfaceProps?: ComposerSurfaceProps) => ({
      text: surfaceProps?.text ?? '',
      tokens: surfaceProps?.draftTokens?.map(serializeComposerToken) ?? []
    }))
    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text: 'hello', tokens: [] })
    })

    expect(onSend).toHaveBeenCalled()
    expect(vi.mocked(cacheService.set).mock.lastCall).toEqual([
      'chat.composer_draft.topic-1',
      {
        text: '',
        tokens: [],
        files: [],
        knowledgeBaseIds: [],
        mentionedModelIds: [],
        modelMultiSelectMode: false
      },
      undefined
    ])
  })

  it('does not write the draft cache while editing and restores it on cancel', async () => {
    const message = {
      id: 'message-1',
      role: 'user',
      topicId: topic.id,
      createdAt: '2026-01-01T00:00:00.000Z',
      status: 'success'
    } as const
    const parts = [{ type: 'text', text: 'old prompt' }] as any[]

    cacheService.set('chat.composer_draft.topic-1', {
      text: 'original draft',
      tokens: [],
      files: [],
      knowledgeBaseIds: [],
      mentionedModelIds: [],
      modelMultiSelectMode: false
    })
    render(
      <MessageEditingProvider>
        <StartEditingOnMount message={message as any} parts={parts} />
        <ChatComposer topic={topic} onSend={vi.fn()} />
      </MessageEditingProvider>
    )

    await waitFor(() => expect(mocks.surfaceProps?.editingState?.messageId).toBe('message-1'))
    vi.mocked(cacheService.set).mockClear()

    act(() => {
      mocks.surfaceProps?.onTextChange('edited text')
    })
    await waitFor(() => expect(mocks.surfaceProps?.text).toBe('edited text'))
    expect(cacheService.set).not.toHaveBeenCalledWith('chat.composer_draft.topic-1', expect.anything(), undefined)

    act(() => {
      mocks.surfaceProps?.editingState?.onCancel()
    })

    await waitFor(() => expect(mocks.surfaceProps?.editingState).toBeUndefined())
    expect(cacheService.get('chat.composer_draft.topic-1')).toMatchObject({ text: 'original draft' })
  })

  it('routes new topic shortcuts through the explicit parent action', () => {
    const onNewTopic = vi.fn()
    render(<ChatComposer topic={topic} onSend={vi.fn()} onNewTopic={onNewTopic} />)

    mocks.commandHandlers.get('topic.create')?.()

    expect(onNewTopic).toHaveBeenCalledWith(undefined)
    expect(mocks.createTopic).not.toHaveBeenCalled()
  })

  it('routes draft home assistant changes to the draft handler', async () => {
    const onDraftAssistantChange = vi.fn()
    const view = render(
      <ChatHomeComposer topic={topic} onSend={vi.fn()} onDraftAssistantChange={onDraftAssistantChange} />
    )

    expect(mocks.setMentionedModels).not.toHaveBeenCalledWith([model])
    mocks.setMentionedModels.mockClear()

    fireEvent.click(screen.getByText('select assistant 2'))

    mocks.assistant = { ...mocks.assistant, id: 'assistant-2' }
    mocks.model = modelB
    mocks.mentionedModels = []
    view.rerender(
      <ChatHomeComposer
        topic={{ ...topic, assistantId: 'assistant-2' }}
        onSend={vi.fn()}
        onDraftAssistantChange={onDraftAssistantChange}
      />
    )

    await waitFor(() => {
      expect(screen.getByTestId('model-selector')).toHaveAttribute('data-value-count', '1')
      expect(screen.getByTestId('composer-send-accessory')).toHaveTextContent('Model B')
    })
    expect(mocks.setMentionedModels).not.toHaveBeenCalledWith([modelB])
    expect(onDraftAssistantChange).toHaveBeenCalledWith('assistant-2')
    expect(mocks.updateTopic).not.toHaveBeenCalled()
  })

  it('uses the draft home model selector as single-select until multi-select is enabled', async () => {
    const view = render(<ChatHomeComposer topic={topic} onSend={vi.fn()} />)

    const selector = screen.getByTestId('model-selector')

    expect(selector).toHaveAttribute('data-value-count', '1')

    fireEvent.click(screen.getByText('select model 2'))

    expect(mocks.setMentionedModels).toHaveBeenCalledWith([modelB])
    expect(screen.getByTestId('model-selector')).toHaveAttribute('data-value-count', '1')
    expect(screen.getByTestId('composer-send-accessory')).toHaveTextContent('Model B')
    expect(mocks.setModel).toHaveBeenCalledWith(modelB, {})

    mocks.model = undefined
    mocks.modelPending = true
    view.rerender(<ChatHomeComposer topic={topic} onSend={vi.fn()} />)

    await waitFor(() => {
      expect(screen.getByTestId('model-selector')).toHaveAttribute('data-value-count', '1')
      expect(screen.getByTestId('composer-send-accessory')).toHaveTextContent('Model B')
    })
  })

  it('dispatches each topic last-used model after switching the reused composer', async () => {
    mocks.model = modelB
    const onSend = vi.fn().mockResolvedValue(undefined)
    const conversation = (id: string, lastModel: Model) => (
      <ChatComposerStateProvider
        topicId={id}
        value={{
          contextUsage: null,
          lastUsedModelId: lastModel.id,
          lastUsedModelPending: false,
          providerQuotaExhausted: false,
          suggestSubscriptionModel: false,
          chatTarget: undefined,
          assistantContext: undefined,
          providers: undefined
        }}>
        <ChatHomeComposer topic={{ ...topic, id }} onSend={onSend} />
      </ChatComposerStateProvider>
    )
    const view = render(conversation('topic-b', modelB))
    view.rerender(conversation(topic.id, model))
    await mocks.surfaceProps?.onSendDraft({ text: 'cloud follow-up', tokens: [] })
    expect(onSend).toHaveBeenLastCalledWith('cloud follow-up', expect.objectContaining({ mentionedModels: [model.id] }))
    expect(screen.getByTestId('composer-send-accessory')).toHaveTextContent('Model A')

    view.rerender(conversation('topic-b', modelB))
    expect(screen.getByTestId('composer-send-accessory')).toHaveTextContent('Model B')
    await mocks.surfaceProps?.onSendDraft({ text: 'local follow-up', tokens: [] })
    expect(onSend).toHaveBeenLastCalledWith(
      'local follow-up',
      expect.objectContaining({ mentionedModels: [modelB.id] })
    )
  })

  it('submits the restored last-used model for an assistant-less topic', async () => {
    mocks.assistant = undefined
    const onSend = vi.fn().mockResolvedValue(undefined)
    render(
      <ChatHomeComposer topic={{ ...topic, assistantId: undefined }} onSend={onSend} lastUsedModelId={modelB.id} />
    )
    await waitFor(() => expect(screen.getByTestId('composer-send-accessory')).toHaveTextContent('Model B'))
    await mocks.surfaceProps?.onSendDraft({ text: 'restored model', tokens: [] })
    expect(onSend).toHaveBeenCalledWith('restored model', expect.objectContaining({ mentionedModels: [modelB.id] }))
  })

  it('keeps dispatching the visible restored model after history is cleared in place', async () => {
    mocks.assistant = undefined
    const onSend = vi.fn().mockResolvedValue(undefined)
    const unlinked = { ...topic, assistantId: undefined }
    const view = render(<ChatHomeComposer topic={unlinked} onSend={onSend} lastUsedModelId={modelB.id} />)
    await waitFor(() => expect(screen.getByTestId('composer-send-accessory')).toHaveTextContent('Model B'))
    // Clearing messages drops the last-used model while the picker keeps showing B.
    view.rerender(<ChatHomeComposer topic={unlinked} onSend={onSend} lastUsedModelId={null} />)
    await waitFor(() => expect(screen.getByTestId('composer-send-accessory')).toHaveTextContent('Model B'))
    await mocks.surfaceProps?.onSendDraft({ text: 'after clear', tokens: [] })
    expect(onSend).toHaveBeenCalledWith('after clear', expect.objectContaining({ mentionedModels: [modelB.id] }))
  })

  it('uses the restored model for assistant-bound attachment capabilities', async () => {
    mocks.lastModelAudio = true
    try {
      render(<ChatHomeComposer topic={topic} onSend={vi.fn()} lastUsedModelId={modelB.id} />)
      await waitFor(() => expect(mocks.derivedToolState?.extensions).toContain('.mp3'))
    } finally {
      mocks.lastModelAudio = false
    }
  })

  it('preserves a user model choice while last-used history is pending', async () => {
    const view = render(<ChatHomeComposer topic={topic} onSend={vi.fn()} lastUsedModelPending />)
    fireEvent.click(screen.getByText('select model 2'))
    view.rerender(<ChatHomeComposer topic={topic} onSend={vi.fn()} lastUsedModelId={model.id} />)
    await waitFor(() => expect(screen.getByTestId('composer-send-accessory')).toHaveTextContent('Model B'))
  })

  it('preserves explicit multi-select mode through pending history', async () => {
    const view = render(<ChatHomeComposer topic={topic} onSend={vi.fn()} lastUsedModelPending />)
    fireEvent.click(screen.getByText('toggle model multi select'))
    fireEvent.click(screen.getByText('select models 1 and 2'))
    view.rerender(<ChatHomeComposer topic={topic} onSend={vi.fn()} lastUsedModelId={model.id} />)
    await waitFor(() => expect(screen.getByTestId('model-selector')).toHaveAttribute('data-multi-select-mode', 'true'))
    expect(screen.getByTestId('model-selector')).toHaveAttribute('data-value-count', '2')
  })

  it('preserves explicit empty selection through pending history', async () => {
    const view = render(<ChatHomeComposer topic={topic} onSend={vi.fn()} lastUsedModelPending />)
    fireEvent.click(screen.getByText('clear model selection'))
    view.rerender(<ChatHomeComposer topic={topic} onSend={vi.fn()} lastUsedModelId={model.id} />)
    await waitFor(() => expect(screen.getByTestId('model-selector')).toHaveAttribute('data-value-count', '0'))
    expect(mocks.surfaceProps?.sendDisabled).toBe(true)
  })

  it('preserves hydrated single-model draft through pending history', async () => {
    MockCacheUtils.setInitialState({
      memory: [
        [
          'chat.composer_draft.topic-1',
          {
            text: 'saved',
            tokens: [],
            files: [],
            knowledgeBaseIds: [],
            mentionedModelIds: [modelB.id],
            modelMultiSelectMode: false
          }
        ]
      ]
    })
    const onSend = vi.fn().mockResolvedValue(undefined)
    const view = render(<ChatHomeComposer topic={topic} onSend={onSend} lastUsedModelPending />)
    await waitFor(() => expect(screen.getByTestId('composer-send-accessory')).toHaveTextContent('Model B'))
    view.rerender(<ChatHomeComposer topic={topic} onSend={onSend} lastUsedModelId={model.id} />)
    await waitFor(() => expect(screen.getByTestId('composer-send-accessory')).toHaveTextContent('Model B'))
    await mocks.surfaceProps?.onSendDraft({ text: 'saved', tokens: [] })
    expect(onSend).toHaveBeenCalledWith('saved', expect.objectContaining({ mentionedModels: [modelB.id] }))
  })

  it('sends with the restored history model when the retained assistant model is unavailable', async () => {
    mocks.model = undefined
    mocks.modelMissing = true
    const onSend = vi.fn().mockResolvedValue(undefined)
    render(<ChatHomeComposer topic={topic} onSend={onSend} lastUsedModelId={modelB.id} />)
    await waitFor(() => expect(screen.getByTestId('composer-send-accessory')).toHaveTextContent('Model B'))
    act(() => mocks.surfaceProps?.onTextChange('restored model message'))
    expect(mocks.surfaceProps?.sendDisabled).toBe(false)
    expect(mocks.surfaceProps?.sendBlockedReason).toBeUndefined()
    await mocks.surfaceProps?.onSendDraft({ text: 'restored model message', tokens: [] })
    expect(onSend).toHaveBeenCalledWith(
      'restored model message',
      expect.objectContaining({ mentionedModels: [modelB.id] })
    )
    expect(mocks.setModel).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalledWith('code.model_required')
  })

  it('keeps sending blocked when neither the assistant nor history resolves a model', async () => {
    mocks.model = undefined
    mocks.modelMissing = true
    const onSend = vi.fn()
    render(<ChatHomeComposer topic={topic} onSend={onSend} />)
    act(() => mocks.surfaceProps?.onTextChange('no model message'))
    expect(mocks.surfaceProps?.sendDisabled).toBe(true)
    await mocks.surfaceProps?.onSendDraft({ text: 'no model message', tokens: [] })
    expect(onSend).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledWith('code.model_required')
  })

  it('restores an explicitly empty multi-select draft without history seeding', async () => {
    MockCacheUtils.setInitialState({
      memory: [
        [
          'chat.composer_draft.topic-1',
          {
            text: 'saved',
            tokens: [],
            files: [],
            knowledgeBaseIds: [],
            mentionedModelIds: [],
            modelMultiSelectMode: true
          }
        ]
      ]
    })
    render(<ChatHomeComposer topic={topic} onSend={vi.fn()} lastUsedModelId={modelB.id} />)
    await waitFor(() => expect(screen.getByTestId('model-selector')).toHaveAttribute('data-multi-select-mode', 'true'))
    expect(screen.getByTestId('model-selector')).toHaveAttribute('data-value-count', '0')
    expect(mocks.surfaceProps?.sendDisabled).toBe(true)
  })

  it('passes the restored effective submitted model to the tool runtime', async () => {
    render(<ChatHomeComposer topic={topic} onSend={vi.fn()} lastUsedModelId={modelB.id} />)
    await waitFor(() => expect(screen.getByTestId('composer-send-accessory')).toHaveTextContent('Model B'))
    expect(mocks.toolRuntimeModel?.id).toBe(modelB.id)
  })

  it('keeps an ordinary empty draft available for history seeding', async () => {
    MockCacheUtils.setInitialState({
      memory: [
        [
          'chat.composer_draft.topic-1',
          {
            text: 'saved',
            tokens: [],
            files: [],
            knowledgeBaseIds: [],
            mentionedModelIds: [],
            modelMultiSelectMode: false
          }
        ]
      ]
    })
    render(<ChatHomeComposer topic={topic} onSend={vi.fn()} lastUsedModelId={modelB.id} />)
    await waitFor(() => expect(screen.getByTestId('composer-send-accessory')).toHaveTextContent('Model B'))
    expect(screen.getByTestId('model-selector')).toHaveAttribute('data-multi-select-mode', 'false')
  })

  it('keeps the selected model in the next send after the assistant model refresh completes', async () => {
    const user = userEvent.setup()
    const onSend = vi.fn().mockResolvedValue(undefined)
    const view = render(<ChatHomeComposer topic={topic} onSend={onSend} />)

    await user.click(screen.getByText('select model 2'))

    mocks.assistant = { ...mocks.assistant, modelId: modelB.id }
    mocks.model = modelB
    view.rerender(<ChatHomeComposer topic={topic} onSend={onSend} />)

    await waitFor(() => {
      expect(screen.getByTestId('composer-send-accessory')).toHaveTextContent('Model B')
      expect(mocks.mentionedModels).toEqual([])
    })

    await mocks.surfaceProps?.onSendDraft({ text: 'use the new model', tokens: [] })

    expect(onSend).toHaveBeenCalledWith('use the new model', expect.objectContaining({ mentionedModels: [modelB.id] }))
  })

  it('does not hydrate draft home model selection from mentioned-model cache', () => {
    vi.mocked(cacheService.getCasual).mockImplementation((key: string) =>
      key.startsWith('inputbar-mentioned-models-') ? [model, modelB] : ''
    )

    render(<ChatHomeComposer topic={topic} onSend={vi.fn()} />)

    expect(screen.getByTestId('model-selector')).toHaveAttribute('data-value-count', '1')
    expect(screen.getByTestId('composer-send-accessory')).toHaveTextContent('Model A')
  })

  it('does not hydrate the docked model selector from mentioned-model cache', () => {
    vi.mocked(cacheService.getCasual).mockImplementation((key: string) =>
      key.startsWith('inputbar-mentioned-models-') ? [model, modelB] : ''
    )

    render(<ChatComposer topic={topic} onSend={vi.fn()} useMentionedModelSelector />)

    expect(screen.getByTestId('model-selector')).toHaveAttribute('data-value-count', '1')
    expect(screen.getByText(/Model A/)).toBeInTheDocument()
  })

  it('sends selected model ids from the model selector without editor model tokens', async () => {
    const onSend = vi.fn().mockResolvedValue(undefined)
    render(<ChatHomeComposer topic={topic} onSend={onSend} />)

    fireEvent.click(screen.getByText('toggle model multi select'))
    fireEvent.click(screen.getByText('select models 1 and 2'))

    expect(mocks.setMentionedModels).toHaveBeenCalledWith([model, modelB])

    await mocks.surfaceProps?.onSendDraft({ text: 'hello', tokens: [] })

    expect(onSend).toHaveBeenCalledWith(
      'hello',
      expect.objectContaining({
        mentionedModels: [model.id, modelB.id],
        userMessageParts: [{ type: 'text', text: 'hello' }]
      })
    )
  })

  it('shows locked mentioned models while editing a multi-model user message', async () => {
    mocks.mentionedModels = []
    const forkAndResend = vi.fn().mockResolvedValue(undefined)
    mocks.chatWrite = { pause: vi.fn(), editMessage: vi.fn(), resend: vi.fn(), forkAndResend }
    mocks.model = { ...model, providerId: 'openai-codex', supportsFastMode: true }
    const message = {
      id: 'message-1',
      role: 'user',
      topicId: topic.id,
      createdAt: '2026-01-01T00:00:00.000Z',
      status: 'success'
    } as const
    const parts = [{ type: 'text', text: 'old prompt' }] as any[]

    render(
      <MessageEditingProvider>
        <StartEditingWithLockedModelsOnMount
          message={message as any}
          parts={parts}
          lockedMentionedModels={[model, modelB]}
        />
        <ChatComposer topic={topic} onSend={vi.fn()} useMentionedModelSelector />
      </MessageEditingProvider>
    )

    await waitFor(() => expect(mocks.surfaceProps?.editingState?.messageId).toBe('message-1'))
    const trigger = screen.getByTestId('selected-models-trigger')

    expect(trigger).toHaveAttribute('data-model-count', '2')
    expect(trigger).toHaveAttribute('data-disabled', 'true')
    expect(trigger).toHaveAttribute('data-suppress-selection-popover', 'true')
    expect(screen.queryByTestId('model-selector')).not.toBeInTheDocument()

    fireEvent.click(screen.getByText('trigger clear models'))
    fireEvent.click(screen.getByText('trigger restore model'))

    expect(mocks.setMentionedModels).not.toHaveBeenCalled()
    expect(mocks.speedControlProps).toBeUndefined()

    await mocks.surfaceProps?.onSendDraft({ text: 'edited prompt', tokens: [] })

    expect(forkAndResend).toHaveBeenCalledWith('message-1', [{ type: 'text', text: 'edited prompt' }], undefined)
  })

  it('does not lock the model selector while editing without a multi-model cohort', async () => {
    const message = {
      id: 'message-1',
      role: 'user',
      topicId: topic.id,
      createdAt: '2026-01-01T00:00:00.000Z',
      status: 'success'
    } as const
    const parts = [{ type: 'text', text: 'old prompt' }] as any[]

    render(
      <MessageEditingProvider>
        <StartEditingOnMount message={message as any} parts={parts} />
        <ChatComposer topic={topic} onSend={vi.fn()} useMentionedModelSelector />
      </MessageEditingProvider>
    )

    await waitFor(() => expect(mocks.surfaceProps?.editingState?.messageId).toBe('message-1'))

    expect(screen.getByTestId('model-selector')).toBeInTheDocument()
    expect(screen.getByTestId('selected-models-trigger')).toHaveAttribute('data-disabled', 'false')
  })

  it('does not carry models selected during an edit into the next normal send', async () => {
    const user = userEvent.setup()
    const onSend = vi.fn().mockResolvedValue(undefined)
    const forkAndResend = vi.fn().mockResolvedValue(undefined)
    mocks.chatWrite = { pause: vi.fn(), editMessage: vi.fn(), resend: vi.fn(), forkAndResend }
    const message = {
      id: 'message-1',
      role: 'user',
      topicId: topic.id,
      createdAt: '2026-01-01T00:00:00.000Z',
      status: 'success'
    } as const
    const parts = [{ type: 'text', text: 'old prompt' }] as any[]

    render(
      <MessageEditingProvider>
        <StartEditingButton message={message as any} parts={parts} />
        <ChatComposer topic={topic} onSend={onSend} useMentionedModelSelector />
      </MessageEditingProvider>
    )

    await user.click(screen.getByRole('button', { name: 'start editing' }))
    await waitFor(() => expect(mocks.surfaceProps?.editingState?.messageId).toBe('message-1'))
    await user.click(screen.getByText('toggle model multi select'))
    await user.click(screen.getByText('select models 1 and 2'))

    await mocks.surfaceProps?.onSendDraft({ text: 'edited prompt', tokens: [] })

    await waitFor(() => expect(mocks.surfaceProps?.editingState).toBeUndefined())
    expect(screen.getByTestId('model-selector')).toHaveAttribute('data-multi-select-mode', 'false')
    expect(screen.getByTestId('model-selector')).toHaveAttribute('data-value-count', '1')

    await mocks.surfaceProps?.onSendDraft({ text: 'next prompt', tokens: [] })

    expect(onSend).toHaveBeenCalledWith('next prompt', expect.objectContaining({ mentionedModels: [model.id] }))
  })

  it('restores the resolved runtime model when editing started while model loading was pending', async () => {
    const user = userEvent.setup()
    const onSend = vi.fn().mockResolvedValue(undefined)
    const forkAndResend = vi.fn().mockResolvedValue(undefined)
    mocks.chatWrite = { pause: vi.fn(), editMessage: vi.fn(), resend: vi.fn(), forkAndResend }
    mocks.model = undefined
    mocks.modelPending = true
    const message = {
      id: 'message-1',
      role: 'user',
      topicId: topic.id,
      createdAt: '2026-01-01T00:00:00.000Z',
      status: 'success'
    } as const
    const parts = [{ type: 'text', text: 'old prompt' }] as any[]
    const view = render(
      <MessageEditingProvider>
        <StartEditingButton message={message as any} parts={parts} />
        <ChatComposer topic={topic} onSend={onSend} useMentionedModelSelector />
      </MessageEditingProvider>
    )

    await user.click(screen.getByRole('button', { name: 'start editing' }))
    await waitFor(() => expect(mocks.surfaceProps?.editingState?.messageId).toBe('message-1'))

    mocks.model = model
    mocks.modelPending = false
    view.rerender(
      <MessageEditingProvider>
        <StartEditingButton message={message} parts={parts} />
        <ChatComposer topic={topic} onSend={onSend} useMentionedModelSelector />
      </MessageEditingProvider>
    )

    await mocks.surfaceProps?.onSendDraft({ text: 'edited prompt', tokens: [] })

    await waitFor(() => expect(mocks.surfaceProps?.editingState).toBeUndefined())
    expect(screen.getByTestId('model-selector')).toHaveAttribute('data-value-count', '1')

    await mocks.surfaceProps?.onSendDraft({ text: 'next prompt', tokens: [] })

    expect(onSend).toHaveBeenCalledWith('next prompt', expect.objectContaining({ mentionedModels: [model.id] }))
  })

  it('hydrates Composer from an edited message and restores the previous draft on cancel', async () => {
    const message = {
      id: 'message-1',
      role: 'user',
      topicId: topic.id,
      createdAt: '2026-01-01T00:00:00.000Z',
      status: 'success'
    } as const
    const parts = [
      {
        type: 'text',
        text: '<blockquote>\n\nSelected text\n</blockquote>\n\nFollow up',
        providerMetadata: {
          cherry: {
            composer: {
              version: 1,
              tokens: [
                {
                  id: 'quote-1',
                  kind: 'quote',
                  label: 'Quote',
                  description: 'Selected text',
                  index: 0,
                  textOffset: 0,
                  promptText: '<blockquote>\n\nSelected text\n</blockquote>'
                }
              ]
            }
          }
        }
      },
      {
        type: 'file',
        url: 'file:///tmp/default-topic.png',
        mediaType: '.png',
        filename: 'default-topic.png'
      },
      {
        type: 'file',
        url: 'file:///tmp/report.pdf',
        mediaType: '.pdf',
        filename: 'report.pdf'
      }
    ] as any[]

    MockCacheUtils.setInitialState({
      memory: [['chat.composer_draft.topic-1', { text: 'original draft', tokens: [], files: [], knowledgeBaseIds: [] }]]
    })
    render(
      <MessageEditingProvider>
        <StartEditingOnMount message={message as any} parts={parts as any} />
        <ChatComposer topic={topic} onSend={vi.fn()} />
      </MessageEditingProvider>
    )

    await waitFor(() => expect(mocks.surfaceProps?.editingState?.messageId).toBe('message-1'))
    expect(mocks.surfaceProps?.text).toBe('<blockquote>\n\nSelected text\n</blockquote>\n\nFollow up')
    expect(mocks.surfaceProps?.draftTokens).toEqual([
      expect.objectContaining({
        id: 'quote-1',
        kind: 'quote',
        label: 'Quote',
        textOffset: 0
      }),
      expect.objectContaining({
        kind: 'file',
        label: 'default-topic.png',
        payload: expect.objectContaining({
          type: 'image',
          previewUrl: 'file:///tmp/default-topic.png'
        })
      }),
      expect.objectContaining({
        kind: 'file',
        label: 'report.pdf',
        payload: expect.objectContaining({
          type: 'document',
          previewUrl: 'file:///tmp/report.pdf'
        })
      })
    ])

    act(() => {
      mocks.surfaceProps?.editingState?.onCancel()
    })

    await waitFor(() => expect(mocks.surfaceProps?.editingState).toBeUndefined())
    expect(mocks.surfaceProps?.text).toBe('original draft')
    expect(mocks.surfaceProps?.draftTokens).toEqual([])
  })

  it('restores the real live draft after editing from an active history preview', async () => {
    seedInputHistory(['history entry'])
    const liveQuote = {
      id: 'quote:live',
      kind: 'quote' as const,
      label: 'Live quote',
      promptText: 'live quoted context',
      index: 0,
      textOffset: 0
    }
    const liveDraft = { text: 'live draft', tokens: [liveQuote] }
    const liveFile = { fileTokenSourceId: 'live-file', name: 'live.pdf', path: '/tmp/live.pdf' } as any
    const liveKnowledgeBase = { id: 'kb-live', name: 'Live KB', documentCount: 1 } as KnowledgeBase
    mocks.files = [liveFile]
    mocks.mentionedModels = [model, modelB]
    mocks.selectedKnowledgeBases = [liveKnowledgeBase]
    mocks.knowledgeBases = [liveKnowledgeBase]
    mocks.getDraft.mockReturnValue(liveDraft)
    MockCacheUtils.setInitialState({
      memory: [
        [
          'chat.composer_draft.topic-1',
          {
            ...liveDraft,
            files: [liveFile],
            knowledgeBaseIds: [liveKnowledgeBase.id],
            mentionedModelIds: [model.id, modelB.id],
            modelMultiSelectMode: true
          }
        ]
      ]
    })
    const message = {
      id: 'message-history-edit',
      role: 'user',
      topicId: topic.id,
      createdAt: '2026-01-01T00:00:00.000Z',
      status: 'success'
    }

    render(
      <MessageEditingProvider>
        <StartEditingButton message={message} parts={[{ type: 'text', text: 'edited message' }]} />
        <ChatComposer topic={topic} onSend={vi.fn()} />
      </MessageEditingProvider>
    )

    act(() => {
      expect(mocks.surfaceProps?.onInputHistoryNavigate?.('up')).toBe(true)
    })
    await waitFor(() => expect(mocks.surfaceProps?.text).toBe('history entry'))
    fireEvent.click(screen.getByRole('button', { name: 'start editing' }))
    await waitFor(() => expect(mocks.surfaceProps?.editingState?.messageId).toBe(message.id))
    expect(mocks.replaceDraft).toHaveBeenLastCalledWith({ text: 'edited message', tokens: [] })

    act(() => {
      mocks.surfaceProps?.editingState?.onCancel()
    })
    await waitFor(() => expect(mocks.surfaceProps?.editingState).toBeUndefined())
    expect(mocks.replaceDraft).toHaveBeenLastCalledWith(liveDraft, { emitUpdate: false, resetHistory: true })
    expect(mocks.files).toEqual([liveFile])
    expect(mocks.mentionedModels).toEqual([model, modelB])
    expect(mocks.selectedKnowledgeBases).toEqual([liveKnowledgeBase])

    act(() => {
      expect(mocks.surfaceProps?.onInputHistoryNavigate?.('down')).toBe(false)
    })
    expect(mocks.replaceDraft).toHaveBeenLastCalledWith(liveDraft, { emitUpdate: false, resetHistory: true })

    act(() => {
      expect(mocks.surfaceProps?.onInputHistoryNavigate?.('up')).toBe(true)
    })
    act(() => {
      expect(mocks.surfaceProps?.onInputHistoryNavigate?.('down')).toBe(true)
    })
    expect(mocks.replaceDraft).toHaveBeenLastCalledWith(liveDraft, { emitUpdate: false, resetHistory: true })
  })

  it('locates the edited message from the Composer editing state', async () => {
    const message = {
      id: 'message-1',
      role: 'user',
      topicId: topic.id,
      createdAt: '2026-01-01T00:00:00.000Z',
      status: 'success'
    } as const

    render(
      <MessageEditingProvider>
        <StartEditingOnMount message={message as any} parts={[{ type: 'text', text: 'old' }] as any} />
        <ChatComposer topic={topic} onSend={vi.fn()} />
      </MessageEditingProvider>
    )

    await waitFor(() => expect(mocks.surfaceProps?.editingState?.messageId).toBe('message-1'))

    act(() => {
      mocks.surfaceProps?.editingState?.onLocate?.()
    })

    expect(mocks.eventEmit).toHaveBeenCalledWith('LOCATE_MESSAGE:message-1', true)
  })

  it('saves an edited user message in place without resending', async () => {
    const forkAndResend = vi.fn().mockResolvedValue(undefined)
    const editMessage = vi.fn().mockResolvedValue(undefined)
    mocks.chatWrite = { pause: vi.fn(), editMessage, resend: vi.fn(), forkAndResend }
    const message = {
      id: 'message-1',
      role: 'user',
      topicId: topic.id,
      createdAt: '2026-01-01T00:00:00.000Z',
      status: 'success'
    } as const

    render(
      <MessageEditingProvider>
        <StartEditingOnMount message={message as any} parts={[{ type: 'text', text: 'old prompt' }] as any} />
        <ChatComposer topic={topic} onSend={vi.fn()} />
      </MessageEditingProvider>
    )

    await waitFor(() => expect(mocks.surfaceProps?.editingState?.messageId).toBe('message-1'))

    await act(async () => {
      await mocks.surfaceProps?.editingState?.onSave?.({ text: 'edited prompt', tokens: [] })
    })

    expect(editMessage).toHaveBeenCalledWith('message-1', [{ type: 'text', text: 'edited prompt' }])
    expect(forkAndResend).not.toHaveBeenCalled()
    await waitFor(() => expect(mocks.surfaceProps?.editingState).toBeUndefined())
  })

  it('exits edit mode and restores the saved draft when the topic changes', async () => {
    const forkAndResend = vi.fn().mockResolvedValue(undefined)
    mocks.chatWrite = { pause: vi.fn(), editMessage: vi.fn(), resend: vi.fn(), forkAndResend }
    const message = {
      id: 'message-1',
      role: 'user',
      topicId: topic.id,
      createdAt: '2026-01-01T00:00:00.000Z',
      status: 'success'
    } as const
    const nextTopic = { ...topic, id: 'topic-2' }
    MockCacheUtils.setInitialState({
      memory: [['chat.composer_draft.topic-2', { text: 'topic 2 draft', tokens: [], files: [], knowledgeBaseIds: [] }]]
    })
    const onSend = vi.fn().mockResolvedValue(undefined)
    cacheService.set('chat.composer_draft.topic-1', {
      text: 'original draft',
      tokens: [],
      files: [],
      knowledgeBaseIds: [],
      mentionedModelIds: [],
      modelMultiSelectMode: false
    })
    const view = render(
      <MessageEditingProvider>
        <StartEditingOnMount message={message as any} parts={[{ type: 'text', text: 'old' }] as any} />
        <ChatComposer topic={topic} onSend={onSend} />
      </MessageEditingProvider>
    )

    await waitFor(() => expect(mocks.surfaceProps?.editingState?.messageId).toBe('message-1'))
    expect(mocks.surfaceProps?.text).toBe('old')

    view.rerender(
      <MessageEditingProvider>
        <StartEditingOnMount enabled={false} message={message} parts={[{ type: 'text', text: 'old' }]} />
        <ChatComposer topic={nextTopic} onSend={onSend} />
      </MessageEditingProvider>
    )

    await waitFor(() => expect(mocks.surfaceProps?.editingState).toBeUndefined())
    expect(mocks.surfaceProps?.text).toBe('topic 2 draft')
    expect(cacheService.get('chat.composer_draft.topic-1')).toMatchObject({ text: 'original draft' })

    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text: 'topic 2 draft', tokens: [] })
    })

    expect(forkAndResend).not.toHaveBeenCalled()
    expect(onSend).toHaveBeenCalledWith(
      'topic 2 draft',
      expect.objectContaining({
        userMessageParts: [{ type: 'text', text: 'topic 2 draft' }]
      })
    )
  })

  it('preserves Cherry file metadata when resending an edited message with an existing attachment', async () => {
    const editMessage = vi.fn().mockResolvedValue(undefined)
    const resend = vi.fn().mockResolvedValue(undefined)
    const forkAndResend = vi.fn().mockResolvedValue(undefined)
    mocks.chatWrite = { pause: vi.fn(), editMessage, resend, forkAndResend }
    const message = {
      id: 'message-1',
      role: 'user',
      topicId: topic.id,
      createdAt: '2026-01-01T00:00:00.000Z',
      status: 'success'
    } as const
    const filePart = {
      type: 'file',
      url: 'file:///tmp/report.pdf',
      mediaType: 'application/pdf',
      filename: 'report.pdf',
      providerMetadata: {
        cherry: {
          fileEntryId: 'file-entry-1'
        }
      }
    }

    render(
      <MessageEditingProvider>
        <StartEditingOnMount message={message as any} parts={[{ type: 'text', text: 'old text' }, filePart] as any} />
        <ChatComposer topic={topic} onSend={vi.fn()} />
      </MessageEditingProvider>
    )

    await waitFor(() => expect(mocks.surfaceProps?.editingState?.messageId).toBe('message-1'))
    const fileToken = mocks.surfaceProps?.tokens.find((token) => token.kind === 'file')
    expect(fileToken).toBeDefined()
    expect(fileToken?.id).toMatch(/^file:.+/)
    expect(fileToken?.id).not.toBe('file:file-entry-1')
    expect((fileToken?.payload as any)?.fileTokenSourceId).not.toBe('file-entry-1')

    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({
        text: 'new text',
        tokens: [serializeComposerToken(fileToken!)]
      })
    })

    const editedParts = forkAndResend.mock.calls[0]?.[1] as Array<Record<string, unknown>>
    expect(editedParts.find((part) => part.type === 'file')).toEqual({
      ...filePart,
      providerMetadata: {
        cherry: {
          fileEntryId: 'file-entry-1',
          fileTokenSourceId: fileToken?.id.slice('file:'.length)
        }
      }
    })
    expect(forkAndResend).toHaveBeenCalledWith('message-1', expect.any(Array), {
      reasoningEffort: 'default',
      serviceTier: 'standard',
      fastMode: false
    })
    expect(editMessage).not.toHaveBeenCalled()
    expect(resend).not.toHaveBeenCalled()
  })

  it('keeps edited message file tokens at their persisted text offsets', async () => {
    const editMessage = vi.fn().mockResolvedValue(undefined)
    const resend = vi.fn().mockResolvedValue(undefined)
    const forkAndResend = vi.fn().mockResolvedValue(undefined)
    mocks.chatWrite = { pause: vi.fn(), editMessage, resend, forkAndResend }
    const message = {
      id: 'message-1',
      role: 'user',
      topicId: topic.id,
      createdAt: '2026-01-01T00:00:00.000Z',
      status: 'success'
    } as const
    const filePart = {
      type: 'file',
      url: 'file:///tmp/test.pdf',
      mediaType: 'application/pdf',
      filename: 'test.pdf',
      providerMetadata: {
        cherry: {
          fileEntryId: 'file-entry-1'
        }
      }
    }
    const fileToken: ComposerSerializedToken = {
      id: 'file:file-entry-1',
      kind: 'file',
      label: 'test.pdf',
      index: 0,
      textOffset: 0,
      promptText: 'test.pdf',
      payload: {
        type: 'document',
        ext: '.pdf',
        name: 'test.pdf',
        origin_name: 'test.pdf'
      }
    }

    render(
      <MessageEditingProvider>
        <StartEditingOnMount
          message={message as any}
          parts={
            [
              {
                type: 'text',
                text: 'test.pdf 你好',
                providerMetadata: {
                  cherry: {
                    composer: {
                      version: 1,
                      tokens: [fileToken]
                    }
                  }
                }
              },
              filePart
            ] as any
          }
        />
        <ChatComposer topic={topic} onSend={vi.fn()} />
      </MessageEditingProvider>
    )

    await waitFor(() => expect(mocks.surfaceProps?.editingState?.messageId).toBe('message-1'))
    const rewrittenToken = mocks.surfaceProps?.draftTokens?.[0]
    expect(rewrittenToken).toEqual(
      expect.objectContaining({
        kind: 'file',
        label: 'test.pdf',
        textOffset: 0
      })
    )
    expect(rewrittenToken?.id).toMatch(/^file:.+/)
    expect(rewrittenToken?.id).not.toBe(fileToken.id)
    expect(mocks.surfaceProps?.tokens).toEqual([expect.objectContaining({ id: rewrittenToken?.id, kind: 'file' })])

    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({
        text: 'test.pdf 你好',
        tokens: [rewrittenToken!]
      })
    })

    const editedParts = forkAndResend.mock.calls[0]?.[1] as Array<Record<string, any>>
    expect(editedParts[0]).toMatchObject({
      type: 'text',
      text: 'test.pdf 你好',
      providerMetadata: {
        cherry: {
          composer: {
            tokens: [expect.objectContaining({ id: rewrittenToken?.id, kind: 'file', textOffset: 0 })]
          }
        }
      }
    })
    expect(editedParts.find((part) => part.type === 'file')).toEqual({
      ...filePart,
      providerMetadata: {
        cherry: {
          fileEntryId: 'file-entry-1',
          fileTokenSourceId: rewrittenToken?.id.slice('file:'.length)
        }
      }
    })
    expect(editMessage).not.toHaveBeenCalled()
    expect(resend).not.toHaveBeenCalled()
  })

  it('re-links multiple edited file tokens to their original parts by source id regardless of order', async () => {
    const editMessage = vi.fn().mockResolvedValue(undefined)
    const resend = vi.fn().mockResolvedValue(undefined)
    const forkAndResend = vi.fn().mockResolvedValue(undefined)
    mocks.chatWrite = { pause: vi.fn(), editMessage, resend, forkAndResend }
    const message = {
      id: 'message-1',
      role: 'user',
      topicId: topic.id,
      createdAt: '2026-01-01T00:00:00.000Z',
      status: 'success'
    } as const
    const pdfPart = {
      type: 'file',
      url: 'file:///tmp/a.pdf',
      mediaType: 'application/pdf',
      filename: 'a.pdf',
      providerMetadata: { cherry: { fileEntryId: 'entry-pdf' } }
    }
    const pngPart = {
      type: 'file',
      url: 'file:///tmp/b.png',
      mediaType: '.png',
      filename: 'b.png',
      providerMetadata: { cherry: { fileEntryId: 'entry-png' } }
    }
    const pdfToken: ComposerSerializedToken = {
      id: 'file:entry-pdf',
      kind: 'file',
      label: 'a.pdf',
      index: 1,
      textOffset: 0,
      promptText: 'a.pdf',
      payload: { type: 'document', ext: '.pdf', name: 'a.pdf', origin_name: 'a.pdf' }
    }
    const pngToken: ComposerSerializedToken = {
      id: 'file:entry-png',
      kind: 'file',
      label: 'b.png',
      index: 0,
      textOffset: 6,
      promptText: 'b.png',
      payload: { type: 'image', ext: '.png', name: 'b.png', origin_name: 'b.png' }
    }

    render(
      <MessageEditingProvider>
        <StartEditingOnMount
          message={message as any}
          parts={
            [
              {
                type: 'text',
                text: 'a.pdf b.png',
                // Stored token order is intentionally reversed relative to text offset to prove
                // matching is by source id, not document position.
                providerMetadata: { cherry: { composer: { version: 1, tokens: [pngToken, pdfToken] } } }
              },
              pngPart,
              pdfPart
            ] as any
          }
        />
        <ChatComposer topic={topic} onSend={vi.fn()} />
      </MessageEditingProvider>
    )

    await waitFor(() => expect(mocks.surfaceProps?.editingState?.messageId).toBe('message-1'))
    const rewrittenPdfToken = mocks.surfaceProps?.draftTokens?.find((token) => token.label === 'a.pdf')
    const rewrittenPngToken = mocks.surfaceProps?.draftTokens?.find((token) => token.label === 'b.png')
    expect(rewrittenPdfToken?.id).toMatch(/^file:.+/)
    expect(rewrittenPngToken?.id).toMatch(/^file:.+/)
    expect(rewrittenPdfToken?.id).not.toBe(pdfToken.id)
    expect(rewrittenPngToken?.id).not.toBe(pngToken.id)

    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text: 'a.pdf b.png', tokens: [rewrittenPdfToken!, rewrittenPngToken!] })
    })

    const editedParts = forkAndResend.mock.calls[0]?.[1] as Array<Record<string, any>>
    const fileParts = editedParts.filter((part) => part.type === 'file')
    // Both originals are reused by file fields, each linked through legacy hints while the
    // editable draft and resent parts use fresh file token sources.
    expect(fileParts).toEqual([
      {
        ...pngPart,
        providerMetadata: {
          cherry: {
            fileEntryId: 'entry-png',
            fileTokenSourceId: rewrittenPngToken?.id.slice('file:'.length)
          }
        }
      },
      {
        ...pdfPart,
        providerMetadata: {
          cherry: {
            fileEntryId: 'entry-pdf',
            fileTokenSourceId: rewrittenPdfToken?.id.slice('file:'.length)
          }
        }
      }
    ])
    expect(editMessage).not.toHaveBeenCalled()
    expect(resend).not.toHaveBeenCalled()
  })

  it('falls back to the sole remaining file token when no source id matches', async () => {
    const editMessage = vi.fn().mockResolvedValue(undefined)
    const resend = vi.fn().mockResolvedValue(undefined)
    const forkAndResend = vi.fn().mockResolvedValue(undefined)
    mocks.chatWrite = { pause: vi.fn(), editMessage, resend, forkAndResend }
    const message = {
      id: 'message-1',
      role: 'user',
      topicId: topic.id,
      createdAt: '2026-01-01T00:00:00.000Z',
      status: 'success'
    } as const
    // Neither the part's fileEntryId nor its url equals the token source id, so only the
    // single-unused-token fallback can keep the attachment linked.
    const filePart = {
      type: 'file',
      url: 'file:///tmp/x.pdf',
      mediaType: 'application/pdf',
      filename: 'x.pdf',
      providerMetadata: { cherry: { fileEntryId: 'real-1' } }
    }
    const ghostToken: ComposerSerializedToken = {
      id: 'file:ghost',
      kind: 'file',
      label: 'x.pdf',
      index: 0,
      textOffset: 0,
      promptText: 'x.pdf',
      payload: { type: 'document', ext: '.pdf', name: 'x.pdf', origin_name: 'x.pdf' }
    }

    render(
      <MessageEditingProvider>
        <StartEditingOnMount
          message={message as any}
          parts={
            [
              {
                type: 'text',
                text: 'x.pdf 你好',
                providerMetadata: { cherry: { composer: { version: 1, tokens: [ghostToken] } } }
              },
              filePart
            ] as any
          }
        />
        <ChatComposer topic={topic} onSend={vi.fn()} />
      </MessageEditingProvider>
    )

    await waitFor(() => expect(mocks.surfaceProps?.editingState?.messageId).toBe('message-1'))
    const rewrittenToken = mocks.surfaceProps?.draftTokens?.[0]
    expect(rewrittenToken?.id).toMatch(/^file:.+/)
    expect(rewrittenToken?.id).not.toBe(ghostToken.id)

    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text: 'x.pdf 你好', tokens: [rewrittenToken!] })
    })

    const editedParts = forkAndResend.mock.calls[0]?.[1] as Array<Record<string, any>>
    // The attachment is preserved, not dropped, via the unambiguous fallback while the
    // resent part records the canonical file token source.
    expect(editedParts.find((part) => part.type === 'file')).toEqual({
      ...filePart,
      providerMetadata: {
        cherry: {
          fileEntryId: 'real-1',
          fileTokenSourceId: rewrittenToken?.id.slice('file:'.length)
        }
      }
    })
    expect(editMessage).not.toHaveBeenCalled()
    expect(resend).not.toHaveBeenCalled()
  })

  it('keeps editable knowledge tokens when forking and resending an edited message', async () => {
    const editMessage = vi.fn().mockResolvedValue(undefined)
    const resend = vi.fn().mockResolvedValue(undefined)
    const forkAndResend = vi.fn().mockResolvedValue(undefined)
    const knowledgeBase = {
      id: 'kb-1',
      name: 'Knowledge One',
      documentCount: 1
    } as KnowledgeBase
    mocks.chatWrite = { pause: vi.fn(), editMessage, resend, forkAndResend }
    mocks.assistant = {
      ...mocks.assistant,
      knowledgeBaseIds: ['kb-1']
    }
    mocks.knowledgeBases = [knowledgeBase]
    const message = {
      id: 'message-1',
      role: 'user',
      topicId: topic.id,
      createdAt: '2026-01-01T00:00:00.000Z',
      status: 'success'
    } as const

    render(
      <MessageEditingProvider>
        <StartEditingOnMount
          message={message as any}
          parts={
            [
              {
                type: 'text',
                text: 'question with knowledge',
                providerMetadata: {
                  cherry: {
                    composer: {
                      version: 1,
                      tokens: [
                        {
                          id: 'knowledge:kb-1',
                          kind: 'knowledge',
                          label: 'Knowledge One',
                          index: 0,
                          textOffset: 0
                        }
                      ]
                    }
                  }
                }
              }
            ] as any
          }
        />
        <ChatComposer topic={topic} onSend={vi.fn()} />
      </MessageEditingProvider>
    )

    await waitFor(() => expect(mocks.surfaceProps?.editingState?.messageId).toBe('message-1'))
    await waitFor(() =>
      expect(mocks.surfaceProps?.tokens).toEqual([
        expect.objectContaining({
          id: 'knowledge:kb-1',
          kind: 'knowledge',
          label: 'Retrieval · Knowledge One'
        })
      ])
    )

    const [knowledgeToken] = mocks.surfaceProps?.tokens ?? []
    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({
        text: 'edited question with knowledge',
        tokens: [serializeComposerToken(knowledgeToken)]
      })
    })

    const editedParts = forkAndResend.mock.calls[0]?.[1] as Array<Record<string, any>>
    expect(forkAndResend).toHaveBeenCalledWith('message-1', expect.any(Array), {
      reasoningEffort: 'default',
      serviceTier: 'standard',
      fastMode: false
    })
    expect(editedParts[0]).toMatchObject({
      type: 'text',
      text: 'edited question with knowledge',
      providerMetadata: {
        cherry: {
          composer: {
            tokens: [
              expect.objectContaining({
                id: 'knowledge:kb-1',
                kind: 'knowledge',
                label: 'Retrieval · Knowledge One'
              })
            ]
          }
        }
      }
    })
    expect(editedParts[1]).toEqual({ type: 'data-knowledge-scope', data: { baseIds: ['kb-1'] } })
    expect(editMessage).not.toHaveBeenCalled()
    expect(resend).not.toHaveBeenCalled()
  })

  it('resends edited messages with the available default while retaining a hidden saved effort', async () => {
    const forkAndResend = vi.fn().mockResolvedValue(undefined)
    mocks.chatWrite = { pause: vi.fn(), editMessage: vi.fn(), forkAndResend }
    mocks.providerPreset = 'openai'
    mocks.model = {
      ...model,
      apiModelId: 'gpt-5',
      capabilities: [MODEL_CAPABILITY.REASONING, MODEL_CAPABILITY.FUNCTION_CALL],
      reasoning: { selectableEfforts: ['minimal', 'low', 'medium', 'high'] }
    }
    mocks.assistant.settings.reasoning_effort = 'minimal'
    const message = {
      id: 'message-1',
      role: 'user',
      topicId: topic.id,
      createdAt: '2026-01-01T00:00:00.000Z',
      status: 'success'
    }
    render(
      <MessageEditingProvider>
        <StartEditingOnMount message={message as any} parts={[{ type: 'text', text: 'old' }] as any} />
        <ChatComposer topic={topic} onSend={vi.fn()} />
      </MessageEditingProvider>
    )
    await waitFor(() => expect(mocks.surfaceProps?.editingState?.messageId).toBe('message-1'))
    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text: 'edited', tokens: [] })
    })
    expect(forkAndResend).toHaveBeenCalledWith(
      'message-1',
      [{ type: 'text', text: 'edited' }],
      expect.objectContaining({ reasoningEffort: 'medium' })
    )
    expect(mocks.updateAssistantSettings).not.toHaveBeenCalled()
  })

  it('forks and resends the edited message with current turn controls and without boundary blank lines', async () => {
    const editMessage = vi.fn().mockResolvedValue(undefined)
    const resend = vi.fn().mockResolvedValue(undefined)
    const forkAndResend = vi.fn().mockResolvedValue(undefined)
    mocks.chatWrite = { pause: vi.fn(), editMessage, resend, forkAndResend }
    mocks.model = { ...model, providerId: 'openai-codex', supportsFastMode: true }
    const message = {
      id: 'message-1',
      role: 'user',
      topicId: topic.id,
      createdAt: '2026-01-01T00:00:00.000Z',
      status: 'success'
    } as const

    render(
      <MessageEditingProvider>
        <StartEditingOnMount message={message as any} parts={[{ type: 'text', text: 'old' }] as any} />
        <ChatComposer topic={topic} onSend={vi.fn()} />
      </MessageEditingProvider>
    )

    await waitFor(() => expect(mocks.surfaceProps?.editingState?.messageId).toBe('message-1'))
    act(() => mocks.speedControlProps?.onFastModeChange(true))
    await mocks.surfaceProps?.onSendDraft({ text: '\n  new text  \n\n', tokens: [] })

    expect(forkAndResend).toHaveBeenCalledWith('message-1', [{ type: 'text', text: '  new text  ' }], {
      reasoningEffort: 'default',
      serviceTier: 'standard',
      fastMode: true
    })
    expect(editMessage).not.toHaveBeenCalled()
    expect(resend).not.toHaveBeenCalled()
    await waitFor(() => expect(mocks.surfaceProps?.editingState).toBeUndefined())
  })

  it('rejects late dictation during an edit save and accepts explicit recovery after saving', async ({
    onTestFinished
  }) => {
    const user = userEvent.setup()
    const createRange = document.createRange.bind(document)
    const rangeSpy = vi.spyOn(document, 'createRange').mockImplementation(() => {
      const range = createRange()
      range.getBoundingClientRect = () => new DOMRect()
      range.getClientRects = () => [] as unknown as DOMRectList
      return range
    })
    onTestFinished(() => rangeSpy.mockRestore())
    mocks.realSurface = (await vi.importActual<typeof ComposerSurfaceModule>('../../ComposerSurface')).default
    const save = createDeferred<void>()
    const editMessage = vi.fn(() => save.promise)
    mocks.chatWrite = { pause: vi.fn(), editMessage }
    const message = {
      id: 'message-1',
      role: 'user',
      topicId: topic.id,
      createdAt: '2026-01-01T00:00:00.000Z',
      status: 'success'
    }
    const { container } = render(
      <QuickPanelProvider>
        <MessageEditingProvider>
          <StartEditingOnMount message={message} parts={[{ type: 'text', text: 'saved text' }]} />
          <ChatComposer topic={topic} onSend={vi.fn()} />
        </MessageEditingProvider>
      </QuickPanelProvider>
    )
    const saveButton = await screen.findByRole('button', { name: 'common.save' })
    const editor = await waitFor(() => {
      const input = container.querySelector<HTMLElement>('[data-ui~="part:composer-input"] [contenteditable="true"]')
      expect(input).toHaveTextContent('saved text')
      return input!
    })
    act(() => editor.focus())
    const target = voiceTargetManager.captureCurrent()
    expect(target).not.toBeNull()
    await user.click(saveButton)
    await waitFor(() => expect(editMessage).toHaveBeenCalled())

    expect(voiceTargetManager.insert(target!, 'late transcript')).toBe('unavailable')
    await act(async () => save.resolve())
    expect(editMessage).toHaveBeenCalledWith('message-1', [{ type: 'text', text: 'saved text' }])
    act(() => {
      expect(voiceTargetManager.insertIntoCurrent('late transcript', 'user_recovery')).toBe('inserted')
    })
    expect(await screen.findByText('late transcript')).toBeVisible()
  })

  describe('real editor', () => {
    beforeEach(async ({ onTestFinished }) => {
      const createRange = document.createRange.bind(document)
      const rangeSpy = vi.spyOn(document, 'createRange').mockImplementation(() => {
        const range = createRange()
        range.getBoundingClientRect = () => new DOMRect()
        range.getClientRects = () => [] as unknown as DOMRectList
        return range
      })
      onTestFinished(() => rangeSpy.mockRestore())
      mocks.realSurface = (await vi.importActual<typeof ComposerSurfaceModule>('../../ComposerSurface')).default
    })

    it('can submit a rich clipboard file immediately after reopening the topic', async ({ onTestFinished }) => {
      const runtime = await vi.importActual<typeof toolRuntime>('../../ComposerToolRuntime')
      const provider = vi
        .spyOn(toolRuntime, 'ComposerToolRuntimeProvider')
        .mockImplementation(runtime.ComposerToolRuntimeProvider)
      const state = vi.spyOn(toolRuntime, 'useComposerToolState').mockImplementation(runtime.useComposerToolState)
      const dispatch = vi
        .spyOn(toolRuntime, 'useComposerToolDispatch')
        .mockImplementation(runtime.useComposerToolDispatch)
      const reconcile = vi
        .spyOn(toolRuntime, 'useComposerTokenReconcile')
        .mockImplementation(runtime.useComposerTokenReconcile)
      onTestFinished(() => {
        provider.mockRestore()
        state.mockRestore()
        dispatch.mockRestore()
        reconcile.mockRestore()
      })
      const file = {
        fileTokenSourceId: 'report',
        name: 'report.pdf',
        origin_name: 'report.pdf',
        path: '/tmp/report.pdf',
        ext: '.pdf',
        type: 'document',
        size: 1024
      }
      const fragment = createComposerClipboardFragment([
        {
          type: 'token',
          token: { id: 'file:report', kind: 'file', label: file.name, payload: file },
          fallbackText: file.name
        }
      ])
      const user = userEvent.setup()
      const onSend = vi.fn().mockResolvedValue(undefined)
      const composer = (
        <QuickPanelProvider>
          <ChatComposer topic={topic} onSend={onSend} />
        </QuickPanelProvider>
      )
      const view = render(composer)
      const editor = await focusDraftEditor(user, view.container)
      fireEvent.paste(editor, {
        clipboardData: {
          files: [],
          items: [],
          types: [COMPOSER_CLIPBOARD_FRAGMENT_MIME, 'text/plain'],
          getData: (type: string) =>
            type === COMPOSER_CLIPBOARD_FRAGMENT_MIME ? fragment : type === 'text/plain' ? file.name : ''
        }
      })
      view.unmount()
      const reopened = render(composer)
      const restored = await focusDraftEditor(user, reopened.container)
      expect(restored).toHaveTextContent(file.name)
      await user.keyboard('{Enter}')
      await waitFor(() => expect(onSend).toHaveBeenCalledOnce())
      expect(onSend.mock.calls[0][1].userMessageParts).toMatchObject([
        { type: 'text', providerMetadata: { cherry: { composer: { tokens: [{ id: 'file:report' }] } } } },
        {
          type: 'file',
          filename: file.name,
          providerMetadata: { cherry: { fileTokenSourceId: 'report', originalPath: file.path } }
        }
      ])
    })

    it.each([true, false])('shows pause only after the stream starts (send accepted: %s)', async (accepted) => {
      const user = userEvent.setup()
      const submission = createDeferred<boolean>()
      const onSend = vi.fn(() => submission.promise)
      const composer = () => (
        <QuickPanelProvider>
          <ChatComposer topic={topic} onSend={onSend} />
        </QuickPanelProvider>
      )
      const view = render(composer())
      const editor = await focusDraftEditor(user, view.container)
      await user.paste('Check the chat send control')
      await user.click(screen.getByRole('button', { name: 'chat.input.send' }))
      await waitFor(() => expect(onSend).toHaveBeenCalledOnce())

      expect(screen.queryByRole('button', { name: 'chat.input.pause' })).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'chat.input.send' })).toHaveAttribute('aria-disabled', 'true')

      await act(async () => submission.resolve(accepted))
      expect(screen.queryByRole('button', { name: 'chat.input.pause' })).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'chat.input.send' })).toHaveAttribute('aria-disabled', String(accepted))
      if (!accepted) {
        expect(editor).toHaveTextContent('Check the chat send control')
        return
      }

      mocks.topicPending = true
      view.rerender(composer())
      expect(screen.getByRole('button', { name: 'chat.input.pause' })).toBeEnabled()
      mocks.topicPending = false
      mocks.topicFulfilled = true
      view.rerender(composer())
      expect(screen.queryByRole('button', { name: 'chat.input.pause' })).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'chat.input.send' })).toHaveAttribute('aria-disabled', 'true')
    })

    // Catches model loading pausing or dropping a queued draft instead of retrying when ready.
    it('keeps the queue unpaused during model loading and lets main drain it once ready', async () => {
      const user = userEvent.setup()
      mocks.topicPending = true
      mocks.mentionedModels = [model]
      const onSend = vi.fn().mockResolvedValue(undefined)
      wireFollowupQueueToChatSend(onSend)
      const composer = () => (
        <QuickPanelProvider>
          <ChatComposer topic={topic} onSend={onSend} />
        </QuickPanelProvider>
      )
      const view = render(composer())
      await focusDraftEditor(user, view.container)
      await user.paste('waiting queued payload')
      await user.keyboard('{Enter}')
      await screen.findByRole('button', { name: 'chat.input.followup_queue.title' })

      mocks.modelsLoading = true
      mocks.topicPending = false
      mocks.topicFulfilled = true
      view.rerender(composer())
      await user.click(screen.getByRole('button', { name: 'chat.input.followup_queue.title' }))
      expect(screen.getByText('waiting queued payload')).toBeVisible()
      expect(screen.queryByRole('button', { name: 'chat.input.followup_queue.resume' })).not.toBeInTheDocument()
      expect(onSend).not.toHaveBeenCalled()

      await user.click(screen.getByRole('button', { name: 'chat.input.followup_queue.steer' }))
      expect(screen.getByText('waiting queued payload')).toBeVisible()
      expect(screen.queryByRole('button', { name: 'chat.input.followup_queue.resume' })).not.toBeInTheDocument()
      expect(onSend).not.toHaveBeenCalled()

      mocks.modelsLoading = false
      view.rerender(composer())
      await act(async () => followupQueue.drain(topic.id))
      await waitFor(() =>
        expect(onSend).toHaveBeenCalledWith(
          'waiting queued payload',
          expect.objectContaining({ mentionedModels: [model.id] })
        )
      )
      expect(onSend).toHaveBeenCalledTimes(1)
      await waitFor(() =>
        expect(screen.queryByRole('button', { name: 'chat.input.followup_queue.title' })).not.toBeInTheDocument()
      )
    })

    // Catches model loading blocking a normal assistant conversation without explicit mentions.
    it('sends an unmentioned assistant draft while models are loading', async () => {
      const user = userEvent.setup()
      mocks.modelsLoading = true
      const onSend = vi.fn().mockResolvedValue(undefined)
      const view = render(
        <QuickPanelProvider>
          <ChatComposer topic={topic} onSend={onSend} />
        </QuickPanelProvider>
      )
      const editor = await focusDraftEditor(user, view.container)
      await user.paste('normal draft')
      expect(editor).toHaveTextContent('normal draft')
      const send = screen.getByRole('button', { name: 'chat.input.send' })
      expect(send).not.toHaveAttribute('aria-disabled', 'true')
      expect(screen.queryByText('common.loading')).not.toBeInTheDocument()
      await user.click(send)
      await waitFor(() => expect(onSend).toHaveBeenCalledWith('normal draft', expect.any(Object)))
    })

    // Catches a silent rejected send while explicit model validation is loading.
    it('disables direct send with a visible loading reason and preserves the draft until models are ready', async () => {
      const user = userEvent.setup()
      mocks.modelsLoading = true
      mocks.mentionedModels = [model]
      const onSend = vi.fn()
      const view = render(
        <QuickPanelProvider>
          <ChatComposer topic={topic} onSend={onSend} />
        </QuickPanelProvider>
      )
      await focusDraftEditor(user, view.container)
      await user.paste('waiting direct draft')
      const send = screen.getByRole('button', { name: 'chat.input.send' })
      expect(send).toHaveAttribute('aria-disabled', 'true')
      expect(screen.getByText('common.loading')).toBeVisible()
      expect(screen.queryByText('chat.input.non_chat_model')).not.toBeInTheDocument()
      await user.click(send)
      expect(toast.error).toHaveBeenCalledWith('common.loading')
      expect(onSend).not.toHaveBeenCalled()
      expect(await findDraftEditor(view.container)).toHaveTextContent('waiting direct draft')
    })

    // Catches model validation blocking an assistant reply's only save action through send.
    it('saves an edited assistant reply through send while model validation is loading', async () => {
      const user = userEvent.setup()
      mocks.modelsLoading = true
      mocks.mentionedModels = [model]
      const editMessage = vi.fn().mockResolvedValue(undefined)
      const forkAndResend = vi.fn()
      const onSend = vi.fn()
      mocks.chatWrite = { pause: vi.fn(), editMessage, forkAndResend }
      const message = {
        id: 'assistant-loading-save',
        role: 'assistant',
        topicId: topic.id,
        createdAt: '2026-01-01',
        status: 'success'
      }
      const view = render(
        <QuickPanelProvider>
          <MessageEditingProvider>
            <StartEditingWithLockedModelsOnMount
              message={message}
              parts={[{ type: 'text', text: 'assistant reply while loading' }]}
              lockedMentionedModels={[model, modelB]}
            />
            <ChatComposer topic={topic} onSend={onSend} />
          </MessageEditingProvider>
        </QuickPanelProvider>
      )
      const editor = await findDraftEditor(view.container)
      await waitFor(() => expect(editor).toHaveTextContent('assistant reply while loading'))
      expect(screen.queryByRole('button', { name: 'common.save' })).not.toBeInTheDocument()
      const send = screen.getByRole('button', { name: 'chat.input.send' })
      expect(send).toHaveAttribute('aria-disabled', 'false')
      await user.click(send)
      await waitFor(() =>
        expect(editMessage).toHaveBeenCalledWith('assistant-loading-save', [
          { type: 'text', text: 'assistant reply while loading' }
        ])
      )
      expect(toast.error).not.toHaveBeenCalledWith('common.loading')
      expect(forkAndResend).not.toHaveBeenCalled()
      expect(onSend).not.toHaveBeenCalled()
    })

    // Catches a stale selected object hiding a current same-id non-chat capability and silently rejecting send.
    it('blocks a selected chat model as soon as its current same-id record becomes non-chat', async () => {
      const user = userEvent.setup()
      mocks.mentionedModels = [model]
      const onSend = vi.fn()
      const composer = () => (
        <QuickPanelProvider>
          <ChatComposer topic={topic} onSend={onSend} useMentionedModelSelector />
        </QuickPanelProvider>
      )
      const view = render(composer())
      await focusDraftEditor(user, view.container)
      await user.paste('draft after capability refresh')
      await waitFor(() =>
        expect(screen.getByRole('button', { name: 'chat.input.send' })).toHaveAttribute('aria-disabled', 'false')
      )

      mocks.model = { ...model, capabilities: [MODEL_CAPABILITY.VIDEO_GENERATION] }
      view.rerender(composer())

      expect(screen.getByText('chat.input.non_chat_model')).toBeVisible()
      const send = screen.getByRole('button', { name: 'chat.input.send' })
      expect(send).toHaveAttribute('aria-disabled', 'true')
      await user.click(send)
      expect(onSend).not.toHaveBeenCalled()
      expect(await findDraftEditor(view.container)).toHaveTextContent('draft after capability refresh')
    })

    // Catches a retained selection keeping Send blocked after its same-id record is corrected.
    it("clears the non-chat warning and enables send when the selected model's same-id record becomes chat-capable", async () => {
      const user = userEvent.setup()
      mocks.modelB = { ...modelB, capabilities: [MODEL_CAPABILITY.VIDEO_GENERATION] }
      mocks.mentionedModels = [model, mocks.modelB]
      const onSend = vi.fn().mockResolvedValue(undefined)
      const composer = () => (
        <QuickPanelProvider>
          <ChatComposer topic={topic} onSend={onSend} useMentionedModelSelector />
        </QuickPanelProvider>
      )
      const view = render(composer())
      await focusDraftEditor(user, view.container)
      await user.paste('draft after capability correction')
      expect(screen.getByText('chat.input.non_chat_model')).toBeVisible()
      expect(screen.getByRole('button', { name: 'chat.input.send' })).toHaveAttribute('aria-disabled', 'true')

      mocks.modelB = { ...modelB, capabilities: [] }
      view.rerender(composer())

      await waitFor(() => expect(screen.queryByText('chat.input.non_chat_model')).not.toBeInTheDocument())
      const send = screen.getByRole('button', { name: 'chat.input.send' })
      expect(send).toHaveAttribute('aria-disabled', 'false')
      expect(await findDraftEditor(view.container)).toHaveTextContent('draft after capability correction')
      await user.click(send)
      await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1))
      expect(onSend).toHaveBeenCalledWith(
        'draft after capability correction',
        expect.objectContaining({ mentionedModels: [model.id, modelB.id] })
      )
    })

    it('dispatches an implicit send when the stale default is chat-capable in the current records', async () => {
      const user = userEvent.setup()
      mocks.assistant = undefined
      mocks.model = { ...model, capabilities: [MODEL_CAPABILITY.VIDEO_GENERATION] }
      mocks.modelsRecords = [modelB, mocks.model]
      const onSend = vi.fn().mockResolvedValue(undefined)
      const composer = () => (
        <QuickPanelProvider>
          <ChatHomeComposer topic={unlinkedTopic} onSend={onSend} />
        </QuickPanelProvider>
      )
      const view = render(composer())
      const editor = await focusDraftEditor(user, view.container)
      await user.paste('corrected default draft')
      expect(editor).toHaveTextContent('corrected default draft')
      expect(screen.getByText('chat.input.non_chat_model')).toBeVisible()
      expect(screen.getByRole('button', { name: 'chat.input.send' })).toHaveAttribute('aria-disabled', 'true')

      mocks.modelsRecords = [modelB, model]
      view.rerender(composer())
      await waitFor(() => expect(screen.queryByText('chat.input.non_chat_model')).not.toBeInTheDocument())
      const send = screen.getByRole('button', { name: 'chat.input.send' })
      expect(send).toHaveAttribute('aria-disabled', 'false')
      await user.click(send)
      await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1))
      expect(onSend).toHaveBeenCalledWith(
        'corrected default draft',
        expect.objectContaining({ mentionedModels: undefined })
      )
      expect(toast.error).not.toHaveBeenCalled()
      expect(toast.errorFromException).not.toHaveBeenCalled()
    })

    const videoDefault: Model = { ...model, capabilities: [MODEL_CAPABILITY.VIDEO_GENERATION] }
    it.each([
      { snapshot: videoDefault, current: model, outcome: 'sends', reason: 'the current record becomes chat-capable' },
      { snapshot: model, current: videoDefault, outcome: 'pauses', reason: 'the current record becomes non-chat' },
      { snapshot: model, current: undefined, outcome: 'sends', reason: 'only a chat-capable snapshot remains' },
      { snapshot: videoDefault, current: undefined, outcome: 'pauses', reason: 'only a non-chat snapshot remains' }
    ])('$outcome an implicit queued followup on steer when $reason', async ({ snapshot, current, outcome }) => {
      const user = userEvent.setup()
      mocks.topicPending = true
      const onSend = vi.fn().mockResolvedValue(undefined)
      wireFollowupQueueToChatSend(onSend)
      const composer = () => (
        <QuickPanelProvider>
          <ChatComposer topic={topic} onSend={onSend} />
        </QuickPanelProvider>
      )
      const view = render(composer())
      await focusDraftEditor(user, view.container)
      await user.paste('implicit followup')
      await user.keyboard('{Enter}')
      await screen.findByRole('button', { name: 'chat.input.followup_queue.title' })
      expect(onSend).not.toHaveBeenCalled()

      mocks.model = snapshot
      mocks.modelsRecords = current ? [modelB, current] : [modelB]
      view.rerender(composer())
      await user.click(screen.getByRole('button', { name: 'chat.input.followup_queue.title' }))
      await user.click(screen.getByRole('button', { name: 'chat.input.followup_queue.steer' }))

      if (outcome === 'pauses') {
        expect(await screen.findByRole('button', { name: 'chat.input.followup_queue.resume' })).toBeVisible()
        expect(screen.getByRole('button', { name: 'chat.input.followup_queue.title' })).toBeInTheDocument()
        expect(screen.getByText('implicit followup')).toBeVisible()
        expect(onSend).not.toHaveBeenCalled()
        return
      }

      await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1))
      expect(onSend).toHaveBeenCalledWith('implicit followup', expect.objectContaining({ mentionedModels: undefined }))
      await waitFor(() =>
        expect(screen.queryByRole('button', { name: 'chat.input.followup_queue.title' })).not.toBeInTheDocument()
      )
      expect(screen.queryByText('implicit followup')).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'chat.input.followup_queue.resume' })).not.toBeInTheDocument()
    })

    // Catches a missing current record bypassing the retained snapshot's non-chat classification.
    it('still blocks a retained non-chat model whose record is absent from the model list', async () => {
      const user = userEvent.setup()
      mocks.mentionedModels = [
        { ...modelB, id: 'provider::model-retained', capabilities: [MODEL_CAPABILITY.VIDEO_GENERATION] }
      ]
      const onSend = vi.fn()
      const view = render(
        <QuickPanelProvider>
          <ChatComposer topic={topic} onSend={onSend} />
        </QuickPanelProvider>
      )
      await focusDraftEditor(user, view.container)
      await user.paste('retained model draft')
      expect(screen.getByText('chat.input.non_chat_model')).toBeVisible()
      const send = screen.getByRole('button', { name: 'chat.input.send' })
      expect(send).toHaveAttribute('aria-disabled', 'true')
      await user.click(send)
      expect(onSend).not.toHaveBeenCalled()
      expect(await findDraftEditor(view.container)).toHaveTextContent('retained model draft')
    })

    // Catches pending validation showing a non-chat warning or disabling the save-only edit action.
    it('saves a locked edit while model validation is loading without resending', async () => {
      const user = userEvent.setup()
      mocks.modelsLoading = true
      mocks.mentionedModels = [model]
      const editMessage = vi.fn().mockResolvedValue(undefined)
      const forkAndResend = vi.fn()
      mocks.chatWrite = { pause: vi.fn(), editMessage, forkAndResend }
      const message = {
        id: 'loading-save',
        role: 'user',
        topicId: topic.id,
        createdAt: '2026-01-01',
        status: 'success'
      }
      const lockedModels = [model, { ...modelB, capabilities: [MODEL_CAPABILITY.VIDEO_GENERATION] }]
      const view = render(
        <QuickPanelProvider>
          <MessageEditingProvider>
            <StartEditingWithLockedModelsOnMount
              message={message}
              parts={[{ type: 'text', text: 'saved while loading' }]}
              lockedMentionedModels={lockedModels}
            />
            <ChatComposer topic={topic} onSend={vi.fn()} />
          </MessageEditingProvider>
        </QuickPanelProvider>
      )
      const editor = await findDraftEditor(view.container)
      await waitFor(() => expect(editor).toHaveTextContent('saved while loading'))
      expect(screen.queryByText('chat.input.non_chat_model_locked')).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'chat.input.send' })).toHaveAttribute('aria-disabled', 'true')
      await user.click(screen.getByRole('button', { name: 'common.save' }))
      await waitFor(() =>
        expect(editMessage).toHaveBeenCalledWith('loading-save', [{ type: 'text', text: 'saved while loading' }])
      )
      expect(forkAndResend).not.toHaveBeenCalled()
    })

    // Catches a blocked historical model losing the draft or remaining blocked after replacement.
    it('keeps the draft until the historical non-chat model is replaced', async () => {
      const user = userEvent.setup()
      mocks.model = { ...model, capabilities: [MODEL_CAPABILITY.VIDEO_GENERATION] }
      const onSend = vi.fn().mockResolvedValue(undefined)
      const view = render(
        <QuickPanelProvider>
          <ChatComposer topic={topic} onSend={onSend} />
        </QuickPanelProvider>
      )
      await focusDraftEditor(user, view.container)
      await user.paste('preserved draft')
      const send = screen.getByRole('button', { name: 'chat.input.send' })
      expect(screen.getByText('chat.input.non_chat_model')).toBeVisible()
      expect(send).toHaveAttribute('aria-disabled', 'true')
      await user.click(send)
      expect(onSend).not.toHaveBeenCalled()
      expect(await findDraftEditor(view.container)).toHaveTextContent('preserved draft')
      mocks.model = model
      view.rerender(
        <QuickPanelProvider>
          <ChatComposer topic={topic} onSend={onSend} />
        </QuickPanelProvider>
      )
      await waitFor(() =>
        expect(screen.getByRole('button', { name: 'chat.input.send' })).toHaveAttribute('aria-disabled', 'false')
      )
      await user.click(screen.getByRole('button', { name: 'chat.input.send' }))
      await waitFor(() => expect(onSend).toHaveBeenCalledWith('preserved draft', expect.anything()))
    })

    // Catches partial dispatch when restored mentions include a non-chat model.
    it('blocks the entire draft when mentioned models include a non-chat model', async () => {
      mocks.modelB = { ...modelB, capabilities: [MODEL_CAPABILITY.VIDEO_GENERATION] }
      const user = userEvent.setup()
      mocks.mentionedModels = [model, { ...modelB, capabilities: [MODEL_CAPABILITY.VIDEO_GENERATION] }]
      const onSend = vi.fn()
      const view = render(
        <QuickPanelProvider>
          <ChatComposer topic={topic} onSend={onSend} />
        </QuickPanelProvider>
      )
      await focusDraftEditor(user, view.container)
      await user.paste('multiple models')
      expect(screen.getByText('chat.input.non_chat_model')).toBeVisible()
      const send = screen.getByRole('button', { name: 'chat.input.send' })
      expect(send).toHaveAttribute('aria-disabled', 'true')
      await user.click(send)
      expect(onSend).not.toHaveBeenCalled()
      expect(await findDraftEditor(view.container)).toHaveTextContent('multiple models')
    })

    // Catches an invalid queued model being sent or dropped after its classification changes.
    it('retains and pauses a queued payload whose mentioned model becomes non-chat', async () => {
      const user = userEvent.setup()
      mocks.topicPending = true
      mocks.mentionedModels = [model]
      const onSend = vi.fn().mockResolvedValue(undefined)
      wireFollowupQueueToChatSend(onSend)
      const view = render(
        <QuickPanelProvider>
          <ChatComposer topic={topic} onSend={onSend} />
        </QuickPanelProvider>
      )
      await focusDraftEditor(user, view.container)
      await user.paste('queued payload')
      await user.keyboard('{Enter}')
      await screen.findByRole('button', { name: 'chat.input.followup_queue.title' })
      mocks.model = { ...model, capabilities: [MODEL_CAPABILITY.VIDEO_GENERATION] }
      view.rerender(
        <QuickPanelProvider>
          <ChatComposer topic={topic} onSend={onSend} />
        </QuickPanelProvider>
      )
      await user.click(screen.getByRole('button', { name: 'chat.input.followup_queue.title' }))
      await user.click(screen.getByRole('button', { name: 'chat.input.followup_queue.steer' }))
      await waitFor(() =>
        expect(screen.getByRole('button', { name: 'chat.input.followup_queue.resume' })).toBeInTheDocument()
      )
      expect(screen.getByText('queued payload')).toBeInTheDocument()
      expect(onSend).not.toHaveBeenCalled()
    })

    // Catches a save-only edit being incorrectly blocked by the resend guard.
    it('saves a locked edit containing a non-chat model without resending', async () => {
      mocks.modelB = { ...modelB, capabilities: [MODEL_CAPABILITY.VIDEO_GENERATION] }
      const user = userEvent.setup()
      const editMessage = vi.fn().mockResolvedValue(undefined)
      const forkAndResend = vi.fn()
      mocks.chatWrite = { pause: vi.fn(), editMessage, forkAndResend }
      const message = { id: 'locked-save', role: 'user', topicId: topic.id, createdAt: '2026-01-01', status: 'success' }
      const lockedModels = [model, { ...modelB, capabilities: [MODEL_CAPABILITY.VIDEO_GENERATION] }]
      const view = render(
        <QuickPanelProvider>
          <MessageEditingProvider>
            <StartEditingWithLockedModelsOnMount
              message={message}
              parts={[{ type: 'text', text: 'saved text' }]}
              lockedMentionedModels={lockedModels}
            />
            <ChatComposer topic={topic} onSend={vi.fn()} useMentionedModelSelector />
          </MessageEditingProvider>
        </QuickPanelProvider>
      )
      const editor = await findDraftEditor(view.container)
      await waitFor(() => expect(editor).toHaveTextContent('saved text'))
      await user.click(await screen.findByRole('button', { name: 'common.save' }))
      await waitFor(() =>
        expect(editMessage).toHaveBeenCalledWith('locked-save', [{ type: 'text', text: 'saved text' }])
      )
      expect(forkAndResend).not.toHaveBeenCalled()
    })

    // Catches retained mentions blocking an edit that dispatches only the assistant default.
    it('resends a single-model edit with the assistant default despite a retained non-chat mention', async () => {
      const user = userEvent.setup()
      mocks.modelB = { ...modelB, capabilities: [MODEL_CAPABILITY.VIDEO_GENERATION] }
      mocks.mentionedModels = [model, mocks.modelB]
      const forkAndResend = vi.fn().mockResolvedValue(undefined)
      mocks.chatWrite = { pause: vi.fn(), editMessage: vi.fn(), forkAndResend }
      const message = { id: 'single', role: 'user', topicId: topic.id, createdAt: '2026-01-01', status: 'success' }
      const parts = [{ type: 'text', text: 'Edited text' }]
      const view = render(
        <QuickPanelProvider>
          <MessageEditingProvider>
            <StartEditingWithLockedModelsOnMount message={message} parts={parts} lockedMentionedModels={[model]} />
            <ChatComposer topic={topic} onSend={vi.fn()} useMentionedModelSelector />
          </MessageEditingProvider>
        </QuickPanelProvider>
      )
      const editor = await findDraftEditor(view.container)
      await waitFor(() => expect(editor).toHaveTextContent('Edited text'))
      expect(screen.queryByText('chat.input.non_chat_model')).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'chat.input.send' })).toHaveAttribute('aria-disabled', 'false')
      await user.click(screen.getByRole('button', { name: 'chat.input.send' }))
      await waitFor(() =>
        expect(forkAndResend).toHaveBeenCalledWith(
          'single',
          [{ type: 'text', text: 'Edited text' }],
          expect.any(Object)
        )
      )
    })

    // Catches retained mentions incorrectly blocking an assistant-default edit while models load.
    it('resends a single-model assistant edit while models load despite retained mentions', async () => {
      const user = userEvent.setup()
      mocks.modelsLoading = true
      mocks.modelB = { ...modelB, capabilities: [MODEL_CAPABILITY.VIDEO_GENERATION] }
      mocks.mentionedModels = [model, mocks.modelB]
      const forkAndResend = vi.fn().mockResolvedValue(undefined)
      mocks.chatWrite = { pause: vi.fn(), editMessage: vi.fn(), forkAndResend }
      const message = {
        id: 'loading-linked',
        role: 'user',
        topicId: topic.id,
        createdAt: '2026-01-01',
        status: 'success'
      }
      const view = render(
        <QuickPanelProvider>
          <MessageEditingProvider>
            <StartEditingWithLockedModelsOnMount
              message={message}
              parts={[{ type: 'text', text: 'Linked edit' }]}
              lockedMentionedModels={[model]}
            />
            <ChatComposer topic={topic} onSend={vi.fn()} useMentionedModelSelector />
          </MessageEditingProvider>
        </QuickPanelProvider>
      )
      const editor = await findDraftEditor(view.container)
      await waitFor(() => expect(editor).toHaveTextContent('Linked edit'))
      const send = screen.getByRole('button', { name: 'chat.input.send' })
      expect(send).toHaveAttribute('aria-disabled', 'false')
      expect(screen.queryByText('common.loading')).not.toBeInTheDocument()
      expect(screen.queryByText('chat.input.non_chat_model')).not.toBeInTheDocument()
      expect(screen.queryByText('chat.input.non_chat_model_locked')).not.toBeInTheDocument()
      await user.click(send)
      await waitFor(() => expect(forkAndResend).toHaveBeenCalled())
    })

    it("blocks a single-model edit resend when the assistant default's current record is non-chat", async () => {
      const user = userEvent.setup()
      mocks.model = { ...model, capabilities: [MODEL_CAPABILITY.VIDEO_GENERATION] }
      const forkAndResend = vi.fn()
      mocks.chatWrite = { pause: vi.fn(), editMessage: vi.fn(), forkAndResend }
      const message = {
        id: 'non-chat-default',
        role: 'user',
        topicId: topic.id,
        createdAt: '2026-01-01',
        status: 'success'
      }
      const view = render(
        <QuickPanelProvider>
          <MessageEditingProvider>
            <StartEditingWithLockedModelsOnMount
              message={message}
              parts={[{ type: 'text', text: 'Edited text' }]}
              lockedMentionedModels={[modelB]}
            />
            <ChatComposer
              topic={topic}
              onSend={vi.fn()}
              useMentionedModelSelector
              resolvedContext={{
                assistant: mocks.assistant,
                isLoading: false,
                model,
                isModelPending: false,
                isModelMissing: false,
                setModel: mocks.setModel,
                updateAssistantSettings: mocks.updateAssistantSettings
              }}
            />
          </MessageEditingProvider>
        </QuickPanelProvider>
      )
      const editor = await findDraftEditor(view.container)
      await waitFor(() => expect(editor).toHaveTextContent('Edited text'))
      expect(screen.getByText('chat.input.non_chat_model')).toBeVisible()
      const send = screen.getByRole('button', { name: 'chat.input.send' })
      expect(send).toHaveAttribute('aria-disabled', 'true')
      await user.click(send)
      expect(forkAndResend).not.toHaveBeenCalled()
      expect(editor).toBeVisible()
      expect(editor).toHaveTextContent('Edited text')
    })

    it('blocks a single-model edit resend while the assistant default is still resolving', async () => {
      const user = userEvent.setup()
      mocks.model = undefined
      mocks.modelPending = true
      const forkAndResend = vi.fn()
      mocks.chatWrite = { pause: vi.fn(), editMessage: vi.fn(), forkAndResend }
      const message = {
        id: 'pending-default',
        role: 'user',
        topicId: topic.id,
        createdAt: '2026-01-01',
        status: 'success'
      }
      const view = render(
        <QuickPanelProvider>
          <MessageEditingProvider>
            <StartEditingWithLockedModelsOnMount
              message={message}
              parts={[{ type: 'text', text: 'Edited text' }]}
              lockedMentionedModels={[model]}
            />
            <ChatComposer
              topic={topic}
              onSend={vi.fn()}
              useMentionedModelSelector
              externalContextControls
              resolvedContext={{
                assistant: mocks.assistant,
                isLoading: false,
                model: undefined,
                isModelPending: true,
                isModelMissing: false,
                setModel: mocks.setModel,
                updateAssistantSettings: mocks.updateAssistantSettings
              }}
            />
          </MessageEditingProvider>
        </QuickPanelProvider>
      )
      const editor = await findDraftEditor(view.container)
      await waitFor(() => expect(editor).toHaveTextContent('Edited text'))
      const send = screen.getByRole('button', { name: 'chat.input.send' })
      expect(send).toHaveAttribute('aria-disabled', 'true')
      expect(within(screen.getByRole('alert')).getByText('common.loading')).toBeVisible()
      await user.click(send)
      expect(forkAndResend).not.toHaveBeenCalled()
    })

    it('blocks a single-model edit resend when the resolved assistant default is absent from the model list', async () => {
      const user = userEvent.setup()
      const modelC = {
        ...model,
        id: 'provider::model-c' as const,
        name: 'Model C',
        capabilities: [MODEL_CAPABILITY.VIDEO_GENERATION]
      }
      mocks.assistant = { ...mocks.assistant, modelId: modelC.id }
      const forkAndResend = vi.fn()
      mocks.chatWrite = { pause: vi.fn(), editMessage: vi.fn(), forkAndResend }
      const message = {
        id: 'missing-default',
        role: 'user',
        topicId: topic.id,
        createdAt: '2026-01-01',
        status: 'success'
      }
      const view = render(
        <QuickPanelProvider>
          <MessageEditingProvider>
            <StartEditingWithLockedModelsOnMount
              message={message}
              parts={[{ type: 'text', text: 'Edited text' }]}
              lockedMentionedModels={[modelB]}
            />
            <ChatComposer
              topic={topic}
              onSend={vi.fn()}
              useMentionedModelSelector
              resolvedContext={{
                assistant: mocks.assistant,
                isLoading: false,
                model: modelC,
                isModelPending: false,
                isModelMissing: false,
                setModel: mocks.setModel,
                updateAssistantSettings: mocks.updateAssistantSettings
              }}
            />
          </MessageEditingProvider>
        </QuickPanelProvider>
      )
      const editor = await findDraftEditor(view.container)
      await waitFor(() => expect(editor).toHaveTextContent('Edited text'))
      expect(screen.getByText('chat.input.non_chat_model')).toBeVisible()
      const send = screen.getByRole('button', { name: 'chat.input.send' })
      expect(send).toHaveAttribute('aria-disabled', 'true')
      await user.click(send)
      expect(forkAndResend).not.toHaveBeenCalled()
      expect(editor).toBeVisible()
      expect(editor).toHaveTextContent('Edited text')
    })

    // Catches validating an edit with records that have not loaded yet.
    it('blocks a linked multi-model edit while the model records are loading', async () => {
      const user = userEvent.setup()
      mocks.modelsLoading = true
      mocks.mentionedModels = []
      const forkAndResend = vi.fn()
      mocks.chatWrite = { pause: vi.fn(), editMessage: vi.fn(), forkAndResend }
      const message = {
        id: 'loading-linked-multi',
        role: 'user',
        topicId: topic.id,
        createdAt: '2026-01-01',
        status: 'success'
      }
      const view = render(
        <QuickPanelProvider>
          <MessageEditingProvider>
            <StartEditingWithLockedModelsOnMount
              message={message}
              parts={[{ type: 'text', text: 'Linked edit' }]}
              lockedMentionedModels={[
                { ...model, capabilities: [] },
                { ...modelB, capabilities: [] }
              ]}
            />
            <ChatComposer topic={topic} onSend={vi.fn()} />
          </MessageEditingProvider>
        </QuickPanelProvider>
      )
      const editor = await findDraftEditor(view.container)
      await waitFor(() => expect(editor).toHaveTextContent('Linked edit'))
      const send = screen.getByRole('button', { name: 'chat.input.send' })
      expect(send).toHaveAttribute('aria-disabled', 'true')
      expect(screen.getByText('common.loading')).toBeVisible()
      await user.click(send)
      expect(forkAndResend).not.toHaveBeenCalled()
    })

    // Catches an unlinked edit dispatching a non-chat direct model despite chat-capable mentions.
    it('blocks an unlinked single-model edit when its current direct model is non-chat', async () => {
      const user = userEvent.setup()
      mocks.modelB = { ...modelB, capabilities: [MODEL_CAPABILITY.VIDEO_GENERATION] }
      mocks.mentionedModels = [model]
      const forkAndResend = vi.fn()
      mocks.chatWrite = { pause: vi.fn(), editMessage: vi.fn(), forkAndResend }
      const message = {
        id: 'unlinked-single',
        role: 'user',
        topicId: unlinkedTopic.id,
        createdAt: '2026-01-01',
        status: 'success'
      }
      const parts = [{ type: 'text', text: 'Existing edit' }]
      const view = render(
        <QuickPanelProvider>
          <MessageEditingProvider>
            <StartEditingWithLockedModelsOnMount message={message} parts={parts} lockedMentionedModels={[modelB]} />
            <ChatComposer topic={unlinkedTopic} onSend={vi.fn()} useMentionedModelSelector />
          </MessageEditingProvider>
        </QuickPanelProvider>
      )
      const editor = await findDraftEditor(view.container)
      await waitFor(() => expect(editor).toHaveTextContent('Existing edit'))
      expect(screen.getByText('chat.input.non_chat_model')).toBeVisible()
      expect(screen.getByRole('button', { name: 'chat.input.send' })).toHaveAttribute('aria-disabled', 'true')
      await user.click(screen.getByRole('button', { name: 'chat.input.send' }))
      expect(forkAndResend).not.toHaveBeenCalled()
    })

    // Production snapshots have empty capabilities. A non-chat snapshot exercises the defensive fallback.
    it('blocks an unlinked edit when a missing direct model snapshot is non-chat', async () => {
      const user = userEvent.setup()
      mocks.mentionedModels = [model]
      const forkAndResend = vi.fn()
      mocks.chatWrite = { pause: vi.fn(), editMessage: vi.fn(), forkAndResend }
      const message = {
        id: 'missing-direct',
        role: 'user',
        topicId: unlinkedTopic.id,
        createdAt: '2026-01-01',
        status: 'success'
      }
      const parts = [{ type: 'text', text: 'Existing edit' }]
      const missing = { ...modelB, id: 'provider::missing' as const, capabilities: [MODEL_CAPABILITY.VIDEO_GENERATION] }
      const view = render(
        <QuickPanelProvider>
          <MessageEditingProvider>
            <StartEditingWithLockedModelsOnMount message={message} parts={parts} lockedMentionedModels={[missing]} />
            <ChatComposer topic={unlinkedTopic} onSend={vi.fn()} useMentionedModelSelector />
          </MessageEditingProvider>
        </QuickPanelProvider>
      )
      const editor = await findDraftEditor(view.container)
      await waitFor(() => expect(editor).toHaveTextContent('Existing edit'))
      expect(screen.getByText('chat.input.non_chat_model')).toBeVisible()
      expect(screen.getByRole('button', { name: 'chat.input.send' })).toHaveAttribute('aria-disabled', 'true')
      await user.click(screen.getByRole('button', { name: 'chat.input.send' }))
      expect(forkAndResend).not.toHaveBeenCalled()
    })

    it.each([
      [true, true],
      [true, false],
      [false, false]
    ])('waits for unresolved live models (known: %s, non-chat: %s)', async (hasKnown, nonChat) => {
      mocks.modelsLoading = true
      mocks.modelsRecords = hasKnown ? [model] : []
      const forkAndResend = vi.fn().mockResolvedValue(undefined)
      const ids = hasKnown ? [model.id, modelB.id] : [modelB.id]
      const actions = { pause: vi.fn(), editMessage: vi.fn(), forkAndResend, getDirectAssistantModelIds: () => ids }
      const message = {
        id: 'loading-live',
        role: 'user',
        topicId: unlinkedTopic.id,
        createdAt: '2026-01-01',
        status: 'success'
      }
      const parts = [{ type: 'text', text: 'Live edit' }]
      const locked = hasKnown ? [model] : []
      const content = () => (
        <QuickPanelProvider>
          <ChatWriteProvider value={actions as any}>
            <MessageEditingProvider>
              <StartEditingWithLockedModelsOnMount message={message} parts={parts} lockedMentionedModels={locked} />
              <ChatComposer topic={unlinkedTopic} onSend={vi.fn()} />
            </MessageEditingProvider>
          </ChatWriteProvider>
        </QuickPanelProvider>
      )
      const view = render(content())
      await waitFor(() => expect(mocks.surfaceProps?.editingState?.messageId).toBe('loading-live'))
      expect(screen.getByRole('button', { name: 'chat.input.send' })).toHaveAttribute('aria-disabled', 'true')
      expect(screen.getByText('common.loading')).toBeVisible()
      await mocks.surfaceProps?.onSendDraft({ text: 'Live edit', tokens: [] })
      expect(forkAndResend).not.toHaveBeenCalled()

      mocks.modelsRecords = [model, { ...modelB, capabilities: nonChat ? [MODEL_CAPABILITY.VIDEO_GENERATION] : [] }]
      mocks.modelsLoading = false
      view.rerender(content())
      expect(screen.getByRole('button', { name: 'chat.input.send' })).toHaveAttribute('aria-disabled', String(nonChat))
      if (nonChat) expect(screen.getByText('chat.input.non_chat_model_locked')).toBeVisible()
      await mocks.surfaceProps?.onSendDraft({ text: 'Live edit', tokens: [] })
      expect(forkAndResend).toHaveBeenCalledTimes(nonChat ? 0 : 1)
    })

    it.each(['deleted', 'added'] as const)('tracks a %s direct reply during an edit', async (change) => {
      const user = userEvent.setup()
      const nonChat = { ...modelB, capabilities: [MODEL_CAPABILITY.VIDEO_GENERATION] }
      mocks.modelB = nonChat
      const forkAndResend = vi.fn().mockResolvedValue(undefined)
      let ids = change === 'deleted' ? [model.id, modelB.id] : [model.id]
      const actions = { pause: vi.fn(), editMessage: vi.fn(), forkAndResend, getDirectAssistantModelIds: () => ids }
      const message = { id: 'live-edit', role: 'user', topicId: topic.id, createdAt: '2026-01-01', status: 'success' }
      const locked = change === 'deleted' ? [model, nonChat] : [model]
      const parts = [{ type: 'text', text: 'Live edit' }]
      const content = () => (
        <QuickPanelProvider>
          <ChatWriteProvider value={actions as any}>
            <MessageEditingProvider>
              <StartEditingWithLockedModelsOnMount message={message} parts={parts} lockedMentionedModels={locked} />
              <ChatComposer topic={topic} onSend={vi.fn()} useMentionedModelSelector />
            </MessageEditingProvider>
          </ChatWriteProvider>
        </QuickPanelProvider>
      )
      const view = render(content())
      const editor = await findDraftEditor(view.container)
      await waitFor(() => expect(editor).toHaveTextContent('Live edit'))
      const send = screen.getByRole('button', { name: 'chat.input.send' })
      expect(send).toHaveAttribute('aria-disabled', change === 'deleted' ? 'true' : 'false')
      ids = change === 'deleted' ? [model.id] : [model.id, modelB.id]
      view.rerender(content())
      expect(send).toHaveAttribute('aria-disabled', change === 'deleted' ? 'false' : 'true')
      if (change === 'deleted') expect(screen.queryByText('chat.input.non_chat_model_locked')).toBeNull()
      if (change === 'added') expect(screen.getByText('chat.input.non_chat_model_locked')).toBeVisible()
      await user.click(send)
      if (change === 'deleted') await waitFor(() => expect(forkAndResend).toHaveBeenCalledTimes(1))
      else {
        await mocks.surfaceProps?.onSendDraft({ text: 'Live edit', tokens: [] })
        expect(forkAndResend).not.toHaveBeenCalled()
      }
    })
  })

  // Production snapshots have empty capabilities; the non-chat case exercises a defensive fallback.
  it.each([true, false])('uses a missing live model snapshot for classification (non-chat: %s)', async (nonChat) => {
    const missing = {
      ...modelB,
      id: 'provider::missing-live' as const,
      capabilities: nonChat ? [MODEL_CAPABILITY.VIDEO_GENERATION] : []
    }
    const forkAndResend = vi.fn().mockResolvedValue(undefined)
    const actions = {
      pause: vi.fn(),
      editMessage: vi.fn(),
      forkAndResend,
      getDirectAssistantModelIds: () => [missing.id]
    }
    const message = {
      id: 'missing-live',
      role: 'user',
      topicId: unlinkedTopic.id,
      createdAt: '2026-01-01',
      status: 'success'
    }
    render(
      <ChatWriteProvider value={actions as any}>
        <MessageEditingProvider>
          <StartEditingWithLockedModelsOnMount
            message={message}
            parts={[{ type: 'text', text: 'Edit' }]}
            lockedMentionedModels={[missing]}
          />
          <ChatComposer topic={unlinkedTopic} onSend={vi.fn()} />
        </MessageEditingProvider>
      </ChatWriteProvider>
    )
    await waitFor(() => expect(mocks.surfaceProps?.editingState?.messageId).toBe('missing-live'))
    expect(Boolean(mocks.surfaceProps?.sendDisabled)).toBe(nonChat)
    await mocks.surfaceProps?.onSendDraft({ text: 'Edit', tokens: [] })
    expect(forkAndResend).toHaveBeenCalledTimes(nonChat ? 0 : 1)
  })

  it('uses the snapshot when the live membership action is absent', async () => {
    const nonChat = { ...modelB, capabilities: [MODEL_CAPABILITY.VIDEO_GENERATION] }
    mocks.modelB = nonChat
    const forkAndResend = vi.fn()
    const actions = { pause: vi.fn(), editMessage: vi.fn(), forkAndResend }
    const message = {
      id: 'snapshot-fallback',
      role: 'user',
      topicId: topic.id,
      createdAt: '2026-01-01',
      status: 'success'
    }
    render(
      <ChatWriteProvider value={actions as any}>
        <MessageEditingProvider>
          <StartEditingWithLockedModelsOnMount
            message={message}
            parts={[{ type: 'text', text: 'Edit' }]}
            lockedMentionedModels={[model, nonChat]}
          />
          <ChatComposer topic={topic} onSend={vi.fn()} />
        </MessageEditingProvider>
      </ChatWriteProvider>
    )
    await waitFor(() => expect(mocks.surfaceProps?.editingState?.messageId).toBe('snapshot-fallback'))
    await mocks.surfaceProps?.onSendDraft({ text: 'Edit', tokens: [] })
    expect(forkAndResend).not.toHaveBeenCalled()
  })

  it('does not resend a locked edit containing a non-chat model', async () => {
    mocks.modelB = { ...modelB, capabilities: [MODEL_CAPABILITY.VIDEO_GENERATION] }
    const forkAndResend = vi.fn()
    mocks.chatWrite = { pause: vi.fn(), editMessage: vi.fn(), forkAndResend }
    const message = { id: 'locked', role: 'user', topicId: topic.id, createdAt: '2026-01-01', status: 'success' }
    const parts = [{ type: 'text', text: 'Existing edit' }]
    const lockedModels = [model, { ...modelB, capabilities: [MODEL_CAPABILITY.VIDEO_GENERATION] }]
    render(
      <MessageEditingProvider>
        <StartEditingWithLockedModelsOnMount message={message} parts={parts} lockedMentionedModels={lockedModels} />
        <ChatComposer topic={topic} onSend={vi.fn()} useMentionedModelSelector />
      </MessageEditingProvider>
    )
    await waitFor(() => expect(mocks.surfaceProps?.editingState?.messageId).toBe('locked'))
    await mocks.surfaceProps?.onSendDraft({ text: 'Existing edit', tokens: [] })
    expect(forkAndResend).not.toHaveBeenCalled()
    expect(mocks.surfaceProps?.editingState?.messageId).toBe('locked')
  })

  it('prevents concurrent saves of the same edited message', async () => {
    let resolveSave: () => void = () => undefined
    const pendingSave = new Promise<void>((resolve) => {
      resolveSave = resolve
    })
    const editMessage = vi.fn().mockResolvedValue(undefined)
    const resend = vi.fn().mockResolvedValue(undefined)
    const forkAndResend = vi.fn().mockReturnValue(pendingSave)
    mocks.chatWrite = { pause: vi.fn(), editMessage, resend, forkAndResend }
    const message = {
      id: 'message-1',
      role: 'user',
      topicId: topic.id,
      createdAt: '2026-01-01T00:00:00.000Z',
      status: 'success'
    } as const

    render(
      <MessageEditingProvider>
        <StartEditingOnMount message={message as any} parts={[{ type: 'text', text: 'old' }] as any} />
        <ChatComposer topic={topic} onSend={vi.fn()} />
      </MessageEditingProvider>
    )

    await waitFor(() => expect(mocks.surfaceProps?.editingState?.messageId).toBe('message-1'))

    let firstSubmission: void | Promise<void> = undefined
    act(() => {
      firstSubmission = mocks.surfaceProps?.onSendDraft({ text: 'new text', tokens: [] })
    })
    await waitFor(() => {
      expect(forkAndResend).toHaveBeenCalledTimes(1)
      expect(mocks.surfaceProps?.sendDisabled).toBe(true)
    })

    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text: 'new text', tokens: [] })
    })
    expect(forkAndResend).toHaveBeenCalledTimes(1)

    await act(async () => {
      resolveSave()
      await firstSubmission
    })
    await waitFor(() => expect(mocks.surfaceProps?.editingState).toBeUndefined())
  })

  it('does not let an earlier edit save close a later editing session', async () => {
    let resolveFirstSave: () => void = () => undefined
    const firstSave = new Promise<void>((resolve) => {
      resolveFirstSave = resolve
    })
    const forkAndResend = vi.fn().mockReturnValue(firstSave)
    mocks.chatWrite = {
      pause: vi.fn(),
      editMessage: vi.fn().mockResolvedValue(undefined),
      resend: vi.fn().mockResolvedValue(undefined),
      forkAndResend
    }
    const firstMessage = {
      id: 'message-1',
      role: 'user',
      topicId: topic.id,
      createdAt: '2026-01-01T00:00:00.000Z',
      status: 'success'
    } as const
    const secondMessage = {
      ...firstMessage,
      id: 'message-2'
    }

    render(
      <MessageEditingProvider>
        <StartEditingOnMount message={firstMessage as any} parts={[{ type: 'text', text: 'first' }] as any} />
        <StartEditingButton message={secondMessage as any} parts={[{ type: 'text', text: 'second' }] as any} />
        <ChatComposer topic={topic} onSend={vi.fn()} />
      </MessageEditingProvider>
    )

    await waitFor(() => expect(mocks.surfaceProps?.editingState?.messageId).toBe(firstMessage.id))

    let firstSubmission: void | Promise<void> = undefined
    act(() => {
      firstSubmission = mocks.surfaceProps?.onSendDraft({ text: 'first edited', tokens: [] })
    })
    await waitFor(() => {
      expect(forkAndResend).toHaveBeenCalledTimes(1)
      expect(mocks.surfaceProps?.sendDisabled).toBe(true)
    })

    act(() => {
      mocks.surfaceProps?.editingState?.onCancel()
    })
    await waitFor(() => expect(mocks.surfaceProps?.editingState).toBeUndefined())

    fireEvent.click(screen.getByRole('button', { name: 'start editing' }))
    await waitFor(() => {
      expect(mocks.surfaceProps?.editingState?.messageId).toBe(secondMessage.id)
      expect(mocks.surfaceProps?.sendDisabled).toBe(false)
    })

    await act(async () => {
      resolveFirstSave()
      await firstSubmission
    })

    expect(mocks.surfaceProps?.editingState?.messageId).toBe(secondMessage.id)
    expect(mocks.surfaceProps?.text).toBe('second')
  })

  it('saves an edited assistant reply without forking and removes derived translation parts', async () => {
    const editMessage = vi.fn().mockResolvedValue(undefined)
    const resend = vi.fn().mockResolvedValue(undefined)
    const forkAndResend = vi.fn().mockResolvedValue(undefined)
    mocks.chatWrite = { pause: vi.fn(), editMessage, resend, forkAndResend }
    const message = {
      id: 'assistant-message-1',
      role: 'assistant',
      topicId: topic.id,
      createdAt: '2026-01-01T00:00:00.000Z',
      status: 'success'
    } as const
    const originalParts = [
      { type: 'reasoning', text: 'reasoning' },
      { type: 'text', text: 'old reply' },
      { type: 'data-translation', data: { content: 'translated reply' } }
    ] as any

    render(
      <MessageEditingProvider>
        <StartEditingOnMount message={message as any} parts={originalParts} />
        <ChatComposer topic={topic} onSend={vi.fn()} />
      </MessageEditingProvider>
    )

    await waitFor(() => expect(mocks.surfaceProps?.editingState?.messageId).toBe(message.id))
    await mocks.surfaceProps?.onSendDraft({ text: 'new reply', tokens: [] })

    expect(editMessage).toHaveBeenCalledWith(message.id, [originalParts[0], { type: 'text', text: 'new reply' }])
    expect(forkAndResend).not.toHaveBeenCalled()
    expect(resend).not.toHaveBeenCalled()
    await waitFor(() => expect(mocks.surfaceProps?.editingState).toBeUndefined())
  })

  it('saves an assistant reply split by a tool call without moving the tool', async () => {
    const editMessage = vi.fn().mockResolvedValue(undefined)
    const forkAndResend = vi.fn().mockResolvedValue(undefined)
    mocks.chatWrite = { pause: vi.fn(), editMessage, resend: vi.fn(), forkAndResend }
    const message = {
      id: 'assistant-message-1',
      role: 'assistant',
      topicId: topic.id,
      createdAt: '2026-01-01T00:00:00.000Z',
      status: 'success'
    } as const
    const originalParts = [
      { type: 'text', text: 'before tool' },
      { type: 'dynamic-tool', toolCallId: 'tool-1', toolName: 'read', state: 'output-available' },
      { type: 'text', text: 'after tool' }
    ] as any

    render(
      <MessageEditingProvider>
        <StartEditingOnMount message={message as any} parts={originalParts} />
        <ChatComposer topic={topic} onSend={vi.fn()} />
      </MessageEditingProvider>
    )

    await waitFor(() => expect(mocks.surfaceProps?.editingState?.messageId).toBe(message.id))

    // The prefill anchors the tool between the two texts; the editor hands that anchor back on save.
    const restoredDraft = mocks.replaceDraft.mock.lastCall?.[0]
    expect(restoredDraft.tokens).toEqual([
      expect.objectContaining({
        kind: 'messagePart',
        id: `message-part:${message.id}:1`,
        textOffset: 'before tool\n'.length
      })
    ])

    await mocks.surfaceProps?.onSendDraft({
      text: 'edited before\n\nedited after',
      tokens: [{ ...restoredDraft.tokens[0], textOffset: 'edited before\n'.length }]
    })

    expect(editMessage).toHaveBeenCalledWith(message.id, [
      { type: 'text', text: 'edited before' },
      originalParts[1],
      { type: 'text', text: 'edited after' }
    ])
    expect(forkAndResend).not.toHaveBeenCalled()
    await waitFor(() => expect(mocks.surfaceProps?.editingState).toBeUndefined())
  })

  it('saves an assistant reply whose text has provider metadata', async () => {
    const editMessage = vi.fn().mockResolvedValue(undefined)
    const forkAndResend = vi.fn().mockResolvedValue(undefined)
    mocks.chatWrite = { pause: vi.fn(), editMessage, resend: vi.fn(), forkAndResend }
    const message = {
      id: 'assistant-message-1',
      role: 'assistant',
      topicId: topic.id,
      createdAt: '2026-01-01T00:00:00.000Z',
      status: 'success'
    } as const
    const originalParts = [
      {
        type: 'text',
        text: 'signed reply',
        providerMetadata: { google: { thoughtSignature: 'signature-1' } }
      }
    ] as any

    render(
      <MessageEditingProvider>
        <StartEditingOnMount message={message as any} parts={originalParts} />
        <ChatComposer topic={topic} onSend={vi.fn()} />
      </MessageEditingProvider>
    )

    await waitFor(() => expect(mocks.surfaceProps?.editingState?.messageId).toBe(message.id))
    await mocks.surfaceProps?.onSendDraft({ text: 'edited reply', tokens: [] })

    expect(editMessage).toHaveBeenCalled()
    expect(forkAndResend).not.toHaveBeenCalled()
    await waitFor(() => expect(mocks.surfaceProps?.editingState).toBeUndefined())
  })

  it.each(
    ['openai', 'aihubmix'].flatMap((preset) =>
      [false, true].flatMap((editing) =>
        (preset === 'aihubmix' ? ['.aac', '.flac', '.wav', '.mp4'] : ['.aac', '.flac', '.wav']).map((ext) => ({
          preset,
          editing,
          ext
        }))
      )
    )
  )('rejects incompatible synced $preset media $ext on edit=$editing', async ({ preset, editing, ext }) => {
    mocks.providerPreset = preset
    const video = ext === '.mp4'
    mocks.model = {
      ...model,
      apiModelId: 'gpt-6.3-astra',
      capabilities: [MODEL_CAPABILITY.AUDIO_RECOGNITION, MODEL_CAPABILITY.VIDEO_RECOGNITION]
    }
    const onSend = vi.fn()
    const editMessage = vi.fn()
    const forkAndResend = vi.fn()
    mocks.chatWrite = { pause: vi.fn(), editMessage, forkAndResend }
    const message = {
      id: 'message-1',
      role: 'user',
      topicId: topic.id,
      status: 'success',
      createdAt: '2026-01-01'
    } as const
    render(
      <MessageEditingProvider>
        {editing && <StartEditingOnMount message={message as any} parts={[{ type: 'text', text: 'old' }] as any} />}
        <ChatComposer topic={topic} onSend={onSend} />
      </MessageEditingProvider>
    )
    if (editing) await waitFor(() => expect(mocks.surfaceProps?.editingState?.messageId).toBe('message-1'))
    const file = {
      fileTokenSourceId: 'audio-source',
      name: 'recording' + ext,
      origin_name: 'recording' + ext,
      path: '/tmp/recording' + ext,
      ext,
      size: ext === '.wav' ? 40 * 1024 * 1024 : 1024,
      type: video ? 'video' : 'audio'
    } as any
    act(() => {
      mocks.files = [file]
      mocks.surfaceProps?.onTextChange('transcribe')
    })
    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({
        text: 'transcribe',
        tokens: [{ id: 'file:audio-source', kind: 'file', label: file.name, payload: file, index: 0, textOffset: 0 }]
      })
    })
    expect(toast.error).toHaveBeenCalledWith(
      video ? 'chat.input.file_not_supported' : 'chat.input.unsupported_audio_file'
    )
    expect(onSend).not.toHaveBeenCalled()
    expect(editMessage).not.toHaveBeenCalled()
    expect(forkAndResend).not.toHaveBeenCalled()
  })

  type ReopenedTopic = 'assistant' | 'unanswered'

  async function startAstraEdit(original: string, parts: unknown[], reopened?: ReopenedTopic) {
    const direct: Model = {
      ...model,
      id: 'openai::gpt-6.3-astra',
      providerId: 'openai',
      apiModelId: 'gpt-6.3-astra',
      endpointTypes: [ENDPOINT_TYPE.OPENAI_RESPONSES],
      capabilities: [MODEL_CAPABILITY.VIDEO_RECOGNITION, MODEL_CAPABILITY.AUDIO_RECOGNITION]
    }
    const gateway: Model = { ...direct, id: 'provider::gpt-6.3-astra', providerId: 'provider' }
    mocks.providerPreset = 'aihubmix'
    mocks.model = original === 'openai' ? gateway : direct
    mocks.historicalModel = original === 'openai' ? direct : gateway
    const editTopic = reopened === 'assistant' ? topic : unlinkedTopic
    if (reopened) {
      mocks.assistant = editTopic.assistantId ? { ...mocks.assistant, modelId: mocks.model.id } : undefined
    }
    const forkAndResend = vi.fn().mockResolvedValue(undefined)
    const editMessage = vi.fn()
    const onSend = vi.fn()
    mocks.chatWrite = { pause: vi.fn(), editMessage, forkAndResend }
    render(
      <MessageEditingProvider>
        <StartEditingWithLockedModelsOnMount
          message={{
            id: 'old-turn',
            role: 'user',
            topicId: editTopic.id,
            status: 'success',
            createdAt: '2026-01-01'
          }}
          parts={parts}
          lockedMentionedModels={reopened === 'unanswered' ? [] : [{ ...mocks.historicalModel, capabilities: [] }]}
        />
        <ChatComposer
          topic={editTopic}
          onSend={onSend}
          useMentionedModelSelector={!!reopened}
          lastUsedModelId={reopened && mocks.historicalModel.id}
        />
      </MessageEditingProvider>
    )
    await waitFor(() => expect(mocks.surfaceProps?.editingState?.messageId).toBe('old-turn'))
    return { forkAndResend, editMessage, onSend }
  }

  async function editRetainedMedia(
    original: string,
    {
      audio = false,
      snapshot = false,
      reopened
    }: { audio?: boolean; snapshot?: boolean; reopened?: ReopenedTopic } = {}
  ) {
    const ext = audio ? '.wav' : '.mp4'
    const filename = 'clip' + ext
    const file = {
      type: 'file',
      filename,
      url: 'file:///tmp/' + filename,
      mediaType: audio ? 'audio/wav' : 'video/mp4',
      providerMetadata: { cherry: { fileEntryId: 'entry-1' } }
    }
    const token = {
      id: 'file:entry-1',
      kind: 'file',
      label: filename,
      index: 0,
      textOffset: 0,
      payload: { ext, size: 1024 }
    }
    const text = {
      type: 'text',
      text: 'old',
      providerMetadata: snapshot ? { cherry: { composer: { version: 1, tokens: [token] } } } : undefined
    }
    const actions = await startAstraEdit(original, [text, file], reopened)
    const retained = mocks.surfaceProps!.tokens.find((token) => token.kind === 'file')!
    const draft = { text: 'old updated', tokens: [serializeComposerToken(retained)] }
    return { ...actions, draft, file }
  }

  it.each([
    { reopened: 'assistant', lastUsed: 'aihubmix', allowsVideo: true },
    { reopened: 'assistant', lastUsed: 'openai', allowsVideo: false },
    { reopened: 'unanswered', lastUsed: 'openai', allowsVideo: false }
  ] as const)(
    'checks retained Astra video against the resend target on reopening ($reopened, last used $lastUsed)',
    async ({ reopened, lastUsed, allowsVideo }) => {
      const { forkAndResend, draft, file } = await editRetainedMedia(lastUsed, { reopened })
      expect.soft(mocks.derivedToolState?.extensions.includes('.mp4')).toBe(allowsVideo)
      await act(async () => {
        await mocks.surfaceProps?.onSendDraft(draft)
      })

      if (allowsVideo) {
        expect.soft(toast.error).not.toHaveBeenCalled()
        expect(forkAndResend.mock.calls[0]?.[1]).toMatchObject([{ type: 'text', text: draft.text }, file])
      } else {
        expect.soft(forkAndResend).not.toHaveBeenCalled()
        expect(toast.error).toHaveBeenCalledWith('chat.input.file_not_supported')
        expect(mocks.surfaceProps?.editingState?.messageId).toBe('old-turn')
      }
    }
  )

  it.each([true, false])('blocks retained AiHubMix Astra video until removed (snapshot=%s)', async (snapshot) => {
    const { forkAndResend, editMessage, onSend, draft } = await editRetainedMedia('aihubmix', { snapshot })
    await act(async () => {
      await mocks.surfaceProps?.onSendDraft(draft)
    })
    expect(forkAndResend).not.toHaveBeenCalled()
    expect(editMessage).not.toHaveBeenCalled()
    expect(onSend).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledWith('chat.input.file_not_supported')
    expect(mocks.surfaceProps?.editingState?.messageId).toBe('old-turn')

    mocks.reconcileTokens.mockImplementationOnce(() => mocks.setFiles([]))
    act(() => {
      mocks.surfaceProps?.onTokensChange([])
    })
    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text: draft.text, tokens: [] })
    })
    expect(forkAndResend.mock.calls[0]?.slice(0, 2)).toEqual(['old-turn', [{ type: 'text', text: draft.text }]])
    expect(mocks.surfaceProps?.editingState).toBeUndefined()
  })

  it.each([
    { original: 'openai', audio: false },
    { original: 'aihubmix', audio: true }
  ])('resends retained $original Astra media (audio=$audio)', async ({ original, audio }) => {
    const { forkAndResend, draft, file } = await editRetainedMedia(original, { audio })
    await act(async () => {
      await mocks.surfaceProps?.onSendDraft(draft)
    })
    expect(forkAndResend.mock.calls[0]?.[1]).toMatchObject([{ type: 'text', text: draft.text }, file])
  })

  it('saves retained AiHubMix Astra video in place without resending', async () => {
    const { forkAndResend, editMessage, draft, file } = await editRetainedMedia('aihubmix')
    await act(async () => {
      await mocks.surfaceProps?.editingState?.onSave?.(draft)
    })
    expect(editMessage.mock.calls[0]?.[1]).toMatchObject([{ type: 'text', text: draft.text }, file])
    expect(forkAndResend).not.toHaveBeenCalled()
  })

  it.each(['openai', 'aihubmix'])(
    'uses the original Astra provider %s for video on assistant-free resends',
    async (original) => {
      const { forkAndResend } = await startAstraEdit(original, [{ type: 'text', text: 'old' }])
      expect(mocks.derivedToolState?.extensions.includes('.mp4')).toBe(original === 'openai')
      const file = {
        fileTokenSourceId: 'clip',
        name: 'clip.mp4',
        origin_name: 'clip.mp4',
        path: '/tmp/clip.mp4',
        ext: '.mp4',
        size: 1024,
        type: 'video'
      }
      act(() => {
        mocks.files = [file]
        mocks.surfaceProps?.onTextChange('watch')
      })
      await act(async () => {
        await mocks.surfaceProps?.onSendDraft({
          text: 'watch',
          tokens: [{ id: 'file:clip', kind: 'file', label: file.name, payload: file, index: 0, textOffset: 0 }]
        })
      })
      expect(forkAndResend).toHaveBeenCalledTimes(original === 'openai' ? 1 : 0)
      if (original === 'aihubmix') expect(toast.error).toHaveBeenCalledWith('chat.input.file_not_supported')
    }
  )

  it('does not fork and resend an edited file-only draft before the file token is reflected in the editor', async () => {
    const editMessage = vi.fn().mockResolvedValue(undefined)
    const resend = vi.fn().mockResolvedValue(undefined)
    const forkAndResend = vi.fn().mockResolvedValue(undefined)
    mocks.chatWrite = { pause: vi.fn(), editMessage, resend, forkAndResend }
    const message = {
      id: 'message-1',
      role: 'user',
      topicId: topic.id,
      createdAt: '2026-01-01T00:00:00.000Z',
      status: 'success'
    } as const

    render(
      <MessageEditingProvider>
        <StartEditingOnMount message={message as any} parts={[{ type: 'text', text: 'old' }] as any} />
        <ChatComposer topic={topic} onSend={vi.fn()} />
      </MessageEditingProvider>
    )

    await waitFor(() => expect(mocks.surfaceProps?.editingState?.messageId).toBe('message-1'))

    act(() => {
      mocks.files = [{ fileTokenSourceId: 'src-1', name: 'doc.pdf', path: '/tmp/doc.pdf' } as any]
      mocks.surfaceProps?.onTextChange('')
    })
    await waitFor(() => expect(mocks.surfaceProps?.text).toBe(''))

    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text: '', tokens: [] })
    })

    expect(forkAndResend).not.toHaveBeenCalled()
    expect(editMessage).not.toHaveBeenCalled()
    expect(resend).not.toHaveBeenCalled()
    expect(mocks.surfaceProps?.editingState?.messageId).toBe('message-1')
    expect(toast.error).not.toHaveBeenCalledWith('message.error.operation_unavailable')
  })

  it('does not fork and resend an edited draft while only some attached file tokens are reflected in the editor', async () => {
    const editMessage = vi.fn().mockResolvedValue(undefined)
    const resend = vi.fn().mockResolvedValue(undefined)
    const forkAndResend = vi.fn().mockResolvedValue(undefined)
    mocks.chatWrite = { pause: vi.fn(), editMessage, resend, forkAndResend }
    const message = {
      id: 'message-1',
      role: 'user',
      topicId: topic.id,
      createdAt: '2026-01-01T00:00:00.000Z',
      status: 'success'
    } as const
    const syncedFile = { fileTokenSourceId: 'src-1', name: 'first.pdf', path: '/tmp/first.pdf' } as any
    const unsyncedFile = { fileTokenSourceId: 'src-2', name: 'second.pdf', path: '/tmp/second.pdf' } as any

    render(
      <MessageEditingProvider>
        <StartEditingOnMount message={message as any} parts={[{ type: 'text', text: 'old' }] as any} />
        <ChatComposer topic={topic} onSend={vi.fn()} />
      </MessageEditingProvider>
    )

    await waitFor(() => expect(mocks.surfaceProps?.editingState?.messageId).toBe('message-1'))

    act(() => {
      mocks.files = [syncedFile, unsyncedFile]
      mocks.surfaceProps?.onTextChange('')
    })
    await waitFor(() => expect(mocks.surfaceProps?.text).toBe(''))

    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({
        text: '',
        tokens: [
          {
            id: 'file:src-1',
            kind: 'file',
            label: 'first.pdf',
            payload: syncedFile,
            index: 0,
            textOffset: 0
          }
        ]
      })
    })

    expect(forkAndResend).not.toHaveBeenCalled()
    expect(editMessage).not.toHaveBeenCalled()
    expect(resend).not.toHaveBeenCalled()
    expect(mocks.surfaceProps?.editingState?.messageId).toBe('message-1')
    expect(toast.error).not.toHaveBeenCalledWith('message.error.operation_unavailable')
  })

  it('keeps editing when the edited message fork and resend fails', async () => {
    const editMessage = vi.fn().mockResolvedValue(undefined)
    const resend = vi.fn().mockResolvedValue(undefined)
    const forkAndResend = vi.fn().mockRejectedValue(new Error('stream open failed'))
    mocks.chatWrite = { pause: vi.fn(), editMessage, resend, forkAndResend }
    const message = {
      id: 'message-1',
      role: 'user',
      topicId: topic.id,
      createdAt: '2026-01-01T00:00:00.000Z',
      status: 'success'
    } as const

    render(
      <MessageEditingProvider>
        <StartEditingOnMount message={message as any} parts={[{ type: 'text', text: 'old' }] as any} />
        <ChatComposer topic={topic} onSend={vi.fn()} />
      </MessageEditingProvider>
    )

    await waitFor(() => expect(mocks.surfaceProps?.editingState?.messageId).toBe('message-1'))
    await expect(mocks.surfaceProps?.onSendDraft({ text: 'new text', tokens: [] })).resolves.toBeUndefined()

    expect(forkAndResend).toHaveBeenCalledWith('message-1', [{ type: 'text', text: 'new text' }], {
      reasoningEffort: 'default',
      serviceTier: 'standard',
      fastMode: false
    })
    expect(editMessage).not.toHaveBeenCalled()
    expect(resend).not.toHaveBeenCalled()
    expect(mocks.surfaceProps?.editingState?.messageId).toBe('message-1')
    expect(toast.error).toHaveBeenCalledWith('message.error.operation_unavailable')
  })

  it('keeps editing and errors out when buildEditedMessageParts fails (e.g. attachment builder rejects)', async () => {
    const editMessage = vi.fn().mockResolvedValue(undefined)
    const resend = vi.fn().mockResolvedValue(undefined)
    const forkAndResend = vi.fn().mockResolvedValue(undefined)
    mocks.chatWrite = { pause: vi.fn(), editMessage, resend, forkAndResend }

    fileMocks.createInternalEntry.mockRejectedValue(new Error('filesystem error'))

    const message = {
      id: 'message-1',
      role: 'user',
      topicId: topic.id,
      createdAt: '2026-01-01T00:00:00.000Z',
      status: 'success'
    } as const

    const newFile = {
      id: 'file-1',
      name: 'doc.pdf',
      path: '/tmp/doc.pdf',
      size: 100,
      mime: 'application/pdf',
      composerFileKind: 'file',
      fileTokenSourceId: 'source-1'
    }

    render(
      <MessageEditingProvider>
        <StartEditingOnMount message={message as any} parts={[{ type: 'text', text: 'old' }] as any} />
        <ChatComposer topic={topic} onSend={vi.fn()} />
      </MessageEditingProvider>
    )

    await waitFor(() => expect(mocks.surfaceProps?.editingState?.messageId).toBe('message-1'))

    act(() => {
      mocks.files = [newFile as any]
      mocks.surfaceProps?.onTextChange('new text')
    })

    await waitFor(() => expect(mocks.surfaceProps?.text).toBe('new text'))

    const fileToken = {
      id: 'file:source-1',
      kind: 'file' as const,
      label: 'doc.pdf',
      payload: newFile,
      index: 0,
      textOffset: 0
    }

    await expect(
      mocks.surfaceProps?.onSendDraft({
        text: 'new text',
        tokens: [fileToken]
      })
    ).resolves.toBeUndefined()

    expect(forkAndResend).not.toHaveBeenCalled()
    expect(mocks.surfaceProps?.editingState?.messageId).toBe('message-1')
    expect(toast.error).toHaveBeenCalledWith('message.error.operation_unavailable')
  })

  it('does not auto-enable assistant knowledge bases and keeps manual deletion', async () => {
    const knowledgeBase = {
      id: 'kb-1',
      name: 'Knowledge One',
      documentCount: 1
    } as KnowledgeBase
    mocks.assistant = {
      ...mocks.assistant,
      knowledgeBaseIds: ['kb-1']
    }
    mocks.knowledgeBases = [knowledgeBase]
    const view = render(<ChatComposer topic={topic} onSend={vi.fn()} />)

    await act(async () => {
      await Promise.resolve()
    })
    expect(mocks.selectedKnowledgeBases).toEqual([])
    expect(mocks.setSelectedKnowledgeBases).not.toHaveBeenCalledWith([knowledgeBase])
    expect(mocks.surfaceProps?.tokens).toEqual([])

    mocks.selectedKnowledgeBases = [knowledgeBase]
    view.rerender(<ChatComposer topic={topic} onSend={vi.fn()} />)
    expect(mocks.surfaceProps?.tokens).toEqual([
      expect.objectContaining({
        id: 'knowledge:kb-1',
        kind: 'knowledge'
      })
    ])

    act(() => {
      mocks.surfaceProps?.onTokensChange([])
    })

    expect(mocks.selectedKnowledgeBases).toEqual([])
    mocks.setSelectedKnowledgeBases.mockClear()
    mocks.knowledgeBases = [{ ...knowledgeBase }]

    view.rerender(<ChatComposer topic={topic} onSend={vi.fn()} />)
    await act(async () => {
      await Promise.resolve()
    })

    expect(mocks.setSelectedKnowledgeBases).not.toHaveBeenCalled()
    expect(mocks.surfaceProps?.tokens).toEqual([])
  })

  it('keeps selected knowledge bases after sending a draft', async () => {
    const knowledgeBase = {
      id: 'kb-1',
      name: 'Knowledge One',
      documentCount: 1
    } as KnowledgeBase
    mocks.assistant = {
      ...mocks.assistant,
      knowledgeBaseIds: ['kb-1']
    }
    mocks.knowledgeBases = [knowledgeBase]
    const onSend = vi.fn().mockResolvedValue(undefined)
    const view = render(<ChatComposer topic={topic} onSend={onSend} />)

    mocks.selectedKnowledgeBases = [knowledgeBase]
    view.rerender(<ChatComposer topic={topic} onSend={onSend} />)

    const [knowledgeToken] = mocks.surfaceProps?.tokens ?? []
    expect(knowledgeToken).toMatchObject({
      id: 'knowledge:kb-1',
      kind: 'knowledge',
      label: 'Retrieval · Knowledge One'
    })

    await mocks.surfaceProps?.onSendDraft({ text: 'hello', tokens: [serializeComposerToken(knowledgeToken)] })

    expect(onSend).toHaveBeenCalledWith(
      'hello',
      expect.objectContaining({
        userMessageParts: [
          expect.objectContaining({ type: 'text', text: 'hello' }),
          { type: 'data-knowledge-scope', data: { baseIds: ['kb-1'] } }
        ]
      })
    )
    expect(mocks.selectedKnowledgeBases).toEqual([knowledgeBase])
  })

  it('does not render stale knowledge tokens during same-topic assistant switches', () => {
    const knowledgeBase = {
      id: 'kb-1',
      name: 'Knowledge One',
      documentCount: 1
    } as KnowledgeBase
    mocks.assistant = {
      ...mocks.assistant,
      knowledgeBaseIds: ['kb-1']
    }
    mocks.knowledgeBases = [knowledgeBase]
    const onSend = vi.fn()
    const view = render(<ChatComposer topic={topic} onSend={onSend} />)

    mocks.selectedKnowledgeBases = [knowledgeBase]
    view.rerender(<ChatComposer topic={topic} onSend={onSend} />)
    expect(mocks.surfaceProps?.tokens).toEqual([
      expect.objectContaining({
        id: 'knowledge:kb-1',
        kind: 'knowledge'
      })
    ])

    mocks.assistant = {
      ...mocks.assistant,
      id: 'assistant-2',
      knowledgeBaseIds: []
    }
    view.rerender(<ChatComposer topic={{ ...topic, assistantId: 'assistant-2' }} onSend={onSend} />)

    expect(mocks.surfaceProps?.tokens).toEqual([])
  })

  it('drops selected knowledge bases that are no longer configured before sending', async () => {
    const knowledgeBase = {
      id: 'kb-1',
      name: 'Knowledge One',
      documentCount: 1
    } as KnowledgeBase
    mocks.assistant = {
      ...mocks.assistant,
      knowledgeBaseIds: ['kb-1']
    }
    mocks.knowledgeBases = [knowledgeBase]
    const onSend = vi.fn().mockResolvedValue(undefined)
    const view = render(<ChatComposer topic={topic} onSend={onSend} />)

    mocks.selectedKnowledgeBases = [knowledgeBase]
    view.rerender(<ChatComposer topic={topic} onSend={onSend} />)
    const [staleKnowledgeToken] = mocks.surfaceProps?.tokens ?? []
    expect(staleKnowledgeToken).toMatchObject({
      id: 'knowledge:kb-1',
      kind: 'knowledge'
    })

    mocks.assistant = {
      ...mocks.assistant,
      knowledgeBaseIds: ['kb-2']
    }
    view.rerender(<ChatComposer topic={topic} onSend={onSend} />)

    expect(mocks.surfaceProps?.tokens).toEqual([])

    await mocks.surfaceProps?.onSendDraft({ text: 'hello', tokens: [serializeComposerToken(staleKnowledgeToken)] })

    expect(onSend).toHaveBeenCalledWith('hello', expect.any(Object))
    expect(onSend.mock.calls[0]?.[1]?.userMessageParts).not.toContainEqual(
      expect.objectContaining({ type: 'data-knowledge-scope' })
    )
  })

  it('restores pasted knowledge tokens into selected knowledge base state before sending', async () => {
    const knowledgeBase = {
      id: 'kb-1',
      name: 'Knowledge One',
      documentCount: 1
    } as KnowledgeBase
    mocks.assistant = {
      ...mocks.assistant,
      knowledgeBaseIds: ['kb-1']
    }
    mocks.knowledgeBases = [knowledgeBase]
    const onSend = vi.fn().mockResolvedValue(undefined)
    const view = render(<ChatComposer topic={topic} onSend={onSend} />)

    act(() => {
      mocks.surfaceProps?.onTokensChange([
        {
          id: 'knowledge:kb-1',
          kind: 'knowledge',
          label: 'Knowledge One',
          index: 0,
          textOffset: 0
        }
      ])
    })

    expect(mocks.selectedKnowledgeBases).toEqual([knowledgeBase])

    view.rerender(<ChatComposer topic={topic} onSend={onSend} />)
    const [knowledgeToken] = mocks.surfaceProps?.tokens ?? []
    await mocks.surfaceProps?.onSendDraft({ text: 'hello', tokens: [serializeComposerToken(knowledgeToken)] })

    expect(onSend).toHaveBeenCalledWith(
      'hello',
      expect.objectContaining({
        userMessageParts: expect.arrayContaining([{ type: 'data-knowledge-scope', data: { baseIds: ['kb-1'] } }])
      })
    )
  })

  it('keeps the draft home model selector empty after manual clear', () => {
    const view = render(<ChatHomeComposer topic={topic} onSend={vi.fn()} />)

    expect(screen.getByTestId('model-selector')).toHaveAttribute('data-value-count', '1')

    fireEvent.click(screen.getByText('clear model selection'))

    expect(mocks.setMentionedModels).toHaveBeenCalledWith([])

    mocks.mentionedModels = []
    view.rerender(<ChatHomeComposer topic={topic} onSend={vi.fn()} />)

    expect(screen.getByTestId('model-selector')).toHaveAttribute('data-value-count', '0')
    expect(screen.getByTestId('composer-send-accessory')).toHaveTextContent('button.select_model')
    expect(mocks.surfaceProps?.sendDisabled).toBe(true)
    expect(mocks.surfaceProps?.sendBlockedReason).toBe('code.model_required')
  })

  it('reinitializes the draft home selector when a new topic is created', async () => {
    const view = render(<ChatHomeComposer topic={topic} onSend={vi.fn()} />)

    fireEvent.click(screen.getByText('clear model selection'))
    expect(screen.getByTestId('model-selector')).toHaveAttribute('data-value-count', '0')

    view.rerender(<ChatHomeComposer topic={{ ...topic, id: 'topic-2' }} onSend={vi.fn()} />)

    await waitFor(() => {
      expect(screen.getByTestId('model-selector')).toHaveAttribute('data-value-count', '1')
      expect(screen.getByTestId('composer-send-accessory')).toHaveTextContent('Model A')
    })
  })

  it('keeps draft multi-model selection when the composer placement docks', () => {
    const view = render(<ChatPlacementComposer placement="home" topic={topic} onSend={vi.fn()} />)

    fireEvent.click(screen.getByText('toggle model multi select'))
    fireEvent.click(screen.getByText('select models 1 and 2'))

    expect(screen.getByTestId('model-selector')).toHaveAttribute('data-multi-select-mode', 'true')
    expect(screen.getByTestId('model-selector')).toHaveAttribute('data-value-count', '2')
    expect(screen.getByTestId('selected-models-trigger')).toHaveAttribute('data-model-count', '2')

    view.rerender(<ChatPlacementComposer placement="docked" topic={topic} onSend={vi.fn()} />)

    expect(screen.getByTestId('model-selector')).toHaveAttribute('data-multi-select-mode', 'true')
    expect(screen.getByTestId('model-selector')).toHaveAttribute('data-value-count', '2')
    expect(screen.getByTestId('selected-models-trigger')).toHaveAttribute('data-model-count', '2')
  })
  describe('queued edit switching', () => {
    async function setup(texts = ['A', 'B']) {
      mocks.topicPending = true
      mocks.getDraft.mockImplementation((props) => ({ text: props.text, tokens: [] }))
      const send = vi.fn().mockResolvedValue(undefined)
      wireFollowupQueueToChatSend(send)
      const component = (busy = true) => {
        mocks.topicPending = busy
        return <ChatComposer topic={topic} onSend={send} />
      }
      const view = render(component())
      const dock = () => getFollowupsDock()?.props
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

    it('keeps the queued edit active when its text is cleared for rewriting', async () => {
      const { originals, edit } = await setup(['Original'])
      await edit(originals[0].id)
      act(() => mocks.surfaceProps?.onTextChange(''))

      expect(mocks.surfaceProps?.text).toBe('')
      expect(mocks.surfaceProps?.editingFollowup).toBe(true)
    })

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
      expect(cacheService.get('chat.composer_draft.topic-1')?.text).toBe('unsent')
      if (action === 'send') {
        await act(async () => mocks.surfaceProps?.onSendDraft({ text: 'new text', tokens: [] }))
        expect(dock().items).toMatchObject([{ draft: { text: 'queued' } }, { draft: { text: 'new text' } }])
      } else {
        act(() => mocks.surfaceProps?.onTextChange(''))
        expect(dock().items).toMatchObject([{ draft: { text: 'queued' } }])
      }
      expect(mocks.surfaceProps?.text).toBe('unsent')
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
      expect(cacheService.get('chat.composer_draft.topic-1')?.text).toBe('unsent')
    })

    it('asks before a prefill replaces a topic draft behind an empty queue edit', async () => {
      const { originals, edit, dock } = await setup(['queued'])
      act(() => mocks.surfaceProps?.onTextChange('unsent'))
      await edit(originals[0].id)
      act(() => mocks.surfaceProps?.onTextChange(''))
      vi.mocked(popup.confirm).mockClear().mockResolvedValueOnce(false)
      await act(async () => {
        mocks.eventListeners.get('PREFILL_COMPOSER')?.({ topicId: topic.id, text: 'suggestion' })
      })

      expect(popup.confirm).toHaveBeenCalledOnce()
      expect(dock().items[0].editing).toBe(true)
      expect(cacheService.get('chat.composer_draft.topic-1')?.text).toBe('unsent')
    })

    it.each(['idle', 'rejected'])('keeps a confirmed prefill after releasing a queued edit (%s)', async (mode) => {
      const { originals, edit, dock } = await setup(['queued'])
      await edit(originals[0].id)
      expect(mocks.surfaceProps?.text).toBe('queued')
      const enqueue = Promise.withResolvers<never>()
      let pending: Promise<void> | void
      if (mode === 'rejected') {
        ipcRequestMock.mockReturnValueOnce(enqueue.promise)
        await act(async () => {
          pending = mocks.surfaceProps?.onSendDraft({ text: 'revised', tokens: [] })
        })
      }
      await act(async () => {
        mocks.eventListeners.get('PREFILL_COMPOSER')?.({ topicId: topic.id, text: 'suggestion' })
      })
      if (mode === 'rejected') {
        await act(async () => {
          enqueue.reject(new Error('enqueue rejected'))
          await pending
        })
      }
      expect(mocks.surfaceProps?.text).toBe('suggestion')
      expect(cacheService.get('chat.composer_draft.topic-1')?.text).toBe('suggestion')
      expect(dock().items).toEqual(originals)
    })

    it('exits input history preview when a leased queued item is removed', async () => {
      seedInputHistory(['history item'])
      const { originals, edit, dock } = await setup(['queued'])
      act(() => mocks.surfaceProps?.onTextChange('ordinary draft'))
      await edit(originals[0].id)
      act(() => {
        expect(mocks.surfaceProps?.onInputHistoryNavigate?.('up')).toBe(true)
      })
      expect(mocks.surfaceProps?.text).toBe('history item')

      act(() => {
        dock().onRemove(originals[0].id)
      })

      await waitFor(() => expect(mocks.surfaceProps?.text).toBe('ordinary draft'))
      let navigated = true
      act(() => {
        navigated = mocks.surfaceProps?.onInputHistoryNavigate?.('down') ?? false
      })
      expect(navigated).toBe(false)
      expect(mocks.surfaceProps?.text).toBe('ordinary draft')
    })

    it('discards a generated image when its queued edit has been replaced during the read', async () => {
      mocks.model = { ...model, capabilities: [MODEL_CAPABILITY.IMAGE_RECOGNITION] }
      const { originals, edit } = await setup()
      await edit(originals[0].id)
      const read = createDeferred<{ content: Uint8Array; mime: string }>()
      const handleRequest = ipcRequestMock.getMockImplementation()
      ipcRequestMock.mockImplementation((route: string, input: unknown) =>
        route === 'file.read' ? read.promise : handleRequest?.(route, input)
      )
      const addReference = mocks.eventListeners.get('ADD_CHAT_COMPOSER_IMAGE_REFERENCE')! as (
        payload: unknown
      ) => Promise<void>
      const pending = addReference({
        topicId: topic.id,
        url: 'file:///tmp/generated.png',
        name: 'generated.png'
      })
      await edit(originals[1].id)
      await act(async () => {
        read.resolve({ content: new Uint8Array([137, 80, 78, 71]), mime: 'image/png' })
        await pending
      })
      expect(mocks.surfaceProps?.text).toBe('B')
      expect(mocks.files).toEqual([])
      expect(readChatDraftPresence(topic.id)).toBe(false)
    })

    it('rebuilds live controls without reviving removed Fast mode', async () => {
      mocks.model = { ...model, supportsFastMode: true }
      mocks.mentionedModels = [mocks.model]
      mocks.updateAssistantSettings.mockReturnValue(new Promise(() => undefined))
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

    it('returns the original draft and payload together when A is empty', async () => {
      const {
        dock,
        originals: [a, b],
        edit
      } = await setup()
      await edit(a.id)
      act(() => mocks.surfaceProps?.onTextChange('   '))
      await edit(b.id)
      expect(dock()?.items, 'blank editing must not discard or mismatch A draft and payload').toEqual([
        expect.objectContaining({ id: a.id, draft: a.draft, payload: a.payload }),
        expect.objectContaining({ id: b.id, editing: true })
      ])
      expect(mocks.surfaceProps?.text, 'the valid switch must open B').toBe('B')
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
      mocks.files = [{ fileTokenSourceId: 'pending', name: 'pending.pdf', path: '/tmp/pending.pdf' } as any]
      view.rerender(component())
      const queueBefore = followupQueue.snapshot(topic.id)
      const restores = mocks.replaceDraft.mock.calls.length
      await edit(b.id)
      expect(dock()?.items, 'pending files must leave B queued').toEqual([
        expect.objectContaining({ id: a.id, editing: true }),
        expect.objectContaining({ id: b.id })
      ])
      expect(mocks.surfaceProps?.text, 'pending files must leave A in the editor').toBe('A')
      expect(mocks.replaceDraft.mock.calls.length, 'refusal must not restore B').toBe(restores)
      expect(followupQueue.snapshot(topic.id), 'refusal must not persist a changed queue').toEqual(queueBefore)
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

    it('preserves a held edit after a failed direct send', async () => {
      const {
        dock,
        originals: [a, b],
        edit,
        view,
        component,
        send
      } = await setup()
      await edit(a.id)
      view.rerender(component(false))
      send.mockResolvedValueOnce(false)

      await act(async () => {
        await mocks.surfaceProps?.onSendDraft({ text: 'A-rejected', tokens: [] })
      })

      expect(dock()?.items, 'failed direct send must preserve the held original').toEqual([
        expect.objectContaining({ id: a.id, editing: true }),
        expect.objectContaining({ id: b.id })
      ])
      expect(
        ipcRequestMock.mock.calls.filter(([route, input]) => route === 'ai.followups.release_edit' && input.consume),
        'failure must not consume the held item in main'
      ).toEqual([])
    })

    it('requeues a held draft after its row is removed in the same streaming window', async () => {
      const {
        dock,
        originals: [a, b],
        edit
      } = await setup()
      await edit(a.id)
      act(() => {
        dock().onRemove(a.id)
      })
      expect(dock()?.items, 'the removed row must leave the queue').toEqual([expect.objectContaining({ id: b.id })])

      await act(async () => {
        await mocks.surfaceProps?.onSendDraft({ text: 'A-removed', tokens: [] })
      })

      const freshTail = dock()?.items.find((entry: any) => entry.id !== b.id)
      expect(freshTail, 'removal must stop consuming the deleted edit so the live draft can queue again').toMatchObject(
        {
          draft: { text: 'A-removed', tokens: [] }
        }
      )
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

    it('refuses switching while a direct send awaits acceptance', async () => {
      const {
        dock,
        originals: [a, b],
        edit,
        send,
        view,
        component
      } = await setup()
      await edit(a.id)
      view.rerender(component(false))
      let resolve!: (sent: boolean) => void
      send.mockImplementationOnce(
        () =>
          new Promise<boolean>((done) => {
            resolve = done
          })
      )
      let pending!: Promise<void>
      act(() => {
        pending = mocks.surfaceProps!.onSendDraft({ text: 'A', tokens: [] }) as Promise<void>
      })
      await act(async () => {
        await Promise.resolve()
      })
      await edit(b.id)
      expect(dock()?.items, 'pending direct send must leave B queued').toEqual([
        expect.objectContaining({ id: a.id, editing: true }),
        expect.objectContaining({ id: b.id })
      ])
      expect(mocks.surfaceProps?.text, 'pending direct send must retain A document').toBe('A')
      await act(async () => {
        resolve(true)
        await pending
      })
      await edit(b.id)
      expect(dock()?.items, 'successful direct send must not resurrect A').toEqual([
        expect.objectContaining({ id: b.id, editing: true })
      ])
      expect(mocks.surfaceProps?.text, 'B must open after acceptance').toBe('B')
    })

    it.each([undefined, { parentAnchorId: 'reserved-user', mode: 'reserved-branch' } as const])(
      'preserves the captured target %j when the current target changes',
      async (target) => {
        mocks.topicPending = true
        mocks.getDraft.mockImplementation((props) => ({ text: props.text, tokens: [] }))
        const send = vi.fn().mockResolvedValue(undefined)
        wireFollowupQueueToChatSend(send)
        const view = render(<ChatComposer topic={topic} chatTarget={target} onSend={send} />)
        const dock = () => getFollowupsDock()?.props
        for (const text of ['A', 'B']) {
          await act(async () => {
            await mocks.surfaceProps?.onSendDraft({ text, tokens: [] })
          })
        }
        const [a, b] = dock().items
        await act(async () => {
          dock().onEdit(a.id)
        })
        mocks.topicPending = false
        view.rerender(
          <ChatComposer
            topic={topic}
            chatTarget={{ parentAnchorId: 'new-target', mode: 'active-path' }}
            onSend={send}
          />
        )
        await act(async () => {
          dock().onEdit(b.id)
        })
        expect(dock()?.items, 'switching must retain A with its captured target').toHaveLength(2)
        expect(dock().items[0].payload.chatTarget, 'returned A must retain even a captured undefined target').toEqual(
          target
        )
        expect(dock().items[1], 'the incoming edit remains visible as held').toMatchObject({ id: b.id, editing: true })
        await act(async () => {
          await dock().onSteer(a.id)
        })
        expect(send.mock.calls[0], 'actual dispatch must use the captured target').toEqual([
          'A',
          expect.objectContaining({ chatTarget: target })
        ])
      }
    )
  })
  it('keeps a peer edit made while another tab previews history', () => {
    seedInputHistory(['previous send'])
    render(<ChatComposer topic={topic} onSend={vi.fn()} />)
    act(() => mocks.surfaceProps?.onTextChange('original'))
    act(() => {
      mocks.surfaceProps?.onInputHistoryNavigate?.('up')
    })
    act(() => {
      const key = 'chat.composer_draft.topic-1'
      cacheService.set(key, { ...cacheService.get(key)!, text: 'updated in another tab' })
    })
    expect(mocks.surfaceProps?.text).toBe('previous send')
    act(() => mocks.surfaceProps?.onTextChange('edited preview'))
    expect(mocks.surfaceProps?.text).toBe('edited preview')
    act(() => {
      mocks.surfaceProps?.onInputHistoryNavigate?.('down')
    })
    expect(mocks.surfaceProps?.text).toBe('updated in another tab')
  })

  it('keeps an identical sentence retyped by a second editor while a send is pending', async () => {
    const pending = createDeferred<boolean>()
    const send = vi.fn(() => pending.promise)
    mocks.getDraft.mockImplementation((props: ComposerSurfaceProps) => ({ text: props.text, tokens: [] }))
    const first = render(<ChatComposer topic={topic} onSend={send} />)
    act(() => mocks.surfaceProps?.onTextChange('same sentence'))
    let submitted!: Promise<void>
    act(() => {
      submitted = mocks.surfaceProps!.onSendDraft({ text: 'same sentence', tokens: [] }) as Promise<void>
    })
    await waitFor(() => expect(send).toHaveBeenCalledOnce())
    const second = render(<ChatComposer topic={topic} onSend={send} />)
    const peer = mocks.surfaceProps!
    act(() => peer.onTextChange('changed'))
    act(() => peer.onTextChange('same sentence'))
    await act(async () => {
      pending.resolve(true)
      await submitted
    })
    second.unmount()
    first.unmount()
    render(<ChatComposer topic={topic} onSend={send} />)
    expect(mocks.surfaceProps?.text).toBe('same sentence')
  })

  it('clears only the originating topic draft cache when an in-flight direct send resolves after switching topics', async () => {
    MockCacheUtils.setInitialState({
      memory: [
        [
          'chat.composer_draft.topic-2',
          {
            text: 'topic 2 draft',
            tokens: [],
            files: [],
            knowledgeBaseIds: ['kb-2'],
            mentionedModelIds: [],
            modelMultiSelectMode: false
          }
        ]
      ]
    })
    mocks.getDraft.mockImplementation((surfaceProps?: ComposerSurfaceProps) => ({
      text: surfaceProps?.text ?? '',
      tokens: surfaceProps?.draftTokens?.map(serializeComposerToken) ?? []
    }))

    const deferredSend = createDeferred<boolean>()
    const onSend = vi.fn(() => deferredSend.promise)
    const topicTwo = { ...topic, id: 'topic-2' }
    const view = render(<ChatComposer topic={topic} onSend={onSend} />)

    act(() => mocks.surfaceProps?.onTextChange('topic 1 pending send'))
    await waitFor(() => expect(mocks.surfaceProps?.text).toBe('topic 1 pending send'))

    let sendPromise!: Promise<void>
    act(() => {
      sendPromise = mocks.surfaceProps!.onSendDraft({ text: 'topic 1 pending send', tokens: [] }) as Promise<void>
    })
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1))
    expect(mocks.surfaceProps?.editable).toBe(false)

    // Switch in place to topic-2 while topic-1's send is still in flight.
    view.rerender(<ChatComposer topic={topicTwo} onSend={onSend} />)
    expect(mocks.surfaceProps?.text).toBe('topic 2 draft')
    expect(mocks.surfaceProps?.editable).toBe(true)

    await act(async () => {
      deferredSend.resolve(true)
      await sendPromise
    })

    expect(mocks.surfaceProps?.text).toBe('topic 2 draft')
    expect(cacheService.get('chat.composer_draft.topic-1')).toMatchObject({
      text: '',
      tokens: [],
      files: []
    })
  })

  it('keeps the switched-in topic draft when a delayed follow-up enqueue resolves', async () => {
    const drafts = new Map<string, unknown>([
      [
        'chat.composer_draft.topic-2',
        {
          text: 'topic 2 draft',
          tokens: [],
          files: [],
          knowledgeBaseIds: [],
          mentionedModelIds: [],
          modelMultiSelectMode: false
        }
      ]
    ])
    vi.mocked(cacheService.get).mockImplementation((key: string) => drafts.get(key))
    vi.mocked(cacheService.set).mockImplementation((key: string, value: unknown) => {
      drafts.set(key, value)
    })
    mocks.getDraft.mockImplementation((surfaceProps?: ComposerSurfaceProps) => ({
      text: surfaceProps?.text ?? '',
      tokens: surfaceProps?.draftTokens?.map(serializeComposerToken) ?? []
    }))
    const enqueueGate = createDeferred<void>()
    const defaultImplementation = ipcRequestMock.getMockImplementation()
    ipcRequestMock.mockImplementation(async (route: string, input: unknown) => {
      if (route === 'ai.followups.enqueue') await enqueueGate.promise
      return defaultImplementation?.(route, input)
    })
    mocks.topicPending = true
    const topicTwo = { ...topic, id: 'topic-2' }
    const view = render(<ChatComposer topic={topic} onSend={vi.fn()} />)

    act(() => mocks.surfaceProps?.onTextChange('topic 1 follow-up'))
    let sendPromise!: Promise<void>
    act(() => {
      sendPromise = mocks.surfaceProps!.onSendDraft({ text: 'topic 1 follow-up', tokens: [] }) as Promise<void>
    })
    await waitFor(() =>
      expect(ipcRequestMock).toHaveBeenCalledWith(
        'ai.followups.enqueue',
        expect.objectContaining({ topicId: 'topic-1' })
      )
    )

    view.rerender(<ChatComposer topic={topicTwo} onSend={vi.fn()} />)
    expect(mocks.surfaceProps?.text).toBe('topic 2 draft')

    await act(async () => {
      enqueueGate.resolve(undefined)
      await sendPromise
    })

    expect(mocks.surfaceProps?.text).toBe('topic 2 draft')
    expect(drafts.get('chat.composer_draft.topic-2')).toMatchObject({ text: 'topic 2 draft' })
    expect(drafts.get('chat.composer_draft.topic-1')).toMatchObject({ text: '', tokens: [], files: [] })
  })

  it('does not restore a queued edit into the switched-in topic when begin_edit resolves late', async () => {
    const drafts = new Map<string, unknown>([
      [
        'chat.composer_draft.topic-2',
        {
          text: 'topic 2 draft',
          tokens: [],
          files: [],
          knowledgeBaseIds: [],
          mentionedModelIds: [],
          modelMultiSelectMode: false
        }
      ]
    ])
    vi.mocked(cacheService.get).mockImplementation((key: string) => drafts.get(key))
    vi.mocked(cacheService.set).mockImplementation((key: string, value: unknown) => {
      drafts.set(key, value)
    })
    mocks.getDraft.mockImplementation((surfaceProps?: ComposerSurfaceProps) => ({
      text: surfaceProps?.text ?? '',
      tokens: surfaceProps?.draftTokens?.map(serializeComposerToken) ?? []
    }))
    await followupQueue.handle('ai.followups.enqueue', {
      topicId: topic.id,
      draft: { text: 'queued in topic 1', tokens: [] },
      payload: { text: 'queued in topic 1', userMessageParts: [{ type: 'text', text: 'queued in topic 1' }] }
    })
    const beginEditGate = createDeferred<void>()
    const defaultImplementation = ipcRequestMock.getMockImplementation()
    ipcRequestMock.mockImplementation(async (route: string, input: unknown) => {
      if (route === 'ai.followups.begin_edit') await beginEditGate.promise
      return defaultImplementation?.(route, input)
    })
    const topicTwo = { ...topic, id: 'topic-2' }
    const view = render(<ChatComposer topic={topic} onSend={vi.fn()} />)
    const dock = () => getFollowupsDock()?.props
    const queued = dock().items[0]

    act(() => {
      dock().onEdit(queued.id)
    })
    await waitFor(() =>
      expect(ipcRequestMock).toHaveBeenCalledWith(
        'ai.followups.begin_edit',
        expect.objectContaining({ topicId: 'topic-1', id: queued.id })
      )
    )

    view.rerender(<ChatComposer topic={topicTwo} onSend={vi.fn()} />)
    expect(mocks.surfaceProps?.text).toBe('topic 2 draft')

    await act(async () => {
      beginEditGate.resolve(undefined)
    })
    await waitFor(() =>
      expect(
        followupQueue.snapshot(topic.id)?.items?.[0],
        'the stale acquisition must release its exact row'
      ).not.toMatchObject({
        editing: true
      })
    )

    expect(mocks.surfaceProps?.text).toBe('topic 2 draft')
    expect(drafts.get('chat.composer_draft.topic-2')).toMatchObject({ text: 'topic 2 draft' })
  })

  it.each([true, false])(
    'keeps an edited attachment row held across a topic switch until direct-send acceptance (%s)',
    async (accepted) => {
      const file = {
        fileTokenSourceId: 'queued-source',
        name: 'queued.pdf',
        origin_name: 'queued.pdf',
        path: '/tmp/queued.pdf',
        ext: '.pdf'
      } as any
      const fileToken = {
        id: 'file:queued-source',
        kind: 'file' as const,
        label: 'queued.pdf',
        payload: file,
        index: 0,
        textOffset: 0
      }
      await followupQueue.handle('ai.followups.enqueue', {
        topicId: topic.id,
        draft: { text: 'original attachment text', tokens: [fileToken] },
        payload: {
          text: 'original attachment text',
          attachments: [file],
          userMessageParts: [{ type: 'text', text: 'original attachment text' }]
        }
      })
      await followupQueue.handle('ai.followups.enqueue', {
        topicId: topic.id,
        draft: { text: 'other queued text', tokens: [] },
        payload: { text: 'other queued text', userMessageParts: [{ type: 'text', text: 'other queued text' }] }
      })
      mocks.getDraft.mockImplementation((surfaceProps?: ComposerSurfaceProps) => ({
        text: surfaceProps?.text ?? '',
        tokens: surfaceProps?.draftTokens?.map(serializeComposerToken) ?? []
      }))
      const acceptance = createDeferred<boolean>()
      const onSend = vi.fn(() => acceptance.promise)
      const topicTwo = { ...topic, id: 'topic-2' }
      const view = render(<ChatComposer topic={topic} onSend={onSend} />)
      const dock = () => getFollowupsDock()?.props
      const queued = dock().items[0]

      await act(async () => {
        dock().onEdit(queued.id)
      })
      await waitFor(() => expect(dock().items[0]).toMatchObject({ id: queued.id, editing: true }))
      expect(mocks.surfaceProps?.text).toBe('original attachment text')

      const prepareAttachment = createDeferred<void>()
      fileMocks.createInternalEntry.mockImplementationOnce(async () => {
        await prepareAttachment.promise
        return { id: 'fe-1', ext: 'pdf' }
      })
      let sendPromise!: Promise<void>
      act(() => {
        sendPromise = mocks.surfaceProps!.onSendDraft({
          text: 'revised attachment text',
          tokens: [fileToken]
        }) as Promise<void>
      })
      await waitFor(() => expect(fileMocks.createInternalEntry).toHaveBeenCalled())

      view.rerender(<ChatComposer topic={topicTwo} onSend={onSend} />)
      await act(async () => {
        await Promise.resolve()
      })
      expect(
        followupQueue.snapshot(topic.id)?.items?.[0],
        'the pending send must retain the exact original row lock after the scope switch'
      ).toMatchObject({ id: queued.id, editing: true })

      await act(async () => {
        prepareAttachment.resolve(undefined)
      })
      await waitFor(() => expect(onSend).toHaveBeenCalledWith('revised attachment text', expect.anything()))
      await act(async () => {
        acceptance.resolve(accepted)
        await sendPromise
      })

      const originalRow = followupQueue.snapshot(topic.id)?.items?.find((entry: any) => entry.id === queued.id)
      if (accepted) {
        expect(originalRow, 'accepted direct send must consume the exact original row').toBeUndefined()
        expect(
          ipcRequestMock.mock.calls.some(
            ([route, input]) =>
              route === 'ai.followups.release_edit' && input.id === queued.id && input.consume === true
          )
        ).toBe(true)
      } else {
        expect(originalRow, 'failed direct send must preserve the original queued content').toMatchObject({
          id: queued.id,
          draft: { text: 'original attachment text' }
        })
        expect(
          originalRow,
          'the moved composer must release rather than keep editing the preserved row'
        ).not.toMatchObject({
          editing: true
        })
      }
    }
  )

  it.each([true, false])(
    'isolates an in-flight retained edit from ordinary sends and edits in a switched-in topic (%s)',
    async (accepted) => {
      const file = {
        fileTokenSourceId: 'queued-source',
        name: 'queued.pdf',
        origin_name: 'queued.pdf',
        path: '/tmp/queued.pdf',
        ext: '.pdf'
      } as any
      const fileToken = {
        id: 'file:queued-source',
        kind: 'file' as const,
        label: 'queued.pdf',
        payload: file,
        index: 0,
        textOffset: 0
      }
      const topicTwo = { ...topic, id: 'topic-2' }
      await followupQueue.handle('ai.followups.enqueue', {
        topicId: topic.id,
        draft: { text: 'original attachment text', tokens: [fileToken] },
        payload: {
          text: 'original attachment text',
          attachments: [file],
          userMessageParts: [{ type: 'text', text: 'original attachment text' }]
        }
      })
      await followupQueue.handle('ai.followups.enqueue', {
        topicId: topicTwo.id,
        draft: { text: 'topic 2 queued item', tokens: [] },
        payload: { text: 'topic 2 queued item', userMessageParts: [{ type: 'text', text: 'topic 2 queued item' }] }
      })
      mocks.getDraft.mockImplementation((surfaceProps?: ComposerSurfaceProps) => ({
        text: surfaceProps?.text ?? '',
        tokens: surfaceProps?.draftTokens?.map(serializeComposerToken) ?? []
      }))
      const acceptance = createDeferred<boolean>()
      const onSend = vi.fn((text: string) =>
        text === 'revised attachment text' ? acceptance.promise : Promise.resolve(true)
      )
      const view = render(<ChatComposer topic={topic} onSend={onSend} />)
      const dock = () => getFollowupsDock()?.props
      const queued = dock().items[0]

      await act(async () => {
        dock().onEdit(queued.id)
      })
      await waitFor(() => expect(dock().items[0]).toMatchObject({ id: queued.id, editing: true }))

      const prepareAttachment = createDeferred<void>()
      fileMocks.createInternalEntry.mockImplementationOnce(async () => {
        await prepareAttachment.promise
        return { id: 'fe-1', ext: 'pdf' }
      })
      let sendPromise!: Promise<void>
      act(() => {
        sendPromise = mocks.surfaceProps!.onSendDraft({
          text: 'revised attachment text',
          tokens: [fileToken]
        }) as Promise<void>
      })
      await waitFor(() => expect(fileMocks.createInternalEntry).toHaveBeenCalled())

      view.rerender(<ChatComposer topic={topicTwo} onSend={onSend} />)
      const topic2Queued = dock().items[0]
      await act(async () => {
        await mocks.surfaceProps!.onSendDraft({ text: 'topic 2 ordinary send', tokens: [] })
      })
      await act(async () => {
        dock().onEdit(topic2Queued.id)
      })
      await waitFor(() => expect(dock().items[0]).toMatchObject({ id: topic2Queued.id, editing: true }))

      expect(
        followupQueue.snapshot(topic.id)?.items?.[0],
        'ordinary send and queued edit in topic 2 must not release or overwrite topic 1 retained lease'
      ).toMatchObject({ id: queued.id, editing: true })

      await act(async () => {
        prepareAttachment.resolve(undefined)
      })
      await waitFor(() => expect(onSend).toHaveBeenCalledWith('revised attachment text', expect.anything()))
      await act(async () => {
        acceptance.resolve(accepted)
        await sendPromise
      })

      const originalRow = followupQueue.snapshot(topic.id)?.items?.find((entry: any) => entry.id === queued.id)
      if (accepted) {
        expect(originalRow, 'accepted direct send must still consume topic 1 row').toBeUndefined()
      } else {
        expect(originalRow, 'failed direct send must still preserve and unlock topic 1 row').toMatchObject({
          id: queued.id,
          draft: { text: 'original attachment text' }
        })
        expect(originalRow).not.toMatchObject({ editing: true })
      }
      expect(
        followupQueue.snapshot(topicTwo.id)?.items?.[0],
        'settling topic 1 retained lease must not disturb topic 2 active edit'
      ).toMatchObject({ id: topic2Queued.id, editing: true })
    }
  )

  it('keeps a newly acquired queued edit when deferred serialization replaces the submitted row', async () => {
    const first = {
      fileTokenSourceId: 'first-source',
      name: 'first.png',
      origin_name: 'first.png',
      ext: '.png',
      type: 'image'
    } as any
    const firstToken = {
      id: 'file:first-source',
      kind: 'file' as const,
      label: 'first.png',
      payload: first,
      index: 0,
      textOffset: 0
    }
    await followupQueue.handle('ai.followups.enqueue', {
      topicId: topic.id,
      draft: { text: 'queued A', tokens: [firstToken] },
      payload: {
        text: 'queued A',
        attachments: [first],
        userMessageParts: [{ type: 'text', text: 'queued A' }]
      }
    })
    await followupQueue.handle('ai.followups.enqueue', {
      topicId: topic.id,
      draft: { text: 'queued B', tokens: [] },
      payload: { text: 'queued B', userMessageParts: [{ type: 'text', text: 'queued B' }] }
    })
    mocks.topicPending = true
    mocks.getDraft.mockImplementation((surfaceProps?: ComposerSurfaceProps) => ({
      text: surfaceProps?.text ?? '',
      tokens: surfaceProps?.draftTokens?.map(serializeComposerToken) ?? []
    }))
    render(<ChatComposer topic={topic} onSend={vi.fn()} />)
    const dock = () => getFollowupsDock()?.props
    const [a, b] = dock().items

    await act(async () => {
      dock().onEdit(a.id)
    })
    await waitFor(() => expect(dock().items[0]).toMatchObject({ id: a.id, editing: true }))
    expect(mocks.surfaceProps?.text).toBe('queued A')

    const serialization = createDeferred<ArrayBuffer>()
    const blob = new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' })
    Object.defineProperty(blob, 'arrayBuffer', { value: () => serialization.promise })
    Object.defineProperty(first, 'blob', { value: blob, configurable: true })
    let sendPromise!: Promise<void>
    act(() => {
      sendPromise = mocks.surfaceProps!.onSendDraft({ text: 'revised A', tokens: [firstToken] }) as Promise<void>
    })
    await waitFor(() =>
      expect(
        followupQueue.snapshot(topic.id)?.items?.find((entry: any) => entry.id === a.id),
        'the submitted row stays held while serialization is pending'
      ).toMatchObject({ editing: true })
    )

    await act(async () => {
      dock().onEdit(b.id)
    })
    await waitFor(() => expect(dock().items.some((entry: any) => entry.id === b.id && entry.editing)).toBe(true))
    expect(mocks.surfaceProps?.text).toBe('queued B')

    await act(async () => {
      serialization.resolve(new Uint8Array([1, 2, 3]).buffer)
      await sendPromise
    })

    await waitFor(() => {
      const rows = followupQueue.snapshot(topic.id)?.items ?? []
      expect(
        rows.find((entry: any) => entry.id === a.id),
        'A must be replaced by the queued revision'
      ).toBeUndefined()
      expect(
        rows.some((entry: any) => entry.draft?.text === 'revised A'),
        'the revised A row must be queued'
      ).toBe(true)
      expect(
        rows.find((entry: any) => entry.id === b.id),
        'B must remain held and editable'
      ).toMatchObject({
        editing: true
      })
    })
    await waitFor(() => expect(mocks.surfaceProps?.text).toBe('queued B'))
  })

  it('preserves a delayed image reference that lands before deferred enqueue acceptance', async () => {
    mocks.model = { ...model, capabilities: [MODEL_CAPABILITY.IMAGE_RECOGNITION] }
    const drafts = new Map<string, unknown>()
    vi.mocked(cacheService.get).mockImplementation((key: string) => drafts.get(key))
    vi.mocked(cacheService.set).mockImplementation((key: string, value: unknown) => {
      drafts.set(key, value)
    })
    mocks.getDraft.mockImplementation((surfaceProps?: ComposerSurfaceProps) => ({
      text: surfaceProps?.text ?? '',
      tokens: surfaceProps?.draftTokens?.map(serializeComposerToken) ?? []
    }))
    const deferredRead = createDeferred<{ content: Uint8Array; mime: string }>()
    const enqueueGate = createDeferred<void>()
    const defaultImplementation = ipcRequestMock.getMockImplementation()
    ipcRequestMock.mockImplementation((route: string, input: unknown) => {
      if (route === 'file.read') return deferredRead.promise
      if (route === 'ai.followups.enqueue') {
        return enqueueGate.promise.then(() => defaultImplementation?.(route, input))
      }
      return defaultImplementation?.(route, input) ?? Promise.resolve({})
    })
    mocks.topicPending = true
    const topicTwo = { ...topic, id: 'topic-2' }
    const view = render(<ChatComposer topic={topic} onSend={vi.fn()} />)
    await waitFor(() => expect(mocks.eventListeners.has('ADD_CHAT_COMPOSER_IMAGE_REFERENCE')).toBe(true))
    const addReference = mocks.eventListeners.get('ADD_CHAT_COMPOSER_IMAGE_REFERENCE')! as (
      payload: unknown
    ) => Promise<void>

    let addPromise!: Promise<void>
    act(() => {
      addPromise = addReference({ topicId: 'topic-1', url: 'file:///tmp/generated.png', name: 'generated.png' })
    })
    act(() => mocks.surfaceProps?.onTextChange('queued follow-up'))
    let sendPromise!: Promise<void>
    act(() => {
      sendPromise = mocks.surfaceProps!.onSendDraft({ text: 'queued follow-up', tokens: [] }) as Promise<void>
    })
    await waitFor(() =>
      expect(ipcRequestMock).toHaveBeenCalledWith(
        'ai.followups.enqueue',
        expect.objectContaining({ topicId: 'topic-1' })
      )
    )

    view.rerender(<ChatComposer topic={topicTwo} onSend={vi.fn()} />)
    await act(async () => {
      deferredRead.resolve({ content: new Uint8Array([137, 80, 78, 71]), mime: 'image/png' })
      await addPromise
    })
    expect(drafts.get('chat.composer_draft.topic-1')).toMatchObject({
      text: 'queued follow-up',
      files: [expect.objectContaining({ origin_name: 'generated.png', type: 'image' })]
    })

    await act(async () => {
      enqueueGate.resolve()
      await sendPromise
    })
    const cached = drafts.get('chat.composer_draft.topic-1') as any
    expect(cached.text, 'the submitted text revision is consumed').toBe('')
    expect(cached.tokens, 'only the rebased late image token survives').toMatchObject([
      { kind: 'file', index: 0, textOffset: 0 }
    ])
    expect(cacheService.get('chat.composer_draft.topic-2')).toBeUndefined()
    expect(cached.files, 'the image excluded from the queued payload must survive').toMatchObject([
      expect.objectContaining({ origin_name: 'generated.png', type: 'image' })
    ])

    view.rerender(<ChatComposer topic={topic} onSend={vi.fn()} />)
    expect(mocks.files).toMatchObject([expect.objectContaining({ origin_name: 'generated.png', type: 'image' })])
    expect(mocks.surfaceProps?.text).toBe('')
  })

  it('routes a delayed ADD_CHAT_COMPOSER_IMAGE_REFERENCE attachment to the originating topic draft cache after switching topics', async () => {
    mocks.model = { ...model, capabilities: [MODEL_CAPABILITY.IMAGE_RECOGNITION] }
    const drafts = new Map<string, unknown>()
    vi.mocked(cacheService.get).mockImplementation((key: string) => drafts.get(key))
    vi.mocked(cacheService.set).mockImplementation((key: string, value: unknown) => {
      drafts.set(key, value)
    })
    mocks.getDraft.mockImplementation((surfaceProps?: ComposerSurfaceProps) => ({
      text: surfaceProps?.text ?? '',
      tokens: surfaceProps?.draftTokens?.map(serializeComposerToken) ?? []
    }))

    const deferredRead = createDeferred<{ content: Uint8Array; mime: string }>()
    ipcRequestMock.mockImplementation((route: string) => {
      if (route === 'file.read') return deferredRead.promise
      return Promise.resolve({})
    })

    const topicTwo = { ...topic, id: 'topic-2' }
    const view = render(<ChatComposer topic={topic} onSend={vi.fn()} />)
    await waitFor(() => expect(mocks.eventListeners.has('ADD_CHAT_COMPOSER_IMAGE_REFERENCE')).toBe(true))
    const addReference = mocks.eventListeners.get('ADD_CHAT_COMPOSER_IMAGE_REFERENCE')! as (
      payload: unknown
    ) => Promise<void>

    let addPromise!: Promise<void>
    act(() => {
      addPromise = addReference({
        topicId: 'topic-1',
        url: 'file:///tmp/generated.png',
        name: 'generated.png'
      })
    })

    view.rerender(<ChatComposer topic={topicTwo} onSend={vi.fn()} />)
    expect(mocks.files).toEqual([])

    await act(async () => {
      deferredRead.resolve({ content: new Uint8Array([137, 80, 78, 71]), mime: 'image/png' })
      await addPromise
    })

    expect(mocks.files).toEqual([])
    expect(drafts.get('chat.composer_draft.topic-1')).toMatchObject({
      files: [expect.objectContaining({ origin_name: 'generated.png', type: 'image' })],
      tokens: [expect.objectContaining({ kind: 'file', label: 'generated.png' })]
    })

    view.rerender(<ChatComposer topic={topic} onSend={vi.fn()} />)
    expect(mocks.files).toMatchObject([expect.objectContaining({ origin_name: 'generated.png', type: 'image' })])
  })

  it('enables knowledge base loading and hydrates saved knowledgeBaseIds after an in-place topic switch', async () => {
    const base = { id: 'base-1', name: 'Base 1' } as KnowledgeBase
    mocks.knowledgeBases = [base]
    mocks.knowledgeBasesOnlyWhenEnabled = true
    const drafts = new Map<string, unknown>([
      [
        'chat.composer_draft.topic-2',
        {
          text: 'topic 2 kb draft',
          tokens: [],
          files: [],
          knowledgeBaseIds: ['base-1'],
          mentionedModelIds: [],
          modelMultiSelectMode: false
        }
      ]
    ])
    vi.mocked(cacheService.get).mockImplementation((key: string) => drafts.get(key))
    vi.mocked(cacheService.set).mockImplementation((key: string, value: unknown) => {
      drafts.set(key, value)
    })

    const topicTwo = { ...topic, id: 'topic-2' }
    const view = render(<ChatComposer topic={topic} onSend={vi.fn()} />)
    expect(mocks.selectedKnowledgeBases).toEqual([])

    view.rerender(<ChatComposer topic={topicTwo} onSend={vi.fn()} />)
    await waitFor(() => expect(mocks.selectedKnowledgeBases).toEqual([base]))
  })

  it('preserves an active message edit across in-place A -> B -> A topic switches and restores the pre-edit draft on cancel', async () => {
    const drafts = new Map<string, unknown>([
      [
        'chat.composer_draft.topic-1',
        {
          text: 'pre-edit draft A',
          tokens: [],
          files: [],
          knowledgeBaseIds: [],
          mentionedModelIds: [],
          modelMultiSelectMode: false
        }
      ],
      [
        'chat.composer_draft.topic-2',
        {
          text: 'draft B',
          tokens: [],
          files: [],
          knowledgeBaseIds: [],
          mentionedModelIds: [],
          modelMultiSelectMode: false
        }
      ]
    ])
    vi.mocked(cacheService.get).mockImplementation((key: string) => drafts.get(key))
    vi.mocked(cacheService.set).mockImplementation((key: string, value: unknown) => {
      drafts.set(key, value)
    })
    mocks.getDraft.mockImplementation((surfaceProps?: ComposerSurfaceProps) => ({
      text: surfaceProps?.text ?? '',
      tokens: surfaceProps?.draftTokens?.map(serializeComposerToken) ?? []
    }))
    const forkAndResend = vi.fn().mockResolvedValue(undefined)
    mocks.chatWrite = {
      editMessage: vi.fn(),
      forkAndResend,
      pause: vi.fn(),
      startNewContext: vi.fn(),
      canStartNewContext: true
    }

    const message = {
      id: 'message-1',
      role: 'user',
      topicId: topic.id,
      createdAt: '2026-01-01T00:00:00.000Z',
      status: 'success'
    } as const
    const parts = [{ type: 'text', text: 'old sent prompt' }]
    const topicTwo = { ...topic, id: 'topic-2' }
    const onSend = vi.fn().mockResolvedValue(true)

    const renderScoped = (activeTopic: typeof topic, startEdit = false) => (
      <MessageEditingProvider scopeKey={activeTopic.id}>
        <StartEditingOnMount enabled={startEdit} message={message} parts={parts} />
        <ChatComposer topic={activeTopic} onSend={onSend} />
      </MessageEditingProvider>
    )

    const view = render(renderScoped(topic, false))
    expect(mocks.surfaceProps?.text).toBe('pre-edit draft A')

    // Start editing message-1 in topic A and modify the text.
    view.rerender(renderScoped(topic, true))
    await waitFor(() => expect(mocks.surfaceProps?.editingState?.messageId).toBe('message-1'))
    expect(mocks.surfaceProps?.text).toBe('old sent prompt')
    view.rerender(renderScoped(topic, false))
    act(() => mocks.surfaceProps?.onTextChange('half-edited prompt'))
    await waitFor(() => expect(mocks.surfaceProps?.text).toBe('half-edited prompt'))

    // Switch A -> B in place: topic B shows its own draft, topic A's normal draft cache stays unpolluted.
    view.rerender(renderScoped(topicTwo, false))
    expect(mocks.surfaceProps?.editingState).toBeUndefined()
    expect(mocks.surfaceProps?.text).toBe('draft B')
    expect(drafts.get('chat.composer_draft.topic-1')).toMatchObject({ text: 'pre-edit draft A' })

    // Return B -> A in place: active edit mode and unsent edit draft are restored.
    view.rerender(renderScoped(topic, false))
    await waitFor(() => expect(mocks.surfaceProps?.editingState?.messageId).toBe('message-1'))
    expect(mocks.surfaceProps?.text).toBe('half-edited prompt')

    // Cancelling edit restores pre-edit draft A so sending creates a new turn instead of forking.
    act(() => {
      mocks.surfaceProps?.editingState?.onCancel()
    })
    await waitFor(() => expect(mocks.surfaceProps?.editingState).toBeUndefined())
    expect(mocks.surfaceProps?.text).toBe('pre-edit draft A')

    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text: 'pre-edit draft A', tokens: [] })
    })
    expect(onSend).toHaveBeenCalledWith('pre-edit draft A', expect.anything())
    expect(forkAndResend).not.toHaveBeenCalled()
  })

  describe('Codex provider sign-in', () => {
    const codexModel = {
      ...model,
      id: 'openai-codex::gpt-6-2-sol',
      providerId: 'openai-codex',
      apiModelId: 'gpt-6.2-sol',
      name: 'GPT-6.2 Sol'
    } satisfies Model
    const codexProvider = {
      id: codexModel.providerId,
      name: 'OpenAI Codex',
      authType: 'api-key',
      isEnabled: true,
      reportsActualCost: false,
      apiKeys: [],
      settings: {}
    } satisfies Provider
    const entryText = en['error.chat.provider_sign_in_required'].replace('{{provider}}', codexProvider.name)
    const disabledTextFor = (name: string) => en['error.chat.provider_disabled'].replace('{{provider}}', name)
    const actionLabel = en['code.open_provider_settings']
    const localModel = {
      ...model,
      id: 'local::gpt-4o-mini',
      providerId: 'local',
      apiModelId: 'gpt-4o-mini',
      name: 'GPT-4o mini'
    } satisfies Model
    const otherLocalModel = { ...localModel, id: 'local::gpt-4o', apiModelId: 'gpt-4o', name: 'GPT-4o' } satisfies Model

    // mock 的「select models 1 and 2」写死了 model/modelB（:485），改用最新的 ModelSelector props 直接选。
    function chooseModels(models: Model[]) {
      act(() => {
        mocks.modelSelectorProps.at(-1).onSelect(models)
      })
    }
    const expectSelectorCount = (count: string) =>
      waitFor(() => expect(screen.getByTestId('model-selector')).toHaveAttribute('data-value-count', count))
    async function submitHello(user: ReturnType<typeof userEvent.setup>, container: HTMLElement) {
      const editor = await focusDraftEditor(user, container)
      await user.keyboard('H')
      expect(editor).toHaveTextContent('H')
      await user.keyboard('{Enter}')
      return editor
    }

    beforeEach(async ({ onTestFinished }) => {
      const createRange = document.createRange.bind(document)
      const rangeSpy = vi.spyOn(document, 'createRange').mockImplementation(() => {
        const range = createRange()
        range.getBoundingClientRect = () => new DOMRect()
        range.getClientRects = () => [] as unknown as DOMRectList
        return range
      })
      onTestFinished(() => rangeSpy.mockRestore())
      mocks.realSurface = (await vi.importActual<typeof ComposerSurfaceModule>('../../ComposerSurface')).default
    })

    function renderDockedComposer(binding: Model, providers: Provider[]) {
      mocks.assistant = { ...mocks.assistant, modelId: binding.id }
      mocks.model = binding
      const onSend = vi.fn().mockResolvedValue(true)
      const { container } = render(
        <QuickPanelProvider>
          <ChatPlacementComposer placement="docked" topic={topic} onSend={onSend} resolvedProviders={providers} />
        </QuickPanelProvider>
      )
      return { container, onSend }
    }

    it.each([
      { authType: 'api-key', isEnabled: true, expectedText: entryText },
      { authType: 'api-key', isEnabled: false, expectedText: disabledTextFor(codexProvider.name) }
    ] as const)(
      'opens provider settings before sending with $authType auth and enabled=$isEnabled',
      async ({ authType, isEnabled, expectedText }) => {
        const user = userEvent.setup()
        const { onSend } = renderDockedComposer(codexModel, [{ ...codexProvider, authType, isEnabled }])

        expect(screen.getByText(expectedText)).toBeVisible()
        await user.click(screen.getByRole('button', { name: actionLabel }))
        expect(ipcRequestMock).toHaveBeenCalledWith('navigation.open_route_in_main', {
          path: '/settings/provider?id=openai-codex'
        })
        expect(onSend).not.toHaveBeenCalled()
      }
    )

    it('shows the disabled-provider notice instead of the sign-in prompt when Codex is disabled with OAuth', () => {
      renderDockedComposer(codexModel, [{ ...codexProvider, authType: 'oauth', isEnabled: false }])

      expect(screen.queryByText(entryText)).not.toBeInTheDocument()
      expect(screen.getByText(disabledTextFor(codexProvider.name))).toBeVisible()
    })

    it.each([
      { authType: 'api-key', isEnabled: true, showEntry: true },
      { authType: 'oauth', isEnabled: true, showEntry: false }
    ] as const)(
      'sends once and clears the draft with $authType auth and enabled=$isEnabled',
      async ({ authType, isEnabled, showEntry }) => {
        const user = userEvent.setup()
        const { container, onSend } = renderDockedComposer(codexModel, [{ ...codexProvider, authType, isEnabled }])
        const pendingSend = createDeferred<boolean>()
        onSend.mockReturnValue(pendingSend.promise)
        if (showEntry) {
          expect(screen.getByText(entryText)).toBeVisible()
        } else {
          expect(screen.queryByText(entryText)).not.toBeInTheDocument()
          expect(screen.queryByRole('button', { name: actionLabel })).not.toBeInTheDocument()
        }

        const editor = await focusDraftEditor(user, container)
        await user.keyboard('H')
        expect(editor).toHaveTextContent('H')
        await user.keyboard('{Enter}')

        await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1))
        if (showEntry) {
          expect(screen.getByText(entryText)).toBeVisible()
        }
        expect(onSend).toHaveBeenCalledWith(
          'H',
          expect.objectContaining({
            userMessageParts: [{ type: 'text', text: 'H' }],
            mentionedModels: [codexModel.id]
          })
        )

        await act(async () => pendingSend.resolve(true))
        await waitFor(() => expect(editor).not.toHaveTextContent(/\S/))
        expect(onSend).toHaveBeenCalledTimes(1)
      }
    )

    it('does not show the entry for another provider', () => {
      const deepseekModel = {
        ...model,
        id: 'deepseek::deepseek-flash',
        providerId: 'deepseek',
        apiModelId: 'deepseek-flash',
        name: 'DeepSeek Flash'
      } satisfies Model
      renderDockedComposer(deepseekModel, [codexProvider, { ...codexProvider, id: 'deepseek', name: 'DeepSeek' }])

      expect(screen.queryByRole('button', { name: actionLabel })).not.toBeInTheDocument()
    })

    it('does not show the entry while the Codex provider row is unknown', () => {
      const { container } = renderDockedComposer(codexModel, [])

      expect(container.querySelector('[data-ui~="part:composer-input"]')).toBeVisible()
      expect(screen.queryByRole('button', { name: actionLabel })).not.toBeInTheDocument()
    })

    it.each([
      { authType: 'api-key', showEntry: true },
      { authType: 'oauth', showEntry: false }
    ] as const)(
      'shows the entry before sending when the multi-selection includes Codex with $authType auth',
      async ({ authType, showEntry }) => {
        const user = userEvent.setup()
        const { onSend } = renderDockedComposer(codexModel, [{ ...codexProvider, authType }])

        await user.click(screen.getByRole('button', { name: 'toggle model multi select' }))
        chooseModels([codexModel, localModel])
        await expectSelectorCount('2')

        if (showEntry) {
          expect(screen.getByText(entryText)).toBeVisible()
          await user.click(screen.getByRole('button', { name: actionLabel }))
          expect(ipcRequestMock).toHaveBeenCalledWith('navigation.open_route_in_main', {
            path: '/settings/provider?id=openai-codex'
          })
        } else {
          expect(screen.queryByText(entryText)).not.toBeInTheDocument()
          expect(screen.queryByRole('button', { name: actionLabel })).not.toBeInTheDocument()
        }
        expect(onSend).not.toHaveBeenCalled()
      }
    )

    it('sends to every selected model while the Codex sign-in entry is shown', async () => {
      const user = userEvent.setup()
      const { container, onSend } = renderDockedComposer(codexModel, [codexProvider])
      const pendingSend = createDeferred<boolean>()
      onSend.mockReturnValue(pendingSend.promise)

      await user.click(screen.getByRole('button', { name: 'toggle model multi select' }))
      chooseModels([codexModel, localModel])
      await expectSelectorCount('2')

      expect(screen.getByText(entryText)).toBeVisible()
      const editor = await submitHello(user, container)

      await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1))
      expect(onSend).toHaveBeenCalledWith(
        'H',
        expect.objectContaining({
          userMessageParts: [{ type: 'text', text: 'H' }],
          mentionedModels: [codexModel.id, localModel.id]
        })
      )
      expect(screen.getByText(entryText)).toBeVisible()

      await act(async () => pendingSend.resolve(true))
      await waitFor(() => expect(editor).not.toHaveTextContent(/\S/))
      expect(onSend).toHaveBeenCalledTimes(1)
    })

    it('does not show the entry when the multi-selection has no Codex model', async () => {
      const user = userEvent.setup()
      const { container, onSend } = renderDockedComposer(codexModel, [codexProvider])

      await user.click(screen.getByRole('button', { name: 'toggle model multi select' }))
      chooseModels([localModel, otherLocalModel])
      await expectSelectorCount('2')

      expect(screen.queryByText(entryText)).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: actionLabel })).not.toBeInTheDocument()
      await submitHello(user, container)

      await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1))
      expect(onSend).toHaveBeenCalledWith(
        'H',
        expect.objectContaining({ mentionedModels: [localModel.id, otherLocalModel.id] })
      )
      expect(screen.queryByText(entryText)).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: actionLabel })).not.toBeInTheDocument()
    })

    it('keeps the entry in sync with the submitted set across single/multi toggles', async () => {
      const user = userEvent.setup()
      renderDockedComposer(codexModel, [codexProvider])
      const toggleMultiSelect = () => user.click(screen.getByRole('button', { name: 'toggle model multi select' }))
      const expectEntryShown = () => expect(screen.getByText(entryText)).toBeVisible()
      const expectEntryHidden = () => {
        expect(screen.queryByText(entryText)).not.toBeInTheDocument()
        expect(screen.queryByRole('button', { name: actionLabel })).not.toBeInTheDocument()
      }

      // Single-select [codex].
      await expectSelectorCount('1')
      expectEntryShown()
      // Enabling multi-select keeps the value.
      await toggleMultiSelect()
      await expectSelectorCount('1')
      expectEntryShown()
      // [codex, local]
      chooseModels([codexModel, localModel])
      await expectSelectorCount('2')
      expectEntryShown()
      // Disabling multi-select collapses to [codex].
      await toggleMultiSelect()
      await expectSelectorCount('1')
      expectEntryShown()
      await toggleMultiSelect()
      await expectSelectorCount('1')
      expectEntryShown()
      // [local]
      chooseModels([localModel])
      await expectSelectorCount('1')
      expectEntryHidden()
      // [local, codex]
      chooseModels([localModel, codexModel])
      await expectSelectorCount('2')
      expectEntryShown()
      // Disabling multi-select collapses to [local].
      await toggleMultiSelect()
      await expectSelectorCount('1')
      expectEntryHidden()
    })

    it('shows the entry when Codex joins a multi-selection owned by a non-Codex model', async () => {
      const user = userEvent.setup()
      const { container, onSend } = renderDockedComposer(localModel, [codexProvider])

      await expectSelectorCount('1')
      expect(screen.queryByText(entryText)).not.toBeInTheDocument()

      await user.click(screen.getByRole('button', { name: 'toggle model multi select' }))
      chooseModels([localModel, codexModel])
      await expectSelectorCount('2')

      expect(screen.getByText(entryText)).toBeVisible()
      await submitHello(user, container)

      await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1))
      expect(onSend).toHaveBeenCalledWith(
        'H',
        expect.objectContaining({ mentionedModels: [localModel.id, codexModel.id] })
      )
      expect(screen.getByText(entryText)).toBeVisible()
    })

    it('blocks sending and prompts to re-enable or switch models when the selected provider is disabled (#29970)', async () => {
      const user = userEvent.setup()
      const aimockModel = {
        ...model,
        id: 'aimock::gpt-4o-mini',
        providerId: 'aimock',
        apiModelId: 'gpt-4o-mini',
        name: 'gpt-4o-mini'
      } satisfies Model
      const aimockProvider = {
        id: 'aimock',
        name: 'aimock (local mock)',
        authType: 'api-key',
        isEnabled: false,
        reportsActualCost: false,
        apiKeys: [],
        settings: {}
      } satisfies Provider
      const enabledLocalProvider = {
        id: localModel.providerId,
        name: 'Local',
        authType: 'api-key',
        isEnabled: true,
        reportsActualCost: false,
        apiKeys: [],
        settings: {}
      } satisfies Provider

      mocks.assistant = { ...mocks.assistant, modelId: aimockModel.id }
      mocks.model = aimockModel
      const onSend = vi.fn().mockResolvedValue(true)
      const { container, rerender } = render(
        <QuickPanelProvider>
          <ChatPlacementComposer
            placement="docked"
            topic={topic}
            onSend={onSend}
            resolvedProviders={[aimockProvider, enabledLocalProvider]}
          />
        </QuickPanelProvider>
      )

      const noticeText = disabledTextFor(aimockProvider.name)
      expect(screen.getByText(noticeText)).toBeVisible()

      await user.click(screen.getByRole('button', { name: actionLabel }))
      expect(ipcRequestMock).toHaveBeenCalledWith('navigation.open_route_in_main', {
        path: '/settings/provider?id=aimock'
      })

      const editor = await submitHello(user, container)
      expect(onSend).not.toHaveBeenCalled()
      expect(editor).toHaveTextContent('H')

      // Switching to an enabled provider's model clears the notice and restores sending.
      chooseModels([localModel])
      await waitFor(() => expect(screen.queryByText(noticeText)).not.toBeInTheDocument())
      act(() => editor.focus())
      await user.keyboard('{Enter}')
      await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1))
      expect(onSend).toHaveBeenCalledWith('H', expect.objectContaining({ mentionedModels: [localModel.id] }))

      // Re-enabling the disabled provider also clears the notice and restores sending.
      chooseModels([aimockModel])
      await waitFor(() => expect(screen.getByText(noticeText)).toBeVisible())
      rerender(
        <QuickPanelProvider>
          <ChatPlacementComposer
            placement="docked"
            topic={topic}
            onSend={onSend}
            resolvedProviders={[{ ...aimockProvider, isEnabled: true }, enabledLocalProvider]}
          />
        </QuickPanelProvider>
      )
      await waitFor(() => expect(screen.queryByText(noticeText)).not.toBeInTheDocument())
      act(() => editor.focus())
      await user.keyboard('H')
      await user.keyboard('{Enter}')
      await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2))
      expect(onSend).toHaveBeenLastCalledWith('H', expect.objectContaining({ mentionedModels: [aimockModel.id] }))
    })

    it('uses inherited-edit guidance when editing a user message with locked disabled models (#29970)', async () => {
      const aimockModel = {
        ...model,
        id: 'aimock::gpt-4o-mini',
        providerId: 'aimock',
        apiModelId: 'gpt-4o-mini',
        name: 'gpt-4o-mini'
      } satisfies Model
      const aimockProvider = {
        id: 'aimock',
        name: 'aimock (local mock)',
        authType: 'api-key',
        isEnabled: false,
        reportsActualCost: false,
        apiKeys: [],
        settings: {}
      } satisfies Provider
      const enabledLocalProvider = {
        id: localModel.providerId,
        name: 'Local',
        authType: 'api-key',
        isEnabled: true,
        reportsActualCost: false,
        apiKeys: [],
        settings: {}
      } satisfies Provider

      mocks.assistant = { ...mocks.assistant, modelId: localModel.id }
      mocks.model = localModel
      const userMessage = {
        id: 'u-edit-1',
        topicId: topic.id,
        role: 'user',
        parts: [{ type: 'text', text: 'Original prompt' }],
        status: 'success'
      } as never

      render(
        <QuickPanelProvider>
          <MessageEditingProvider>
            <StartEditingWithLockedModelsOnMount
              message={userMessage}
              parts={[{ type: 'text', text: 'Original prompt' }]}
              lockedMentionedModels={[aimockModel, localModel]}
            />
            <ChatPlacementComposer
              placement="docked"
              topic={topic}
              onSend={vi.fn().mockResolvedValue(true)}
              resolvedProviders={[aimockProvider, enabledLocalProvider]}
            />
          </MessageEditingProvider>
        </QuickPanelProvider>
      )

      const lockedNotice = en['error.chat.provider_disabled_locked'].replace('{{provider}}', aimockProvider.name)
      await waitFor(() => expect(screen.getByText(lockedNotice)).toBeVisible())
    })

    it('explains which provider blocked a queued follow-up when steering pauses the queue (#29970)', async () => {
      const user = userEvent.setup()
      const aimockModel = {
        ...model,
        id: 'aimock::gpt-4o-mini',
        providerId: 'aimock',
        apiModelId: 'gpt-4o-mini',
        name: 'gpt-4o-mini'
      } satisfies Model
      const aimockProvider = {
        id: 'aimock',
        name: 'aimock (local mock)',
        authType: 'api-key',
        isEnabled: true,
        reportsActualCost: false,
        apiKeys: [],
        settings: {}
      } satisfies Provider
      const enabledLocalProvider = {
        id: localModel.providerId,
        name: 'Local',
        authType: 'api-key',
        isEnabled: true,
        reportsActualCost: false,
        apiKeys: [],
        settings: {}
      } satisfies Provider

      mocks.assistant = { ...mocks.assistant, modelId: aimockModel.id }
      mocks.model = aimockModel
      mocks.modelsRecords = [aimockModel, localModel]
      mocks.topicPending = true
      const onSend = vi.fn().mockResolvedValue(true)
      wireFollowupQueueToChatSend(onSend)
      const { container, rerender } = render(
        <QuickPanelProvider>
          <ChatPlacementComposer
            placement="docked"
            topic={topic}
            onSend={onSend}
            resolvedProviders={[aimockProvider, enabledLocalProvider]}
          />
        </QuickPanelProvider>
      )

      // Queue a follow-up targeting provider A while A is enabled.
      const editor = await submitHello(user, container)
      expect(editor).toBeInTheDocument()
      await screen.findByRole('button', { name: 'chat.input.followup_queue.title' })

      // Switch composer to enabled provider B and disable provider A.
      chooseModels([localModel])
      rerender(
        <QuickPanelProvider>
          <ChatPlacementComposer
            placement="docked"
            topic={topic}
            onSend={onSend}
            resolvedProviders={[{ ...aimockProvider, isEnabled: false }, enabledLocalProvider]}
          />
        </QuickPanelProvider>
      )

      // Expand the follow-up dock and click steer: pauses and explains that provider A is disabled.
      await user.click(screen.getByRole('button', { name: 'chat.input.followup_queue.title' }))
      await user.click(screen.getByRole('button', { name: 'chat.input.followup_queue.steer' }))

      expect(await screen.findByRole('button', { name: 'chat.input.followup_queue.resume' })).toBeVisible()
      expect(toast.error).toHaveBeenCalledWith(disabledTextFor(aimockProvider.name))
    })
  })

  it('renders a standalone compact speed control beside the composer model trigger', () => {
    mocks.model = {
      ...model,
      capabilities: ['reasoning'],
      reasoning: {
        controls: [{ kind: 'effort', values: ['low', 'high'] }],
        selectableEfforts: ['low', 'high']
      }
    }
    mocks.assistant = {
      ...mocks.assistant,
      settings: { ...mocks.assistant.settings, reasoning_effort: 'high' }
    }

    render(<ChatComposer topic={topic} onSend={vi.fn()} useMentionedModelSelector />)

    expect(screen.getByTestId('selected-models-trigger')).not.toHaveAttribute('data-status-label')
    expect(screen.getByTestId('chat-speed-control')).toBeInTheDocument()
    expect(mocks.speedControlProps).toMatchObject({
      reasoningEffort: 'high',
      compact: true
    })
  })

  it('clears selected knowledge bases when profile prefill replaces an ordinary draft', async () => {
    const kb = { id: 'kb-prefill', name: 'Prefill KB' } as KnowledgeBase
    const kbToken: ComposerSerializedToken = {
      id: `knowledge:${kb.id}`,
      kind: 'knowledge',
      label: kb.name,
      index: 0,
      textOffset: 0
    }
    mocks.knowledgeBases = [kb]
    MockCacheUtils.setInitialState({
      memory: [
        [
          'chat.composer_draft.topic-1',
          {
            text: 'old draft',
            tokens: [kbToken],
            files: [],
            knowledgeBaseIds: [kb.id],
            mentionedModelIds: [],
            modelMultiSelectMode: false
          }
        ]
      ]
    })

    render(<ChatComposer topic={topic} onSend={vi.fn()} />)
    await waitFor(() => expect(mocks.selectedKnowledgeBases).toEqual([kb]))

    vi.mocked(popup.confirm).mockClear().mockResolvedValueOnce(true)
    await act(async () => {
      mocks.eventListeners.get('PREFILL_COMPOSER')?.({ topicId: topic.id, text: 'prefilled prompt' })
    })

    expect(mocks.surfaceProps?.text).toBe('prefilled prompt')
    expect(mocks.selectedKnowledgeBases).toEqual([])
    expect(cacheService.get('chat.composer_draft.topic-1')).toMatchObject({
      text: 'prefilled prompt',
      tokens: [],
      knowledgeBaseIds: []
    })
  })

  it('preserves destination knowledge bases when switching topics in place out of history preview', async () => {
    const kb2 = { id: 'kb-2', name: 'KB Two' } as KnowledgeBase
    const kb2Token: ComposerSerializedToken = {
      id: `knowledge:${kb2.id}`,
      kind: 'knowledge',
      label: kb2.name,
      index: 0,
      textOffset: 0
    }
    mocks.knowledgeBases = [kb2]
    mocks.knowledgeBasesLoading = false
    seedInputHistory(['recalled prompt'])
    MockCacheUtils.setInitialState({
      memory: [
        [
          'chat.composer_draft.topic-2',
          {
            text: 'topic two draft',
            tokens: [kb2Token],
            files: [],
            knowledgeBaseIds: [kb2.id],
            mentionedModelIds: [],
            modelMultiSelectMode: false
          }
        ]
      ]
    })

    const topicTwo = { ...topic, id: 'topic-2' }
    const view = render(<ChatComposer topic={topic} onSend={vi.fn()} />)
    act(() => {
      mocks.surfaceProps?.onInputHistoryNavigate?.('up')
    })
    expect(mocks.surfaceProps?.text).toBe('recalled prompt')

    view.rerender(<ChatComposer topic={topicTwo} onSend={vi.fn()} />)

    await waitFor(() => expect(mocks.selectedKnowledgeBases).toEqual([kb2]))
    expect(mocks.surfaceProps?.text).toBe('topic two draft')
    expect(cacheService.get('chat.composer_draft.topic-2')).toMatchObject({
      text: 'topic two draft',
      knowledgeBaseIds: [kb2.id]
    })
  })

  it('preserves identical saved mentionedModelIds when switching topics in place', async () => {
    MockCacheUtils.setInitialState({
      memory: [
        [
          'chat.composer_draft.topic-1',
          {
            text: 'draft one',
            tokens: [],
            files: [],
            knowledgeBaseIds: [],
            mentionedModelIds: [modelB.id],
            modelMultiSelectMode: false
          }
        ],
        [
          'chat.composer_draft.topic-2',
          {
            text: 'draft two',
            tokens: [],
            files: [],
            knowledgeBaseIds: [],
            mentionedModelIds: [modelB.id],
            modelMultiSelectMode: false
          }
        ]
      ]
    })

    const topicTwo = { ...topic, id: 'topic-2' }
    const view = render(<ChatHomeComposer topic={topic} onSend={vi.fn()} />)
    await waitFor(() => expect(screen.getByTestId('composer-send-accessory')).toHaveTextContent('Model B'))

    view.rerender(<ChatHomeComposer topic={topicTwo} onSend={vi.fn()} />)
    await waitFor(() => expect(mocks.surfaceProps?.text).toBe('draft two'))
    await waitFor(() => expect(screen.getByTestId('composer-send-accessory')).toHaveTextContent('Model B'))
  })

  it('exits input history when editing a recalled entry inside a message edit after a peer ordinary update', async () => {
    seedInputHistory(['history line'])
    const message = { id: 'edit-peer', role: 'user', topicId: topic.id, createdAt: '2026-01-01', status: 'success' }
    render(
      <MessageEditingProvider>
        <StartEditingButton message={message} parts={[{ type: 'text', text: 'original edit' }]} />
        <ChatComposer topic={topic} onSend={vi.fn()} />
      </MessageEditingProvider>
    )
    act(() => mocks.surfaceProps?.onTextChange('ordinary one'))
    fireEvent.click(screen.getByRole('button', { name: 'start editing' }))
    expect(mocks.surfaceProps?.text).toBe('original edit')

    // Peer tab updates the ordinary draft while message edit is active.
    act(() => {
      composerDraftService.write('chat.composer_draft.topic-1', {
        text: 'peer ordinary update',
        tokens: [],
        files: [],
        knowledgeBaseIds: [],
        mentionedModelIds: [],
        modelMultiSelectMode: false
      })
    })

    act(() => {
      mocks.surfaceProps?.onInputHistoryNavigate?.('up')
    })
    expect(mocks.surfaceProps?.text).toBe('history line')

    act(() => {
      mocks.surfaceProps?.onTextChange('history line edited')
    })
    expect(mocks.surfaceProps?.text).toBe('history line edited')

    // History mode must have exited so ArrowDown does not discard the edit.
    let navigated = true
    act(() => {
      navigated = mocks.surfaceProps?.onInputHistoryNavigate?.('down') ?? false
    })
    expect(navigated).toBe(false)
    expect(mocks.surfaceProps?.text).toBe('history line edited')
  })

  it('keeps an in-flight generated image during history preview typing and preserves undo on ordinary image append', async () => {
    mocks.model = { ...model, capabilities: [MODEL_CAPABILITY.IMAGE_RECOGNITION] }
    seedInputHistory(['history item'])
    render(<ChatComposer topic={topic} onSend={vi.fn()} />)
    await waitFor(() => expect(mocks.eventListeners.has('ADD_CHAT_COMPOSER_IMAGE_REFERENCE')).toBe(true))

    // Ordinary-mode image append should not reset ProseMirror undo history.
    mocks.replaceDraft.mockClear()
    const addOrdinaryReference = mocks.eventListeners.get('ADD_CHAT_COMPOSER_IMAGE_REFERENCE')! as (
      payload: unknown
    ) => Promise<void>
    await act(async () => {
      await addOrdinaryReference({
        topicId: topic.id,
        url: 'data:image/png;base64,AAAA',
        name: 'ordinary.png'
      })
    })
    expect(mocks.files).toMatchObject([{ origin_name: 'ordinary.png' }])
    expect(mocks.replaceDraft).toHaveBeenLastCalledWith(expect.anything(), { emitUpdate: false, resetHistory: false })

    // History-preview in-flight image read should survive typing inside the preview.
    const read = createDeferred<{ content: Uint8Array; mime: string }>()
    const prevImpl = ipcRequestMock.getMockImplementation()
    ipcRequestMock.mockImplementation((route: string, input: unknown) =>
      route === 'file.read' ? read.promise : prevImpl?.(route, input)
    )
    act(() => {
      expect(mocks.surfaceProps?.onInputHistoryNavigate?.('up')).toBe(true)
    })
    expect(mocks.surfaceProps?.text).toBe('history item')
    const addReference = mocks.eventListeners.get('ADD_CHAT_COMPOSER_IMAGE_REFERENCE')! as (
      payload: unknown
    ) => Promise<void>
    let pending!: Promise<void>
    act(() => {
      pending = addReference({
        topicId: topic.id,
        url: 'file:///tmp/preview.png',
        name: 'preview.png'
      })
    })
    // Simulate typing in a peer-diverged history preview before the file read completes.
    act(() => {
      composerDraftService.write('chat.composer_draft.topic-1', {
        text: 'peer change',
        tokens: [],
        files: [],
        knowledgeBaseIds: [],
        mentionedModelIds: [],
        modelMultiSelectMode: false
      })
    })
    expect(cacheService.get('chat.composer_draft.topic-1')?.text).toBe('peer change')
    act(() => {
      mocks.surfaceProps?.onTextChange('history item + typed')
    })
    expect(mocks.surfaceProps?.text).toBe('history item + typed')
    expect(cacheService.get('chat.composer_draft.topic-1')?.text).toBe('peer change')
    await act(async () => {
      read.resolve({ content: new Uint8Array([137, 80, 78, 71]), mime: 'image/png' })
      await pending
    })
    expect(toast.error).not.toHaveBeenCalled()
    expect(ipcRequestMock).toHaveBeenCalledWith('file.read', expect.anything())
    expect(mocks.files).toEqual([expect.objectContaining({ origin_name: 'preview.png' })])
  })

  it('keeps modelMultiSelectMode ON/OFF consistent between originating and reopened views', async () => {
    const view = render(<ChatHomeComposer topic={topic} onSend={vi.fn()} />)
    await waitFor(() => expect(screen.getByTestId('model-selector')).toHaveAttribute('data-value-count', '1'))
    act(() => mocks.surfaceProps?.onTextChange('hello'))

    fireEvent.click(screen.getByText('toggle model multi select'))
    expect(screen.getByTestId('model-selector')).toHaveAttribute('data-multi-select-mode', 'true')
    expect(screen.getByTestId('model-selector')).toHaveAttribute('data-value-count', '1')
    expect(mocks.surfaceProps?.sendDisabled).toBe(false)
    view.unmount()

    const reopened = render(<ChatHomeComposer topic={topic} onSend={vi.fn()} />)
    await waitFor(() => expect(screen.getByTestId('model-selector')).toHaveAttribute('data-multi-select-mode', 'true'))
    expect(screen.getByTestId('model-selector')).toHaveAttribute('data-value-count', '1')
    expect(mocks.surfaceProps?.sendDisabled).toBe(false)

    fireEvent.click(screen.getByText('clear model selection'))
    expect(screen.getByTestId('model-selector')).toHaveAttribute('data-value-count', '0')
    expect(mocks.surfaceProps?.sendDisabled).toBe(true)
    fireEvent.click(screen.getByText('toggle model multi select'))
    expect(screen.getByTestId('model-selector')).toHaveAttribute('data-multi-select-mode', 'false')
    expect(screen.getByTestId('model-selector')).toHaveAttribute('data-value-count', '1')
    expect(mocks.surfaceProps?.sendDisabled).toBe(false)
    reopened.unmount()
  })

  it('preserves unsent message edit draft and edit mode across topic remounts and restores original draft on cancel', async () => {
    const forkAndResend = vi.fn().mockResolvedValue(undefined)
    mocks.chatWrite = { pause: vi.fn(), editMessage: vi.fn(), resend: vi.fn(), forkAndResend }
    mocks.getDraft.mockImplementation((props?: ComposerSurfaceProps) => ({
      text: props?.text ?? '',
      tokens: props?.draftTokens ?? []
    }))
    const drafts = new Map<string, any>([
      [
        'chat.composer_draft.topic-1',
        {
          text: 'regular draft 1',
          tokens: [],
          files: [],
          knowledgeBaseIds: [],
          mentionedModelIds: [],
          modelMultiSelectMode: false
        }
      ],
      [
        'chat.composer_draft.topic-2',
        {
          text: 'topic 2 draft',
          tokens: [],
          files: [],
          knowledgeBaseIds: [],
          mentionedModelIds: [],
          modelMultiSelectMode: false
        }
      ]
    ])
    vi.mocked(cacheService.get).mockImplementation((key: string) => drafts.get(key))
    vi.mocked(cacheService.set).mockImplementation((key: string, value: any) => {
      drafts.set(key, value)
    })

    const message = {
      id: 'message-1',
      role: 'user',
      topicId: topic.id,
      createdAt: '2026-01-01T00:00:00.000Z',
      status: 'success'
    } as const
    const topicTwo = { ...topic, id: 'topic-2' }
    const onSend = vi.fn().mockResolvedValue(undefined)

    const firstView = render(
      <MessageEditingProvider scopeKey={topic.id}>
        <StartEditingOnMount message={message as any} parts={[{ type: 'text', text: 'Hello' }] as any} />
        <ChatComposer topic={topic} onSend={onSend} />
      </MessageEditingProvider>
    )

    await waitFor(() => expect(mocks.surfaceProps?.editingState?.messageId).toBe('message-1'))
    expect(mocks.surfaceProps?.text).toBe('Hello')

    act(() => {
      mocks.surfaceProps?.onTextChange('Unsent edit draft 123')
    })
    await waitFor(() => expect(mocks.surfaceProps?.text).toBe('Unsent edit draft 123'))

    firstView.unmount()
    mocks.files = undefined
    mocks.selectedKnowledgeBases = undefined

    expect(drafts.get('chat.composer_draft.topic-1')).toMatchObject({ text: 'regular draft 1' })

    const secondView = render(
      <MessageEditingProvider scopeKey={topicTwo.id}>
        <ChatComposer topic={topicTwo} onSend={onSend} />
      </MessageEditingProvider>
    )

    await waitFor(() => expect(mocks.surfaceProps?.text).toBe('topic 2 draft'))
    expect(mocks.surfaceProps?.editingState).toBeUndefined()

    secondView.unmount()

    const returnedView = render(
      <MessageEditingProvider scopeKey={topic.id}>
        <ChatComposer topic={topic} onSend={onSend} />
      </MessageEditingProvider>
    )

    await waitFor(() => expect(mocks.surfaceProps?.editingState?.messageId).toBe('message-1'))
    expect(mocks.surfaceProps?.text).toBe('Unsent edit draft 123')

    act(() => {
      mocks.surfaceProps?.editingState?.onCancel()
    })

    await waitFor(() => expect(mocks.surfaceProps?.editingState).toBeUndefined())
    expect(mocks.surfaceProps?.text).toBe('regular draft 1')

    returnedView.unmount()

    render(
      <MessageEditingProvider scopeKey={topic.id}>
        <ChatComposer topic={topic} onSend={onSend} />
      </MessageEditingProvider>
    )

    await waitFor(() => expect(mocks.surfaceProps?.text).toBe('regular draft 1'))
    expect(mocks.surfaceProps?.editingState).toBeUndefined()
  })

  it('restores unsent edit draft and allows resending with preserved file metadata after returning to the topic', async () => {
    const forkAndResend = vi.fn().mockResolvedValue(undefined)
    mocks.chatWrite = { pause: vi.fn(), editMessage: vi.fn(), resend: vi.fn(), forkAndResend }
    mocks.getDraft.mockImplementation((props?: ComposerSurfaceProps) => ({
      text: props?.text ?? '',
      tokens: props?.draftTokens ?? []
    }))
    const message = {
      id: 'message-1',
      role: 'user',
      topicId: topic.id,
      createdAt: '2026-01-01T00:00:00.000Z',
      status: 'success'
    } as const
    const filePart = {
      type: 'file',
      url: 'file:///stored/report.pdf',
      mediaType: 'application/pdf',
      filename: 'report.pdf',
      providerMetadata: {
        cherry: {
          fileEntryId: 'entry-1',
          fileTokenSourceId: 'source-1'
        }
      }
    } as const

    const firstView = render(
      <MessageEditingProvider scopeKey={topic.id}>
        <StartEditingOnMount message={message as any} parts={[{ type: 'text', text: 'old text' }, filePart] as any} />
        <ChatComposer topic={topic} onSend={vi.fn()} />
      </MessageEditingProvider>
    )

    await waitFor(() => expect(mocks.surfaceProps?.editingState?.messageId).toBe('message-1'))

    act(() => {
      mocks.surfaceProps?.onTextChange('edited after switch')
    })
    await waitFor(() => expect(mocks.surfaceProps?.text).toBe('edited after switch'))

    firstView.unmount()

    const returnedView = render(
      <MessageEditingProvider scopeKey={topic.id}>
        <ChatComposer topic={topic} onSend={vi.fn()} />
      </MessageEditingProvider>
    )

    await waitFor(() => expect(mocks.surfaceProps?.editingState?.messageId).toBe('message-1'))
    expect(mocks.surfaceProps?.text).toBe('edited after switch')
    const fileTokens = (mocks.surfaceProps?.tokens ?? []).map(serializeComposerToken)
    expect(fileTokens).toHaveLength(1)

    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text: 'edited after switch', tokens: fileTokens })
    })

    expect(forkAndResend).toHaveBeenCalledWith(
      'message-1',
      [
        expect.objectContaining({ type: 'text', text: 'edited after switch' }),
        expect.objectContaining({
          type: 'file',
          url: 'file:///stored/report.pdf',
          providerMetadata: {
            cherry: expect.objectContaining({
              fileEntryId: 'entry-1',
              fileTokenSourceId: 'source-1'
            })
          }
        })
      ],
      expect.any(Object)
    )
    await waitFor(() => expect(mocks.surfaceProps?.editingState).toBeUndefined())

    returnedView.unmount()

    render(
      <MessageEditingProvider scopeKey={topic.id}>
        <ChatComposer topic={topic} onSend={vi.fn()} />
      </MessageEditingProvider>
    )

    expect(mocks.surfaceProps?.editingState).toBeUndefined()
  })

  it('preserves modified assistant reasoning draft across topic remounts', async () => {
    mocks.chatWrite = { pause: vi.fn(), editMessage: vi.fn(), resend: vi.fn(), forkAndResend: vi.fn() }
    mocks.getDraft.mockImplementation((props?: ComposerSurfaceProps) => ({
      text: props?.text ?? '',
      tokens: props?.draftTokens ?? []
    }))
    const assistantMessage = {
      id: 'assistant-msg-1',
      role: 'assistant',
      topicId: topic.id,
      createdAt: '2026-01-01T00:00:00.000Z',
      status: 'success'
    } as const
    const parts = [
      { type: 'reasoning', text: 'original reasoning' },
      { type: 'text', text: 'original reply' }
    ] as const

    const firstView = render(
      <MessageEditingProvider scopeKey={topic.id}>
        <StartEditingOnMount message={assistantMessage as any} parts={parts as any} />
        <ChatComposer topic={topic} onSend={vi.fn()} />
      </MessageEditingProvider>
    )

    await waitFor(() => expect(mocks.surfaceProps?.editingState?.messageId).toBe('assistant-msg-1'))
    expect(mocks.surfaceProps?.editingState?.reasoning?.value).toBe('original reasoning')

    act(() => {
      mocks.surfaceProps?.onTextChange('edited reply')
      mocks.surfaceProps?.editingState?.reasoning?.onChange('edited reasoning')
    })
    await waitFor(() => expect(mocks.surfaceProps?.editingState?.reasoning?.value).toBe('edited reasoning'))

    firstView.unmount()

    render(
      <MessageEditingProvider scopeKey={topic.id}>
        <ChatComposer topic={topic} onSend={vi.fn()} />
      </MessageEditingProvider>
    )

    await waitFor(() => expect(mocks.surfaceProps?.editingState?.messageId).toBe('assistant-msg-1'))
    expect(mocks.surfaceProps?.text).toBe('edited reply')
    expect(mocks.surfaceProps?.editingState?.reasoning?.value).toBe('edited reasoning')
  })

  it('preserves the pre-preview message edit draft and tool state when switching topics during input history preview', async () => {
    seedInputHistory(['previous sent prompt'])
    mocks.chatWrite = { pause: vi.fn(), editMessage: vi.fn(), resend: vi.fn(), forkAndResend: vi.fn() }
    mocks.getDraft.mockImplementation((props?: ComposerSurfaceProps) => ({
      text: props?.text ?? '',
      tokens: props?.draftTokens ?? []
    }))
    const drafts = new Map<string, any>([
      [
        'chat.composer_draft.topic-1',
        {
          text: 'regular draft 1',
          tokens: [],
          files: [],
          knowledgeBaseIds: [],
          mentionedModelIds: [],
          modelMultiSelectMode: false
        }
      ]
    ])
    vi.mocked(cacheService.get).mockImplementation((key: string) => drafts.get(key))
    vi.mocked(cacheService.set).mockImplementation((key: string, value: any) => {
      drafts.set(key, value)
    })

    const message = {
      id: 'message-1',
      role: 'user',
      topicId: topic.id,
      createdAt: '2026-01-01T00:00:00.000Z',
      status: 'success'
    } as const
    const filePart = {
      type: 'file',
      url: 'file:///stored/report.pdf',
      mediaType: 'application/pdf',
      filename: 'report.pdf',
      providerMetadata: {
        cherry: {
          fileEntryId: 'entry-1',
          fileTokenSourceId: 'source-1'
        }
      }
    } as const

    const firstView = render(
      <MessageEditingProvider scopeKey={topic.id}>
        <StartEditingOnMount message={message as any} parts={[{ type: 'text', text: 'Hello' }, filePart] as any} />
        <ChatComposer topic={topic} onSend={vi.fn()} />
      </MessageEditingProvider>
    )

    await waitFor(() => expect(mocks.surfaceProps?.editingState?.messageId).toBe('message-1'))

    act(() => {
      mocks.surfaceProps?.onTextChange('Unsent edit draft 123')
    })
    await waitFor(() => expect(mocks.surfaceProps?.text).toBe('Unsent edit draft 123'))
    expect(mocks.surfaceProps?.filesCount).toBe(1)

    act(() => {
      mocks.surfaceProps?.onInputHistoryNavigate?.('up')
    })
    await waitFor(() => expect(mocks.surfaceProps?.text).toBe('previous sent prompt'))
    expect(mocks.surfaceProps?.isInputHistoryActive).toBe(true)

    firstView.unmount()
    mocks.files = undefined
    mocks.selectedKnowledgeBases = undefined

    expect(drafts.get('chat.composer_draft.topic-1')).toMatchObject({ text: 'regular draft 1' })

    render(
      <MessageEditingProvider scopeKey={topic.id}>
        <ChatComposer topic={topic} onSend={vi.fn()} />
      </MessageEditingProvider>
    )

    await waitFor(() => expect(mocks.surfaceProps?.editingState?.messageId).toBe('message-1'))
    expect(mocks.surfaceProps?.text).toBe('Unsent edit draft 123')
    expect(mocks.surfaceProps?.filesCount).toBe(1)
  })

  it('keeps repeat edit submission disabled and exits edit mode on completion after remounting while a save is pending', async () => {
    const deferredSave = createDeferred<void>()
    const forkAndResend = vi.fn(() => deferredSave.promise)
    mocks.chatWrite = { pause: vi.fn(), editMessage: vi.fn(), resend: vi.fn(), forkAndResend }
    mocks.getDraft.mockImplementation((props?: ComposerSurfaceProps) => ({
      text: props?.text ?? '',
      tokens: props?.draftTokens ?? []
    }))
    const drafts = new Map<string, any>([
      [
        'chat.composer_draft.topic-1',
        {
          text: 'regular draft 1',
          tokens: [],
          files: [],
          knowledgeBaseIds: [],
          mentionedModelIds: [],
          modelMultiSelectMode: false
        }
      ]
    ])
    vi.mocked(cacheService.get).mockImplementation((key: string) => drafts.get(key))
    vi.mocked(cacheService.set).mockImplementation((key: string, value: any) => {
      drafts.set(key, value)
    })

    const message = {
      id: 'message-1',
      role: 'user',
      topicId: topic.id,
      createdAt: '2026-01-01T00:00:00.000Z',
      status: 'success'
    } as const

    const firstView = render(
      <MessageEditingProvider scopeKey={topic.id}>
        <StartEditingOnMount message={message as any} parts={[{ type: 'text', text: 'Hello' }] as any} />
        <ChatComposer topic={topic} onSend={vi.fn()} />
      </MessageEditingProvider>
    )

    await waitFor(() => expect(mocks.surfaceProps?.editingState?.messageId).toBe('message-1'))

    act(() => {
      mocks.surfaceProps?.onTextChange('Edited while saving')
    })
    await waitFor(() => expect(mocks.surfaceProps?.text).toBe('Edited while saving'))

    let firstSubmitPromise: void | Promise<void>
    act(() => {
      firstSubmitPromise = mocks.surfaceProps!.onSendDraft({ text: 'Edited while saving', tokens: [] })
    })
    await waitFor(() => expect(forkAndResend).toHaveBeenCalledTimes(1))

    firstView.unmount()

    render(
      <MessageEditingProvider scopeKey={topic.id}>
        <ChatComposer topic={topic} onSend={vi.fn()} />
      </MessageEditingProvider>
    )

    await waitFor(() => expect(mocks.surfaceProps?.editingState?.messageId).toBe('message-1'))
    expect(mocks.surfaceProps?.sendDisabled).toBe(true)
    expect(mocks.surfaceProps?.editable).toBe(false)

    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({ text: 'Edited while saving', tokens: [] })
    })
    expect(forkAndResend).toHaveBeenCalledTimes(1)

    await act(async () => {
      deferredSave.resolve()
      await firstSubmitPromise
    })

    await waitFor(() => expect(mocks.surfaceProps?.editingState).toBeUndefined())
    expect(mocks.surfaceProps?.text).toBe('regular draft 1')
  })

  it('returns to normal compose mode when the edited message is deleted by clearing topic messages', async () => {
    mocks.chatWrite = { pause: vi.fn(), editMessage: vi.fn(), resend: vi.fn(), forkAndResend: vi.fn() }
    mocks.getDraft.mockImplementation((props?: ComposerSurfaceProps) => ({
      text: props?.text ?? '',
      tokens: props?.draftTokens ?? []
    }))
    const drafts = new Map<string, any>([
      [
        'chat.composer_draft.topic-1',
        {
          text: 'regular draft 1',
          tokens: [],
          files: [],
          knowledgeBaseIds: [],
          mentionedModelIds: [],
          modelMultiSelectMode: false
        }
      ]
    ])
    vi.mocked(cacheService.get).mockImplementation((key: string) => drafts.get(key))
    vi.mocked(cacheService.set).mockImplementation((key: string, value: any) => {
      drafts.set(key, value)
    })

    const message = {
      id: 'message-1',
      role: 'user',
      topicId: topic.id,
      createdAt: '2026-01-01T00:00:00.000Z',
      status: 'success'
    } as const

    const firstView = render(
      <MessageEditingProvider scopeKey={topic.id}>
        <StartEditingOnMount message={message as any} parts={[{ type: 'text', text: 'Hello' }] as any} />
        <ChatComposer topic={topic} onSend={vi.fn()} />
      </MessageEditingProvider>
    )

    await waitFor(() => expect(mocks.surfaceProps?.editingState?.messageId).toBe('message-1'))

    act(() => {
      mocks.surfaceProps?.onTextChange('Unsent edit draft 123')
    })
    await waitFor(() => expect(mocks.surfaceProps?.text).toBe('Unsent edit draft 123'))

    firstView.unmount()

    messageEditingSessionService.invalidateMessages(['message-1'], topic.id)

    render(
      <MessageEditingProvider scopeKey={topic.id}>
        <ChatComposer topic={topic} onSend={vi.fn()} />
      </MessageEditingProvider>
    )

    await waitFor(() => expect(mocks.surfaceProps?.text).toBe('regular draft 1'))
    expect(mocks.surfaceProps?.editingState).toBeUndefined()
  })

  it('preserves a knowledge base selected during message editing across topic switches and sends it on resend', async () => {
    const kb = { id: 'kb-edit-1', name: 'Edit KB', documentCount: 1 } as KnowledgeBase
    mocks.knowledgeBases = [kb]
    mocks.assistant = { ...mocks.assistant, knowledgeBaseIds: ['kb-edit-1'] }
    const forkAndResend = vi.fn().mockResolvedValue(undefined)
    mocks.chatWrite = { pause: vi.fn(), editMessage: vi.fn(), resend: vi.fn(), forkAndResend }
    mocks.getDraft.mockImplementation((props?: ComposerSurfaceProps) => ({
      text: props?.text ?? '',
      tokens: props?.tokens.map(serializeComposerToken) ?? []
    }))
    const drafts = new Map<string, any>([
      [
        'chat.composer_draft.topic-1',
        {
          text: 'regular draft without kb',
          tokens: [],
          files: [],
          knowledgeBaseIds: [],
          mentionedModelIds: [],
          modelMultiSelectMode: false
        }
      ]
    ])
    vi.mocked(cacheService.get).mockImplementation((key: string) => drafts.get(key))
    vi.mocked(cacheService.set).mockImplementation((key: string, value: any) => {
      drafts.set(key, value)
    })

    const topic2 = { ...topic, id: 'topic-2' }
    const message = {
      id: 'message-kb-1',
      role: 'user',
      topicId: topic.id,
      createdAt: '2026-01-01T00:00:00.000Z',
      status: 'success'
    } as const

    const view = render(
      <MessageEditingProvider scopeKey={topic.id}>
        <StartEditingOnMount message={message} parts={[{ type: 'text', text: 'Original' }]} />
        <ChatComposer topic={topic} onSend={vi.fn()} />
      </MessageEditingProvider>
    )

    await waitFor(() => expect(mocks.surfaceProps?.editingState?.messageId).toBe('message-kb-1'))

    // Select a knowledge base during editing (regular draft had none).
    mocks.selectedKnowledgeBases = [kb]
    view.rerender(
      <MessageEditingProvider scopeKey={topic.id}>
        <StartEditingOnMount enabled={false} message={message} parts={[{ type: 'text', text: 'Original' }]} />
        <ChatComposer topic={topic} onSend={vi.fn()} />
      </MessageEditingProvider>
    )
    await waitFor(() =>
      expect(mocks.surfaceProps?.tokens).toEqual([expect.objectContaining({ id: 'knowledge:kb-edit-1' })])
    )

    // Switch in-place to topic-2 (empty draft under the same assistant) and return to topic-1.
    view.rerender(
      <MessageEditingProvider scopeKey={topic2.id}>
        <StartEditingOnMount enabled={false} message={message} parts={[{ type: 'text', text: 'Original' }]} />
        <ChatComposer topic={topic2} onSend={vi.fn()} />
      </MessageEditingProvider>
    )
    await waitFor(() => expect(mocks.surfaceProps?.editingState).toBeUndefined())
    expect(messageEditingSessionService.getSession(topic.id)?.draft?.knowledgeBaseIds).toEqual(['kb-edit-1'])

    view.rerender(
      <MessageEditingProvider scopeKey={topic.id}>
        <StartEditingOnMount enabled={false} message={message} parts={[{ type: 'text', text: 'Original' }]} />
        <ChatComposer topic={topic} onSend={vi.fn()} />
      </MessageEditingProvider>
    )
    await waitFor(() => expect(mocks.surfaceProps?.editingState?.messageId).toBe('message-kb-1'))
    await waitFor(() => expect(mocks.selectedKnowledgeBases?.map((base) => base.id)).toEqual(['kb-edit-1']))

    await act(async () => {
      await mocks.surfaceProps?.onSendDraft({
        text: 'Original',
        tokens: mocks.surfaceProps?.tokens.map(serializeComposerToken) ?? []
      })
    })
    expect(forkAndResend).toHaveBeenCalledWith(
      'message-kb-1',
      expect.arrayContaining([
        expect.objectContaining({
          type: 'data-knowledge-scope',
          data: expect.objectContaining({ baseIds: ['kb-edit-1'] })
        })
      ]),
      expect.any(Object)
    )
  })

  it('preserves assistant-excluded knowledge base IDs when switching away during input history preview', async () => {
    seedInputHistory(['recalled history'])
    const kbVisible = { id: 'kb-visible', name: 'Visible KB', documentCount: 1 } as KnowledgeBase
    const kbExcluded = { id: 'kb-excluded', name: 'Excluded KB', documentCount: 1 } as KnowledgeBase
    mocks.knowledgeBases = [kbVisible, kbExcluded]
    mocks.assistant = { ...mocks.assistant, knowledgeBaseIds: ['kb-visible'] }
    mocks.getDraft.mockImplementation((props?: ComposerSurfaceProps) => ({
      text: props?.text ?? '',
      tokens: props?.tokens.map(serializeComposerToken) ?? []
    }))
    const drafts = new Map<string, any>([
      [
        'chat.composer_draft.topic-1',
        {
          text: 'regular with excluded kb',
          tokens: [],
          files: [],
          knowledgeBaseIds: ['kb-excluded', 'kb-visible'],
          mentionedModelIds: [],
          modelMultiSelectMode: false
        }
      ]
    ])
    vi.mocked(cacheService.get).mockImplementation((key: string) => drafts.get(key))
    vi.mocked(cacheService.set).mockImplementation((key: string, value: any) => {
      drafts.set(key, value)
    })

    const topic2 = { ...topic, id: 'topic-2' }
    const view = render(
      <MessageEditingProvider scopeKey={topic.id}>
        <ChatComposer topic={topic} onSend={vi.fn()} />
      </MessageEditingProvider>
    )

    await waitFor(() => expect(mocks.selectedKnowledgeBases?.map((base) => base.id)).toEqual(['kb-visible']))

    act(() => {
      expect(mocks.surfaceProps?.onInputHistoryNavigate?.('up')).toBe(true)
    })
    await waitFor(() => expect(mocks.surfaceProps?.text).toBe('recalled history'))

    // Switch away to a conversation whose assistant exposes kb-excluded while previewing history:
    // unresolved kb-excluded must remain persisted in the outgoing regular draft.
    const exposingAssistant = {
      ...mocks.assistant,
      id: 'assistant-exposing',
      knowledgeBaseIds: ['kb-visible', 'kb-excluded']
    }
    const excludingAssistant = mocks.assistant
    mocks.assistant = exposingAssistant
    view.rerender(
      <MessageEditingProvider scopeKey={topic2.id}>
        <ChatComposer topic={topic2} onSend={vi.fn()} />
      </MessageEditingProvider>
    )
    expect(drafts.get('chat.composer_draft.topic-1')?.knowledgeBaseIds).toEqual(
      expect.arrayContaining(['kb-excluded', 'kb-visible'])
    )

    // Now test a parked edit with an excluded KB reopened under the excluding assistant, previewed,
    // switched to an assistant that exposes kb-excluded, then returned and restored once allowed again.
    mocks.assistant = excludingAssistant
    const message = {
      id: 'message-hist-kb',
      role: 'user',
      topicId: topic.id,
      createdAt: '2026-01-01T00:00:00.000Z',
      status: 'success'
    } as const
    const snapshot = messageEditingSessionService.startSession(message as any, [{ type: 'text', text: 'Edit' }] as any)
    messageEditingSessionService.updateDraft(topic.id, snapshot.editingSessionId, {
      draft: {
        text: 'Parked edit text',
        draftTokens: [],
        files: [],
        knowledgeBaseIds: ['kb-excluded', 'kb-visible'],
        reasoningDraft: '',
        originalFilePartsByTokenId: new Map()
      }
    })

    view.rerender(
      <MessageEditingProvider scopeKey={topic.id}>
        <ChatComposer topic={topic} onSend={vi.fn()} />
      </MessageEditingProvider>
    )
    await waitFor(() => expect(mocks.surfaceProps?.editingState?.messageId).toBe('message-hist-kb'))
    await waitFor(() => expect(mocks.selectedKnowledgeBases?.map((base) => base.id)).toEqual(['kb-visible']))

    act(() => {
      expect(mocks.surfaceProps?.onInputHistoryNavigate?.('up')).toBe(true)
    })
    await waitFor(() => expect(mocks.surfaceProps?.text).toBe('recalled history'))

    mocks.assistant = exposingAssistant
    view.rerender(
      <MessageEditingProvider scopeKey={topic2.id}>
        <ChatComposer topic={topic2} onSend={vi.fn()} />
      </MessageEditingProvider>
    )
    expect(messageEditingSessionService.getSession(topic.id)?.draft?.knowledgeBaseIds).toEqual(
      expect.arrayContaining(['kb-excluded', 'kb-visible'])
    )

    // Return to topic-1 once kb-excluded is allowed again: both knowledge bases are restored.
    view.rerender(
      <MessageEditingProvider scopeKey={topic.id}>
        <ChatComposer topic={topic} onSend={vi.fn()} />
      </MessageEditingProvider>
    )
    await waitFor(() => expect(mocks.surfaceProps?.editingState?.messageId).toBe('message-hist-kb'))
    await waitFor(() =>
      expect(mocks.selectedKnowledgeBases?.map((base) => base.id)).toEqual(
        expect.arrayContaining(['kb-visible', 'kb-excluded'])
      )
    )
  })

  it('restores the pre-edit knowledge base persistence snapshot on cancel so an edit-only base does not leak into the regular draft', async () => {
    const kbEditOnly = { id: 'kb-edit-only', name: 'Edit Only KB', documentCount: 1 } as KnowledgeBase
    mocks.knowledgeBases = [kbEditOnly]
    mocks.assistant = { ...mocks.assistant, knowledgeBaseIds: ['kb-edit-only'] }
    mocks.getDraft.mockImplementation((props?: ComposerSurfaceProps) => ({
      text: props?.text ?? '',
      tokens: props?.tokens.map(serializeComposerToken) ?? []
    }))
    const drafts = new Map<string, any>([
      [
        'chat.composer_draft.topic-1',
        {
          text: 'regular without edit kb',
          tokens: [],
          files: [],
          knowledgeBaseIds: [],
          mentionedModelIds: [],
          modelMultiSelectMode: false
        }
      ]
    ])
    vi.mocked(cacheService.get).mockImplementation((key: string) => drafts.get(key))
    vi.mocked(cacheService.set).mockImplementation((key: string, value: any) => {
      drafts.set(key, value)
    })

    const topic2 = { ...topic, id: 'topic-2' }
    const message = {
      id: 'message-cancel-kb',
      role: 'user',
      topicId: topic.id,
      createdAt: '2026-01-01T00:00:00.000Z',
      status: 'success'
    } as const

    const view = render(
      <MessageEditingProvider scopeKey={topic.id}>
        <StartEditingOnMount message={message} parts={[{ type: 'text', text: 'Original' }]} />
        <ChatComposer topic={topic} onSend={vi.fn()} />
      </MessageEditingProvider>
    )
    await waitFor(() => expect(mocks.surfaceProps?.editingState?.messageId).toBe('message-cancel-kb'))

    // Select kb-edit-only during edit, then park by switching to topic-2.
    mocks.selectedKnowledgeBases = [kbEditOnly]
    view.rerender(
      <MessageEditingProvider scopeKey={topic.id}>
        <StartEditingOnMount enabled={false} message={message} parts={[{ type: 'text', text: 'Original' }]} />
        <ChatComposer topic={topic} onSend={vi.fn()} />
      </MessageEditingProvider>
    )
    view.rerender(
      <MessageEditingProvider scopeKey={topic2.id}>
        <ChatComposer topic={topic2} onSend={vi.fn()} />
      </MessageEditingProvider>
    )
    expect(messageEditingSessionService.getSession(topic.id)?.draft?.knowledgeBaseIds).toEqual(['kb-edit-only'])

    // Reopen topic-1 under an assistant that excludes kb-edit-only, then cancel editing.
    mocks.assistant = { ...mocks.assistant, id: 'assistant-excluding', knowledgeBaseIds: [] }
    view.rerender(
      <MessageEditingProvider scopeKey={topic.id}>
        <ChatComposer topic={topic} onSend={vi.fn()} />
      </MessageEditingProvider>
    )
    await waitFor(() => expect(mocks.surfaceProps?.editingState?.messageId).toBe('message-cancel-kb'))

    act(() => {
      mocks.surfaceProps?.editingState?.onCancel()
    })
    await waitFor(() => expect(mocks.surfaceProps?.editingState).toBeUndefined())
    expect(mocks.surfaceProps?.text).toBe('regular without edit kb')

    // Switch away and check regular draft cache: kb-edit-only must NOT leak into the regular draft.
    view.rerender(
      <MessageEditingProvider scopeKey={topic2.id}>
        <ChatComposer topic={topic2} onSend={vi.fn()} />
      </MessageEditingProvider>
    )
    expect(drafts.get('chat.composer_draft.topic-1')?.knowledgeBaseIds).toEqual([])
  })

  it('reconciles a retained Activity tab with a newer cross-tab edit draft and prevents stale overwrites on switch or save', async () => {
    const editMessage = vi.fn().mockResolvedValue(undefined)
    mocks.chatWrite = { pause: vi.fn(), editMessage, resend: vi.fn(), forkAndResend: vi.fn() }
    const TabIdContext = createContext<'A' | 'B'>('A')
    const surfaceByTab: Partial<Record<'A' | 'B', ComposerSurfaceProps>> = {}
    function TabScopedSurface(props: ComposerSurfaceProps) {
      const tabId = use(TabIdContext)
      surfaceByTab[tabId] = props
      useEffect(() => {
        props.onActionsChange?.({
          focus: mocks.focusComposer,
          onTextChange: (updater) => {
            const nextText = typeof updater === 'function' ? updater(props.text) : updater
            props.onTextChange(nextText)
          },
          toggleExpanded: mocks.toggleExpanded,
          removeToken: vi.fn(),
          insertToken: mocks.insertToken,
          replaceDraft: mocks.replaceDraft,
          appendText: () => true,
          getDraft: () => ({ text: props.text, tokens: props.tokens.map(serializeComposerToken) })
        })
      }, [props])
      return null
    }
    mocks.realSurface = TabScopedSurface

    const topic2 = { ...topic, id: 'topic-2' }
    const topic3 = { ...topic, id: 'topic-3' }
    const message = {
      id: 'message-cross-tab',
      role: 'user',
      topicId: topic.id,
      createdAt: '2026-01-01T00:00:00.000Z',
      status: 'success'
    } as const

    // Tab A starts editing message-cross-tab on topic-1.
    const view = render(
      <>
        <KeepAliveActivity mode="visible">
          <TabIdContext value="A">
            <MessageEditingProvider scopeKey={topic.id}>
              <StartEditingOnMount message={message} parts={[{ type: 'text', text: 'Original text' }]} />
              <ChatComposer topic={topic} onSend={vi.fn()} />
            </MessageEditingProvider>
          </TabIdContext>
        </KeepAliveActivity>
      </>
    )
    await waitFor(() => expect(surfaceByTab.A?.editingState?.messageId).toBe('message-cross-tab'))
    act(() => {
      surfaceByTab.A?.onTextChange('Tab A older draft')
    })
    await waitFor(() => expect(surfaceByTab.A?.text).toBe('Tab A older draft'))

    // Switch to duplicate Tab B on topic-1 while Tab A stays retained in hidden Activity.
    view.rerender(
      <>
        <KeepAliveActivity mode="hidden">
          <TabIdContext value="A">
            <MessageEditingProvider scopeKey={topic.id}>
              <StartEditingOnMount
                enabled={false}
                message={message}
                parts={[{ type: 'text', text: 'Original text' }]}
              />
              <ChatComposer topic={topic} onSend={vi.fn()} />
            </MessageEditingProvider>
          </TabIdContext>
        </KeepAliveActivity>
        <KeepAliveActivity mode="visible">
          <TabIdContext value="B">
            <MessageEditingProvider scopeKey={topic.id}>
              <ChatComposer topic={topic} onSend={vi.fn()} />
            </MessageEditingProvider>
          </TabIdContext>
        </KeepAliveActivity>
      </>
    )
    await waitFor(() => expect(surfaceByTab.B?.text).toBe('Tab A older draft'))

    // Modify the restored edit in Tab B, then switch Tab B to topic-2.
    act(() => {
      surfaceByTab.B?.onTextChange('Tab B newer draft')
    })
    await waitFor(() => expect(surfaceByTab.B?.text).toBe('Tab B newer draft'))

    view.rerender(
      <>
        <KeepAliveActivity mode="hidden">
          <TabIdContext value="A">
            <MessageEditingProvider scopeKey={topic.id}>
              <StartEditingOnMount
                enabled={false}
                message={message}
                parts={[{ type: 'text', text: 'Original text' }]}
              />
              <ChatComposer topic={topic} onSend={vi.fn()} />
            </MessageEditingProvider>
          </TabIdContext>
        </KeepAliveActivity>
        <KeepAliveActivity mode="visible">
          <TabIdContext value="B">
            <MessageEditingProvider scopeKey={topic2.id}>
              <ChatComposer topic={topic2} onSend={vi.fn()} />
            </MessageEditingProvider>
          </TabIdContext>
        </KeepAliveActivity>
      </>
    )
    expect(messageEditingSessionService.getSession(topic.id)?.draft?.text).toBe('Tab B newer draft')

    // Return to Tab A without typing: Tab A must reconcile to Tab B's newer draft.
    view.rerender(
      <>
        <KeepAliveActivity mode="visible">
          <TabIdContext value="A">
            <MessageEditingProvider scopeKey={topic.id}>
              <StartEditingOnMount
                enabled={false}
                message={message}
                parts={[{ type: 'text', text: 'Original text' }]}
              />
              <ChatComposer topic={topic} onSend={vi.fn()} />
            </MessageEditingProvider>
          </TabIdContext>
        </KeepAliveActivity>
        <KeepAliveActivity mode="hidden">
          <TabIdContext value="B">
            <MessageEditingProvider scopeKey={topic2.id}>
              <ChatComposer topic={topic2} onSend={vi.fn()} />
            </MessageEditingProvider>
          </TabIdContext>
        </KeepAliveActivity>
      </>
    )
    await waitFor(() => expect(surfaceByTab.A?.text).toBe('Tab B newer draft'))

    // Switch Tab A away to topic-3 without typing: Tab B's newer draft must remain intact.
    view.rerender(
      <>
        <KeepAliveActivity mode="visible">
          <TabIdContext value="A">
            <MessageEditingProvider scopeKey={topic3.id}>
              <StartEditingOnMount
                enabled={false}
                message={message}
                parts={[{ type: 'text', text: 'Original text' }]}
              />
              <ChatComposer topic={topic3} onSend={vi.fn()} />
            </MessageEditingProvider>
          </TabIdContext>
        </KeepAliveActivity>
        <KeepAliveActivity mode="hidden">
          <TabIdContext value="B">
            <MessageEditingProvider scopeKey={topic2.id}>
              <ChatComposer topic={topic2} onSend={vi.fn()} />
            </MessageEditingProvider>
          </TabIdContext>
        </KeepAliveActivity>
      </>
    )
    expect(messageEditingSessionService.getSession(topic.id)?.draft?.text).toBe('Tab B newer draft')

    // Reopen topic-1 in Tab A and save: must persist Tab B's newer draft, not Tab A's stale draft.
    view.rerender(
      <>
        <KeepAliveActivity mode="visible">
          <TabIdContext value="A">
            <MessageEditingProvider scopeKey={topic.id}>
              <StartEditingOnMount
                enabled={false}
                message={message}
                parts={[{ type: 'text', text: 'Original text' }]}
              />
              <ChatComposer topic={topic} onSend={vi.fn()} />
            </MessageEditingProvider>
          </TabIdContext>
        </KeepAliveActivity>
        <KeepAliveActivity mode="hidden">
          <TabIdContext value="B">
            <MessageEditingProvider scopeKey={topic2.id}>
              <ChatComposer topic={topic2} onSend={vi.fn()} />
            </MessageEditingProvider>
          </TabIdContext>
        </KeepAliveActivity>
      </>
    )
    await waitFor(() => expect(surfaceByTab.A?.text).toBe('Tab B newer draft'))

    await act(async () => {
      await surfaceByTab.A?.editingState?.onSave?.({
        text: surfaceByTab.A?.text ?? '',
        tokens: surfaceByTab.A?.tokens.map(serializeComposerToken) ?? []
      })
    })
    expect(editMessage).toHaveBeenCalledWith(
      'message-cross-tab',
      expect.arrayContaining([expect.objectContaining({ type: 'text', text: 'Tab B newer draft' })])
    )
  })
})
