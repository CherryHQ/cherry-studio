import { Plus } from 'lucide-react'

import { renderAgentEntityIcon, renderAssistantEntityIcon } from '@renderer/components/chat/resourceList/base'
import { CLI_TOOLS } from '@renderer/components/icons/CliIcon'
import { LocalAgentIcon } from '@renderer/components/icons/LocalAgentIcon'
import MiniAppIcon from '@renderer/components/icons/MiniAppIcon'
import { PluginIcon } from '@renderer/components/plugins/PluginIcon'
import {
  buildPluginPageUrl,
  decodePluginPageShortcutResourceId,
  parsePluginPagePathname
} from '@renderer/components/plugins/pluginPageRoute'
import { dataApiService } from '@renderer/data/DataApiService'
import { preferenceService } from '@renderer/data/PreferenceService'
import { getSidebarIconLabelKey } from '@renderer/i18n/label'
import i18n from '@renderer/i18n/resolver'
import { translatePluginNamespaceKey, uiPluginRegistry } from '@renderer/services/plugins/uiPluginRegistry'
import { parseAppRouteUrl } from '@renderer/utils/appRouteUrl'
import {
  resolveAgentEntrySessionIdForAgent,
  resolveChatEntryTopicIdForAssistant
} from '@renderer/utils/conversationEntry'
import { isExtensionsPath } from '@renderer/utils/extensionsRoute'
import { miniAppIdFromTabUrl } from '@renderer/utils/miniAppKeepAlive'
import { appLaunchpadPageSlot, getPluginI18nNamespace } from '@renderer/utils/pluginUi'
import {
  getSidebarApp,
  getSidebarMenuPath,
  isLaunchpadSidebarShortcut,
  isSidebarAppId,
  SIDEBAR_SHORTCUT_PROVIDER_IDS,
  tabBelongsToApp
} from '@renderer/utils/sidebar'
import { getLocalAgentCliToolId, LOCAL_AGENT_PRESETS, usesLocalRuntimeDefaultAvatar } from '@shared/ai/localAgent'
import { createSidebarShortcutId, type SidebarShortcutTarget } from '@shared/data/preference/preferenceTypes'
import { FileEntryIdSchema } from '@shared/data/types/file'

import { LAUNCHPAD_URL } from '../../layout/launchpadTab'
import { SidebarIcon } from '../sidebarIcons'
import type { ResolvedShortcut, SidebarShortcutProvider } from './types'

const REVEAL_ACTIVATIONS = new Set<string | undefined>([undefined, 'reveal'])
const CODE_CLI_TOOL_BY_ID = new Map<string, (typeof CLI_TOOLS)[number]>(CLI_TOOLS.map((tool) => [tool.value, tool]))

function validates(providerId: string, target: SidebarShortcutTarget): boolean {
  return (
    target.kind === 'resource' &&
    target.locator.providerId === providerId &&
    target.locator.resourceId.length > 0 &&
    REVEAL_ACTIVATIONS.has(target.activationId)
  )
}

function mapRequested<T>(
  targets: readonly SidebarShortcutTarget[],
  entities: readonly T[],
  idOf: (entity: T) => string,
  resolve: (entity: T) => ResolvedShortcut
): Map<string, ResolvedShortcut> {
  const targetsByResourceId = new Map<string, SidebarShortcutTarget[]>()
  for (const target of targets) {
    const matches = targetsByResourceId.get(target.locator.resourceId) ?? []
    matches.push(target)
    targetsByResourceId.set(target.locator.resourceId, matches)
  }
  const result = new Map<string, ResolvedShortcut>()
  for (const entity of entities) {
    const matches = targetsByResourceId.get(idOf(entity))
    if (!matches) continue
    const resource = resolve(entity)
    for (const target of matches) result.set(createSidebarShortcutId(target), resource)
  }
  return result
}

async function resolvePaginatedTargets<T>(
  targets: readonly SidebarShortcutTarget[],
  maxBatchSize: number,
  fetchBatch: (ids: string[]) => Promise<{ items: T[] }>,
  idOf: (entity: T) => string,
  resolve: (entity: T) => ResolvedShortcut
): Promise<Map<string, ResolvedShortcut>> {
  const ids = [...new Set(targets.map((target) => target.locator.resourceId))]
  const batches: string[][] = []
  for (let index = 0; index < ids.length; index += maxBatchSize) {
    batches.push(ids.slice(index, index + maxBatchSize))
  }
  const pages = await Promise.all(batches.map(fetchBatch))
  return mapRequested(
    targets,
    pages.flatMap((page) => page.items),
    idOf,
    resolve
  )
}

function isActiveResourceUrl(url: string, pathname: string, param: string, resourceId: string): boolean {
  const parsed = new URL(url, 'app://cherry')
  return parsed.pathname === pathname && parsed.searchParams.get(param) === resourceId
}

function isActiveLocalAgentUrl(url: string, param: 'id' | 'tool', resourceId: string): boolean {
  const { pathname, searchParams } = new URL(url, 'app://cherry')
  if (pathname !== '/settings/local-agents' && pathname !== '/app/local-agents') return false
  const id = searchParams.get('id')
  if (param === 'id') return id === resourceId
  if (id !== null) return id === `cli:${resourceId}` || getLocalAgentCliToolId(id) === resourceId
  return searchParams.get('tool') === resourceId
}

function collectionSubscription(
  endpoint: Parameters<typeof dataApiService.onDataChanged>[0]
): NonNullable<SidebarShortcutProvider['subscribe']> {
  return (_targets, invalidate) => dataApiService.onDataChanged(endpoint, invalidate)
}

function languageSubscription(invalidate: () => void): () => void {
  i18n.on('languageChanged', invalidate)
  return () => i18n.off('languageChanged', invalidate)
}

function localizedCollectionSubscription(
  endpoint: Parameters<typeof dataApiService.onDataChanged>[0]
): NonNullable<SidebarShortcutProvider['subscribe']> {
  return (_targets, invalidate) => {
    const unsubscribeData = dataApiService.onDataChanged(endpoint, invalidate)
    const unsubscribeLanguage = languageSubscription(invalidate)
    return () => {
      unsubscribeData()
      unsubscribeLanguage()
    }
  }
}

const appProvider: SidebarShortcutProvider = {
  id: SIDEBAR_SHORTCUT_PROVIDER_IDS.APP,
  validate: (target) =>
    validates(SIDEBAR_SHORTCUT_PROVIDER_IDS.APP, target) && isSidebarAppId(target.locator.resourceId),
  async resolveMany(targets) {
    const result = new Map<string, ResolvedShortcut>()
    for (const target of targets) {
      const id = target.locator.resourceId
      if (!isSidebarAppId(id) || !getSidebarApp(id)) continue
      result.set(createSidebarShortcutId(target), {
        label: i18n.t(getSidebarIconLabelKey(id)),
        renderIcon: ({ glyphSize, active }) => (
          <SidebarIcon icon={id} active={active} size={glyphSize} strokeWidth={1.6} />
        )
      })
    }
    return result
  },
  async activate(target, gateway) {
    if (!this.validate(target)) return
    const id = target.locator.resourceId
    const defaultPaintingProvider =
      id === 'paintings' ? await preferenceService.get('feature.paintings.default_provider') : ''
    if (!isSidebarAppId(id)) return
    const url = getSidebarMenuPath(id, defaultPaintingProvider)
    const app = getSidebarApp(id)
    if (!url || !app) return
    gateway.openWorkspace({
      url,
      title: i18n.t(getSidebarIconLabelKey(id)),
      matchesCurrent: (currentUrl) => this.isActive!(target, { url: currentUrl }),
      // Reuse any open Extensions tab across sub-views; other apps replace the active tab.
      matchesTab: id === 'marketplace' ? (tabUrl) => isExtensionsPath(tabUrl) : () => false
    })
  },
  subscribe: (_targets, invalidate) => languageSubscription(invalidate),
  isActive(target, navigation) {
    const app = isSidebarAppId(target.locator.resourceId) ? getSidebarApp(target.locator.resourceId) : undefined
    return !!app && (app.exactRouteFocus ? navigation.url === app.routePrefix : tabBelongsToApp(app, navigation.url))
  }
}

const miniAppProvider: SidebarShortcutProvider = {
  id: SIDEBAR_SHORTCUT_PROVIDER_IDS.MINI_APP,
  validate: (target) => validates(SIDEBAR_SHORTCUT_PROVIDER_IDS.MINI_APP, target),
  async resolveMany(targets) {
    const miniApps = await dataApiService.get('/mini-apps')
    return mapRequested(
      targets,
      miniApps,
      (app) => app.appId,
      (app) => ({
        label: app.nameKey ? i18n.t(app.nameKey) : app.name,
        renderIcon: ({ slotSize, glyphSize, active }) =>
          app.logo || app.logoSrc ? (
            <MiniAppIcon app={app} appearance="sidebar" size={slotSize} />
          ) : (
            <SidebarIcon icon="miniApp" active={active} size={glyphSize} strokeWidth={1.6} />
          ),
        tabIcon: app.logoSrc ?? app.logo
      })
    )
  },
  subscribe: localizedCollectionSubscription('/mini-apps'),
  activate(target, gateway) {
    if (!this.validate(target)) return
    const id = target.locator.resourceId
    gateway.openWorkspace({ url: `/app/mini-app/${encodeURIComponent(id)}`, title: id })
  },
  isActive: (target, navigation) => miniAppIdFromTabUrl(navigation.url) === target.locator.resourceId
}

const renderLocalAgentShortcutIcon =
  (identity: { cliId?: string; presetId?: string }): ResolvedShortcut['renderIcon'] =>
  ({ slotSize, glyphSize, active }) => (
    <LocalAgentIcon
      {...identity}
      size={slotSize}
      glyphSize={glyphSize}
      className={active ? 'bg-transparent' : 'bg-background-subtle'}
    />
  )

const agentProvider: SidebarShortcutProvider = {
  id: SIDEBAR_SHORTCUT_PROVIDER_IDS.AGENT,
  validate: (target) => validates(SIDEBAR_SHORTCUT_PROVIDER_IDS.AGENT, target),
  async resolveMany(targets) {
    const [iconType, defaultModelId] = await Promise.all([
      preferenceService.get('agent.icon_type'),
      preferenceService.get('chat.default_model_id')
    ])
    return resolvePaginatedTargets(
      targets,
      500,
      (ids) => dataApiService.get('/agents', { query: { ids, limit: ids.length } }),
      (agent) => agent.id,
      (agent) => ({
        label: agent.name,
        renderIcon:
          usesLocalRuntimeDefaultAvatar(agent) && agent.localRuntime
            ? renderLocalAgentShortcutIcon({ presetId: agent.localRuntime.presetId })
            : ({ slotSize }) =>
                renderAgentEntityIcon(iconType === 'none' ? 'emoji' : iconType, agent, defaultModelId, slotSize)
      })
    )
  },
  subscribe: resourceIconSubscription('/agents', 'agent.icon_type'),
  async activate(target, gateway) {
    if (!this.validate(target)) return
    const sessionId = await resolveAgentEntrySessionIdForAgent(target.locator.resourceId)
    gateway.openWorkspace({
      url: sessionId
        ? getSidebarApp('agents')!.conversationRoute!.urlForKey(sessionId)
        : `/app/agents?agentId=${encodeURIComponent(target.locator.resourceId)}`,
      conversation: sessionId ? { conversationType: 'agent', conversationId: sessionId } : undefined,
      title: target.locator.resourceId,
      metadata: { agentPinPending: true }
    })
  },
  isActive: (target, navigation) =>
    navigation.agentId === target.locator.resourceId ||
    isActiveResourceUrl(navigation.url, '/app/agents', 'agentId', target.locator.resourceId)
}

const assistantProvider: SidebarShortcutProvider = {
  id: SIDEBAR_SHORTCUT_PROVIDER_IDS.ASSISTANT,
  validate: (target) => validates(SIDEBAR_SHORTCUT_PROVIDER_IDS.ASSISTANT, target),
  async resolveMany(targets) {
    const [iconType, defaultModelId] = await Promise.all([
      preferenceService.get('assistant.icon_type'),
      preferenceService.get('chat.default_model_id')
    ])
    return resolvePaginatedTargets(
      targets,
      500,
      (ids) => dataApiService.get('/assistants', { query: { ids, limit: ids.length } }),
      (assistant) => assistant.id,
      (assistant) => ({
        label: assistant.name,
        renderIcon: ({ slotSize, glyphSize }) =>
          renderAssistantEntityIcon(
            iconType === 'none' ? 'emoji' : iconType,
            assistant,
            defaultModelId,
            slotSize,
            glyphSize
          )
      })
    )
  },
  subscribe: resourceIconSubscription('/assistants', 'assistant.icon_type'),
  async activate(target, gateway) {
    if (!this.validate(target)) return
    const topicId = await resolveChatEntryTopicIdForAssistant(target.locator.resourceId)
    gateway.openWorkspace({
      url: topicId
        ? getSidebarApp('assistants')!.conversationRoute!.urlForKey(topicId)
        : `/app/chat?assistantId=${encodeURIComponent(target.locator.resourceId)}`,
      conversation: topicId ? { conversationType: 'assistant', conversationId: topicId } : undefined,
      title: target.locator.resourceId
    })
  },
  isActive: (target, navigation) =>
    navigation.assistantId === target.locator.resourceId ||
    isActiveResourceUrl(navigation.url, '/app/chat', 'assistantId', target.locator.resourceId)
}

const knowledgeBaseProvider: SidebarShortcutProvider = {
  id: SIDEBAR_SHORTCUT_PROVIDER_IDS.KNOWLEDGE_BASE,
  validate: (target) => validates(SIDEBAR_SHORTCUT_PROVIDER_IDS.KNOWLEDGE_BASE, target),
  resolveMany: (targets) =>
    resolvePaginatedTargets(
      targets,
      100,
      (ids) => dataApiService.get('/knowledge-bases', { query: { ids, limit: ids.length } }),
      (base) => base.id,
      (base) => ({
        label: base.name,
        renderIcon: ({ glyphSize, active }) => (
          <SidebarIcon icon="knowledgeBase" active={active} size={glyphSize} strokeWidth={1.6} />
        )
      })
    ),
  subscribe: collectionSubscription('/knowledge-bases'),
  activate(target, gateway) {
    if (!this.validate(target)) return
    gateway.openWorkspace({
      url: `/app/knowledge?baseId=${encodeURIComponent(target.locator.resourceId)}`,
      title: target.locator.resourceId
    })
  },
  isActive: (target, navigation) =>
    isActiveResourceUrl(navigation.url, '/app/knowledge', 'baseId', target.locator.resourceId)
}

const topicProvider: SidebarShortcutProvider = {
  id: SIDEBAR_SHORTCUT_PROVIDER_IDS.TOPIC,
  validate: (target) => validates(SIDEBAR_SHORTCUT_PROVIDER_IDS.TOPIC, target),
  resolveMany: (targets) =>
    resolvePaginatedTargets(
      targets,
      200,
      (ids) => dataApiService.get('/topics', { query: { ids, limit: ids.length } }),
      (topic) => topic.id,
      (topic) => ({
        label: topic.name.trim() || i18n.t('chat.conversation.new'),
        renderIcon: ({ glyphSize, active }) => (
          <SidebarIcon icon="topic" active={active} size={glyphSize} strokeWidth={1.6} />
        )
      })
    ),
  subscribe: localizedCollectionSubscription('/topics'),
  activate(target, gateway) {
    if (!this.validate(target)) return
    gateway.openWorkspace({
      url: `/app/chat?topicId=${encodeURIComponent(target.locator.resourceId)}`,
      conversation: { conversationType: 'assistant', conversationId: target.locator.resourceId },
      title: target.locator.resourceId
    })
  },
  isActive: (target, navigation) =>
    isActiveResourceUrl(navigation.url, '/app/chat', 'topicId', target.locator.resourceId)
}

const agentSessionProvider: SidebarShortcutProvider = {
  id: SIDEBAR_SHORTCUT_PROVIDER_IDS.AGENT_SESSION,
  validate: (target) => validates(SIDEBAR_SHORTCUT_PROVIDER_IDS.AGENT_SESSION, target),
  resolveMany: (targets) =>
    resolvePaginatedTargets(
      targets,
      200,
      (ids) => dataApiService.get('/agent-sessions', { query: { ids, limit: ids.length } }),
      (session) => session.id,
      (session) => ({
        label: session.name.trim() || i18n.t('agent.session.new'),
        renderIcon: ({ glyphSize, active }) => (
          <SidebarIcon icon="agentSession" active={active} size={glyphSize} strokeWidth={1.6} />
        )
      })
    ),
  subscribe: localizedCollectionSubscription('/agent-sessions'),
  activate(target, gateway) {
    if (!this.validate(target)) return
    gateway.openWorkspace({
      url: `/app/agents?sessionId=${encodeURIComponent(target.locator.resourceId)}`,
      conversation: { conversationType: 'agent', conversationId: target.locator.resourceId },
      title: target.locator.resourceId
    })
  },
  isActive: (target, navigation) =>
    isActiveResourceUrl(navigation.url, '/app/agents', 'sessionId', target.locator.resourceId)
}

const fileEntryProvider: SidebarShortcutProvider = {
  id: SIDEBAR_SHORTCUT_PROVIDER_IDS.FILE_ENTRY,
  validate: (target) =>
    validates(SIDEBAR_SHORTCUT_PROVIDER_IDS.FILE_ENTRY, target) &&
    FileEntryIdSchema.safeParse(target.locator.resourceId).success,
  resolveMany: (targets) =>
    resolvePaginatedTargets(
      targets,
      100,
      (ids) => dataApiService.get('/files/entries', { query: { ids, limit: ids.length } }),
      (entry) => entry.id,
      (entry) => ({
        label: entry.ext ? `${entry.name}.${entry.ext}` : entry.name,
        renderIcon: ({ glyphSize, active }) => (
          <SidebarIcon icon="fileEntry" active={active} size={glyphSize} strokeWidth={1.6} />
        )
      })
    ),
  subscribe: collectionSubscription('/files/entries'),
  activate(target, gateway) {
    if (!this.validate(target)) return
    gateway.openWorkspace({
      url: `/app/files?entryId=${encodeURIComponent(target.locator.resourceId)}`,
      title: target.locator.resourceId
    })
  },
  isActive: (target, navigation) =>
    isActiveResourceUrl(navigation.url, '/app/files', 'entryId', target.locator.resourceId)
}

const codeCliProvider: SidebarShortcutProvider = {
  id: SIDEBAR_SHORTCUT_PROVIDER_IDS.CODE_CLI,
  validate: (target) =>
    validates(SIDEBAR_SHORTCUT_PROVIDER_IDS.CODE_CLI, target) && CODE_CLI_TOOL_BY_ID.has(target.locator.resourceId),
  async resolveMany(targets) {
    return mapRequested(
      targets,
      CLI_TOOLS,
      (tool) => tool.value,
      (tool) => ({
        label: i18n.t(tool.label),
        renderIcon: renderLocalAgentShortcutIcon({ cliId: tool.value })
      })
    )
  },
  subscribe: (_targets, invalidate) => languageSubscription(invalidate),
  activate(target, gateway) {
    if (!this.validate(target)) return
    const tool = CODE_CLI_TOOL_BY_ID.get(target.locator.resourceId)
    if (!tool) return
    gateway.openWorkspace({
      url: `/settings/local-agents?tool=${encodeURIComponent(tool.value)}`,
      newTabUrl: `/app/local-agents?tool=${encodeURIComponent(tool.value)}`,
      title: i18n.t(tool.label)
    })
  },
  isActive: (target, navigation) => isActiveLocalAgentUrl(navigation.url, 'tool', target.locator.resourceId)
}

const localAgentProvider: SidebarShortcutProvider = {
  id: SIDEBAR_SHORTCUT_PROVIDER_IDS.LOCAL_AGENT,
  validate: (target) => validates(SIDEBAR_SHORTCUT_PROVIDER_IDS.LOCAL_AGENT, target),
  async resolveMany(targets) {
    const presets = mapRequested(
      targets,
      LOCAL_AGENT_PRESETS.filter((preset) => !preset.retired),
      (preset) => preset.id,
      (preset) => ({
        label: preset.name,
        renderIcon: renderLocalAgentShortcutIcon({ presetId: preset.id })
      })
    )
    const customTargets = targets.filter((target) => !presets.has(createSidebarShortcutId(target)))
    const custom = new Map<string, ResolvedShortcut>()
    if (customTargets.length > 0) {
      const { items } = await dataApiService.get('/local-runtimes')
      const byId = new Map(items.map((runtime) => [runtime.id, runtime]))
      for (const target of customTargets) {
        const runtime = byId.get(target.locator.resourceId)
        if (!runtime) continue
        custom.set(createSidebarShortcutId(target), {
          label: runtime.name,
          renderIcon: renderLocalAgentShortcutIcon({ presetId: runtime.presetId })
        })
      }
    }
    return new Map([...presets, ...custom])
  },
  subscribe: (_targets, invalidate) => {
    const stopLanguage = languageSubscription(invalidate)
    const stopData = dataApiService.onDataChanged('/local-runtimes', invalidate)
    return () => {
      stopLanguage()
      stopData()
    }
  },
  async activate(target, gateway) {
    if (!this.validate(target)) return
    const resource = (await this.resolveMany([target])).get(createSidebarShortcutId(target))
    if (!resource) return
    gateway.openWorkspace({
      url: `/settings/local-agents?id=${encodeURIComponent(target.locator.resourceId)}`,
      newTabUrl: `/app/local-agents?id=${encodeURIComponent(target.locator.resourceId)}`,
      title: resource.label
    })
  },
  isActive: (target, navigation) => isActiveLocalAgentUrl(navigation.url, 'id', target.locator.resourceId)
}

const pluginPageProvider: SidebarShortcutProvider = {
  id: SIDEBAR_SHORTCUT_PROVIDER_IDS.PLUGIN_PAGE,
  validate: (target) =>
    validates(SIDEBAR_SHORTCUT_PROVIDER_IDS.PLUGIN_PAGE, target) &&
    decodePluginPageShortcutResourceId(target.locator.resourceId) !== null,
  async resolveMany(targets) {
    const entries = uiPluginRegistry.getExtensions(appLaunchpadPageSlot)
    const result = new Map<string, ResolvedShortcut>()
    for (const target of targets) {
      const parsed = decodePluginPageShortcutResourceId(target.locator.resourceId)
      if (!parsed) continue
      const entry = entries.find(
        (candidate) => candidate.pluginId === parsed.pluginId && candidate.contribution.id === parsed.pageId
      )
      if (!entry) continue
      result.set(createSidebarShortcutId(target), {
        label: translatePluginNamespaceKey(entry.pluginId, entry.contribution.titleKey, undefined, i18n),
        renderIcon: ({ slotSize, glyphSize }) => (
          <PluginIcon
            icon={entry.contribution.icon}
            svgIcon={entry.contribution.svgIcon}
            variant="glyph"
            size={entry.contribution.icon ? glyphSize : slotSize}
            strokeWidth={1.6}
          />
        )
      })
    }
    return result
  },
  subscribe(targets, invalidate) {
    const targetNamespaces = new Set(
      targets
        .map((target) => decodePluginPageShortcutResourceId(target.locator.resourceId)?.pluginId)
        .filter((pluginId): pluginId is string => Boolean(pluginId))
        .map(getPluginI18nNamespace)
    )
    const unsubscribeRegistry = uiPluginRegistry.subscribe(invalidate)
    const unsubscribeLanguage = languageSubscription(invalidate)
    const store = (
      i18n as {
        store?: {
          on?: (event: string, listener: (_lng: unknown, ns: unknown) => void) => void
          off?: (event: string, listener: (_lng: unknown, ns: unknown) => void) => void
        }
      }
    ).store
    const handleResourceChange = (_lng: unknown, ns: unknown) => {
      if (typeof ns === 'string' && targetNamespaces.has(ns)) invalidate()
    }
    store?.on?.('added', handleResourceChange)
    store?.on?.('removed', handleResourceChange)
    return () => {
      unsubscribeRegistry()
      unsubscribeLanguage()
      store?.off?.('added', handleResourceChange)
      store?.off?.('removed', handleResourceChange)
    }
  },
  activate(target, gateway) {
    if (!this.validate(target)) return
    const parsed = decodePluginPageShortcutResourceId(target.locator.resourceId)
    if (!parsed) return
    const entry = uiPluginRegistry
      .getExtensions(appLaunchpadPageSlot)
      .find((candidate) => candidate.pluginId === parsed.pluginId && candidate.contribution.id === parsed.pageId)
    const url = buildPluginPageUrl(parsed.pluginId, parsed.pageId)
    const title = entry
      ? translatePluginNamespaceKey(entry.pluginId, entry.contribution.titleKey, undefined, i18n)
      : parsed.pageId
    gateway.openWorkspace({
      url,
      title,
      matchesCurrent: (tabUrl) => parseAppRouteUrl(tabUrl)?.pathname === url,
      matchesTab: (tabUrl) => parseAppRouteUrl(tabUrl)?.pathname === url
    })
  },
  isActive(target, navigation) {
    const parsed = decodePluginPageShortcutResourceId(target.locator.resourceId)
    if (!parsed) return false
    const activePathname = parseAppRouteUrl(navigation.url)?.pathname ?? ''
    const activeTarget = parsePluginPagePathname(activePathname)
    return activeTarget?.pluginId === parsed.pluginId && activeTarget?.pageId === parsed.pageId
  }
}

export const CORE_SIDEBAR_SHORTCUT_PROVIDERS: readonly SidebarShortcutProvider[] = [
  appProvider,
  {
    id: SIDEBAR_SHORTCUT_PROVIDER_IDS.LAUNCHPAD,
    validate: (target) => isLaunchpadSidebarShortcut(target) && target.activationId === undefined,
    async resolveMany(targets) {
      return new Map(
        targets.map((target) => [
          createSidebarShortcutId(target),
          {
            label: i18n.t('title.launchpad'),
            renderIcon: ({ glyphSize }) => <Plus size={glyphSize} strokeWidth={1.6} />
          }
        ])
      )
    },
    activate: (_target, gateway) => gateway.openWorkspace({ url: LAUNCHPAD_URL, title: i18n.t('title.launchpad') }),
    subscribe: (_targets, invalidate) => languageSubscription(invalidate),
    isActive: (_target, navigation) => navigation.url === LAUNCHPAD_URL
  },
  miniAppProvider,
  agentProvider,
  assistantProvider,
  knowledgeBaseProvider,
  topicProvider,
  agentSessionProvider,
  fileEntryProvider,
  codeCliProvider,
  localAgentProvider,
  pluginPageProvider
]
function resourceIconSubscription(
  endpoint: '/agents' | '/assistants',
  iconPreference: 'agent.icon_type' | 'assistant.icon_type'
): NonNullable<SidebarShortcutProvider['subscribe']> {
  return (_targets, invalidate) => {
    const cleanups = [
      dataApiService.onDataChanged(endpoint, invalidate),
      preferenceService.subscribeChange(iconPreference)(invalidate),
      preferenceService.subscribeChange('chat.default_model_id')(invalidate)
    ]
    return () => cleanups.forEach((cleanup) => cleanup())
  }
}
