import { Activity, GitBranch, Globe } from 'lucide-react'
import type { PropsWithChildren } from 'react'
import { createContext, lazy, Suspense, use, useCallback, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'

import type { TopicMessageFlowLiveState } from '@renderer/components/chat/flow'
import { AssistantProfilePane, PROFILE_PANE_ID } from '@renderer/components/chat/panes/profile'
import {
  createResourcePaneCapability,
  RESOURCE_PANE_TAB,
  type ResourcePaneConfig,
  ResourcePaneLocateOpener,
  type RightPanelCapability,
  type RightPanelComponentProps,
  type RightPanelComposition,
  RightPanelHeaderControls,
  RightPanelProvider,
  RightPanelShortcut,
  RightPanelViewport,
  useOptionalRightPanelState,
  useRightPanelActions,
  useRightPanelState
} from '@renderer/components/chat/panes/Shell'
import type { ResourceListRevealRequest } from '@renderer/components/chat/resourceList/base'
import { SessionBrowserView } from '@renderer/components/SessionBrowserView'
import { usePreference } from '@renderer/data/hooks/usePreference'
import { useIpcOn } from '@renderer/ipc'
import { topicBrowserRuntimeService as browserRuntime } from '@renderer/services/AgentBrowserRuntimeService'
import { WebviewSecurityProfile } from '@shared/utils/webviewSecurity'

const TopicBranchPanel = lazy(() => import('./TopicBranchPanel'))

const MiniAppPreviewPane = lazy(() => import('@renderer/components/MiniApp/MiniAppPreviewPane'))

const TracePane = lazy(() =>
  import('@renderer/components/chat/trace/TracePane').then((module) => ({ default: module.TracePane }))
)

interface TopicRightPaneMeta {
  /** The conversation's current Assistant, shown by the profile pane. */
  assistantId?: string
  /** Opens one of the Assistant's topics from its profile. */
  onOpenTopic?: (topicId: string) => void
  topicId?: string
  topicName?: string
  /** Container-level trace id. When developer mode is on, the Trace tab renders this trace tree. */
  traceId?: string
}

interface TopicRightPaneViewportCallbacks {
  onLocateMessage?: (messageId: string) => void
}

interface TopicRightPanelScope extends TopicRightPaneMeta {
  browserTitle: string
  branchTitle: string
  developerMode: boolean
  previewsTitle: string
  profileTitle: string
  resourcePane: ResourcePaneConfig | null
  traceTitle: string
}

type TopicBranchLiveStateSetter = (topicId: string, state: TopicMessageFlowLiveState | null) => void

interface TopicBranchLiveStateStore {
  getSnapshot: (topicId: string) => TopicMessageFlowLiveState | null
  setSnapshot: TopicBranchLiveStateSetter
  subscribe: (topicId: string, listener: () => void) => () => void
}

function createTopicBranchLiveStateStore(): TopicBranchLiveStateStore {
  const snapshots = new Map<string, TopicMessageFlowLiveState>()
  const listeners = new Map<string, Set<() => void>>()

  const notify = (topicId: string) => {
    for (const listener of listeners.get(topicId) ?? []) listener()
  }

  return {
    getSnapshot: (topicId) => snapshots.get(topicId) ?? null,
    setSnapshot: (topicId, state) => {
      const current = snapshots.get(topicId) ?? null
      if (current === state) return
      if (state) {
        snapshots.set(topicId, state)
      } else {
        snapshots.delete(topicId)
      }
      notify(topicId)
    },
    subscribe: (topicId, listener) => {
      let topicListeners = listeners.get(topicId)
      if (!topicListeners) {
        topicListeners = new Set()
        listeners.set(topicId, topicListeners)
      }
      topicListeners.add(listener)

      return () => {
        topicListeners?.delete(listener)
        if (topicListeners?.size === 0) listeners.delete(topicId)
      }
    }
  }
}

const TopicBranchLiveStateStoreContext = createContext<TopicBranchLiveStateStore | null>(null)
type TopicRightPaneViewportValue = TopicRightPaneViewportCallbacks & { branchOpenCycle: number }
const TopicRightPaneViewportContext = createContext<TopicRightPaneViewportValue | null>(null)
function useTopicBranchLiveStateStore(): TopicBranchLiveStateStore {
  const store = use(TopicBranchLiveStateStoreContext)
  if (!store) throw new Error('useTopicBranchLiveStateStore must be used within <TopicRightPane.Scope>')
  return store
}

function useTopicRightPaneViewport(): TopicRightPaneViewportValue {
  const value = use(TopicRightPaneViewportContext)
  if (!value) throw new Error('useTopicRightPaneViewport must be used within <TopicRightPane.Viewport>')
  return value
}

export function useTopicBranchLiveStateSetter(): TopicBranchLiveStateSetter {
  return useTopicBranchLiveStateStore().setSnapshot
}

function useTopicBranchLiveState(topicId: string): TopicMessageFlowLiveState | null {
  const store = useTopicBranchLiveStateStore()
  const subscribe = useCallback((listener: () => void) => store.subscribe(topicId, listener), [store, topicId])
  const getSnapshot = useCallback(() => store.getSnapshot(topicId), [store, topicId])

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

function TopicBranchRightPanel({ active, scope }: RightPanelComponentProps<TopicRightPanelScope>) {
  const panelState = useRightPanelState()
  const branchLiveState = useTopicBranchLiveState(scope.topicId ?? '')
  const callbacks = useTopicRightPaneViewport()
  const canvasFocusKey = `${scope.topicId ?? ''}:${panelState.maximized ? 'maximized' : 'docked'}:${panelState.pdfLayoutRefreshKey}:${callbacks.branchOpenCycle}`
  const canvasLayoutReady = panelState.maximized || !panelState.pdfLayoutPending

  if (!scope.topicId) return null

  return (
    <Suspense fallback={null}>
      <TopicBranchPanel
        open={active}
        topicId={scope.topicId}
        topicName={scope.topicName}
        liveState={branchLiveState}
        focusKey={canvasFocusKey}
        layoutReady={canvasLayoutReady}
        onLocateMessage={callbacks.onLocateMessage}
      />
    </Suspense>
  )
}

function TopicMiniAppPreviewRightPanel({ active, scope }: RightPanelComponentProps<TopicRightPanelScope>) {
  if (!scope.topicId) return null
  return (
    <Suspense fallback={null}>
      <MiniAppPreviewPane open={active} sessionId={scope.topicId} />
    </Suspense>
  )
}

function TopicBrowserRightPanel({ active, scope }: RightPanelComponentProps<TopicRightPanelScope>) {
  const actions = useRightPanelActions()
  if (!scope.topicId) return null
  return (
    <SessionBrowserView
      runtime={browserRuntime}
      sessionId={scope.topicId}
      securityProfile={WebviewSecurityProfile.AgentBrowser}
      isHostActive={active}
      target={{ id: `topic-browser:${scope.topicId}`, label: scope.browserTitle }}
      toolbarActions={<RightPanelHeaderControls canMaximize />}
      onEmpty={actions.close}
    />
  )
}

function TopicBrowserPaneOpener({ topicId }: { topicId?: string }) {
  const actions = useRightPanelActions()
  const [autoOpenPanel] = usePreference('app.browser.auto_open_panel')
  useIpcOn('browser.pane.open_requested', ({ sessionId, scope }) => {
    if (autoOpenPanel && scope === 'topic' && sessionId === topicId) actions.tryOpen('browser')
  })
  return null
}

function TopicTraceRightPanel({ active, scope }: RightPanelComponentProps<TopicRightPanelScope>) {
  if (!active) return null
  return (
    <Suspense fallback={null}>
      <TracePane payload={{ topicId: scope.topicId ?? '', traceId: scope.traceId ?? '' }} />
    </Suspense>
  )
}

function TopicProfileRightPanel({ scope }: RightPanelComponentProps<TopicRightPanelScope>) {
  return scope.assistantId ? (
    <AssistantProfilePane
      assistantId={scope.assistantId}
      activeTopicId={scope.topicId}
      onOpenTopic={scope.onOpenTopic}
    />
  ) : null
}

/** Stable capability declarations; catalog order is the fallback order. */
const TRACE_PANE_ID = 'trace'
const TOPIC_RESOURCE_PANE_CAPABILITY = createResourcePaneCapability<TopicRightPanelScope>()
const TOPIC_TRACE_PANE_CAPABILITY = {
  component: TopicTraceRightPanel,
  resolve: (scope: TopicRightPanelScope) => ({
    id: TRACE_PANE_ID,
    instanceKey: `trace:${scope.topicId ?? 'unavailable'}:${scope.traceId ?? ''}`,
    title: scope.traceTitle,
    readiness: scope.developerMode && scope.topicId ? 'ready' : 'unavailable'
  })
} satisfies RightPanelCapability<TopicRightPanelScope>
/** Stable browser identity keeps width selection independent of catalog order. */
const TOPIC_BROWSER_PANE_CAPABILITY = {
  component: TopicBrowserRightPanel,
  resolve: (scope: TopicRightPanelScope) => ({
    id: 'browser',
    instanceKey: `browser:${scope.topicId ?? 'unavailable'}`,
    title: scope.browserTitle,
    readiness: scope.topicId ? 'ready' : 'unavailable',
    headerMode: 'content',
    canMaximize: true
  })
} satisfies RightPanelCapability<TopicRightPanelScope>
const TOPIC_RIGHT_PANEL_CAPABILITIES = [
  TOPIC_RESOURCE_PANE_CAPABILITY,
  {
    component: TopicBranchRightPanel,
    resolve: (scope) => ({
      id: 'branch',
      instanceKey: `branch:${scope.topicId ?? 'unavailable'}`,
      title: scope.branchTitle,
      readiness: scope.topicId ? 'ready' : 'unavailable',
      canMaximize: true
    })
  },
  {
    component: TopicBrowserRightPanel,
    resolve: (scope) => ({
      id: 'browser',
      instanceKey: `browser:${scope.topicId ?? 'unavailable'}`,
      title: scope.browserTitle,
      readiness: scope.topicId ? 'ready' : 'unavailable',
      headerMode: 'content',
      canMaximize: true
    })
  },
  {
    component: TopicMiniAppPreviewRightPanel,
    resolve: (scope) => ({
      id: 'mini-app-previews',
      instanceKey: `mini-app-previews:${scope.topicId ?? 'unavailable'}`,
      title: scope.previewsTitle,
      readiness: scope.topicId ? 'ready' : 'unavailable',
      canMaximize: true
    })
  },
  TOPIC_BROWSER_PANE_CAPABILITY,
  TOPIC_TRACE_PANE_CAPABILITY,
  // Last, so it never becomes the fallback the sidebar shortcut opens; the avatars are its entry.
  {
    component: TopicProfileRightPanel,
    widthPreset: 'profile',
    resolve: (scope) => ({
      id: PROFILE_PANE_ID,
      instanceKey: `profile:assistant:${scope.assistantId ?? 'unavailable'}`,
      title: scope.profileTitle,
      readiness: scope.assistantId ? 'ready' : 'unavailable',
      headerMode: 'content',
      canMaximize: false
    })
  }
] satisfies readonly RightPanelCapability<TopicRightPanelScope>[]

function TopicRightPaneProvider({
  children,
  assistantId,
  onOpenTopic,
  resourcePane,
  topicId,
  topicName,
  traceId,
  present = true,
  defaultOpen = false,
  onOpenChange,
  userOpenIntentSeq,
  revealRequest
}: PropsWithChildren<
  TopicRightPaneMeta & {
    resourcePane?: ResourcePaneConfig | null
    present?: boolean
    defaultOpen?: boolean
    onOpenChange?: (open: boolean) => void
    userOpenIntentSeq?: number
    revealRequest?: ResourceListRevealRequest
  }
>) {
  const { t } = useTranslation()
  const [openChatLinksInRightPanel] = usePreference('app.browser.open_chat_links_in_right_panel')
  const capabilities = useMemo(
    () =>
      TOPIC_RIGHT_PANEL_CAPABILITIES.map((capability) =>
        capability === TOPIC_BROWSER_PANE_CAPABILITY
          ? { ...capability, widthPreset: openChatLinksInRightPanel ? ('browser' as const) : ('inspector' as const) }
          : capability
      ),
    [openChatLinksInRightPanel]
  )
  const [enableDeveloperMode] = usePreference('app.developer_mode.enabled')
  const storeRef = useRef<TopicBranchLiveStateStore>(undefined as never)
  if (!storeRef.current) storeRef.current = createTopicBranchLiveStateStore()
  const scope = useMemo<TopicRightPanelScope>(
    () => ({
      assistantId,
      onOpenTopic,
      topicId,
      topicName,
      traceId,
      resourcePane: resourcePane ?? null,
      developerMode: enableDeveloperMode,
      browserTitle: t('settings.browser.title'),
      branchTitle: t('chat.message.flow.title'),
      previewsTitle: t('miniApp.preview.pane.title'),
      profileTitle: t('chat.profile_pane.title'),
      traceTitle: t('trace.label')
    }),
    [assistantId, enableDeveloperMode, onOpenTopic, resourcePane, t, topicId, topicName, traceId]
  )

  return (
    <RightPanelProvider
      capabilities={capabilities}
      scope={scope}
      defaultPanelId={RESOURCE_PANE_TAB}
      defaultOpen={defaultOpen}
      onOpenChange={onOpenChange}
      userOpenIntentSeq={userOpenIntentSeq}
      present={present}>
      <TopicBrowserPaneOpener topicId={topicId} />
      <ResourcePaneLocateOpener revealRequest={revealRequest} />
      <TopicBranchLiveStateStoreContext value={storeRef.current}>{children}</TopicBranchLiveStateStoreContext>
    </RightPanelProvider>
  )
}

function TopicRightPaneViewport({ onLocateMessage }: TopicRightPaneViewportCallbacks) {
  const branchActive = useOptionalRightPanelState()?.isActive('branch') ?? false
  const [branchOpening, setBranchOpening] = useState({ active: branchActive, cycle: 0 })

  if (branchOpening.active !== branchActive) {
    setBranchOpening({
      active: branchActive,
      cycle: branchOpening.cycle + (branchActive ? 1 : 0)
    })
  }

  const callbacks = useMemo<TopicRightPaneViewportValue>(
    () => ({ onLocateMessage, branchOpenCycle: branchOpening.cycle }),
    [onLocateMessage, branchOpening.cycle]
  )

  return (
    <TopicRightPaneViewportContext value={callbacks}>
      <RightPanelViewport />
    </TopicRightPaneViewportContext>
  )
}

function TopicRightPaneShortcuts({ browserEnabled = true }: { browserEnabled?: boolean }) {
  const { t } = useTranslation()
  const [browserControlEnabled] = usePreference('app.browser.agent_control.enabled')
  const [openChatLinksInRightPanel] = usePreference('app.browser.open_chat_links_in_right_panel')

  return (
    <>
      {(openChatLinksInRightPanel || (browserEnabled && browserControlEnabled)) && (
        <RightPanelShortcut tab="browser" label={t('settings.browser.title')} icon={<Globe className="size-3.5" />} />
      )}
      <RightPanelShortcut tab="branch" label={t('chat.message.flow.title')} icon={<GitBranch className="size-3.5" />} />
      <RightPanelShortcut tab={TRACE_PANE_ID} label={t('trace.label')} icon={<Activity className="size-3.5" />} />
    </>
  )
}

export const TopicRightPane = {
  Scope: TopicRightPaneProvider,
  Viewport: TopicRightPaneViewport,
  Shortcuts: TopicRightPaneShortcuts
} satisfies RightPanelComposition
