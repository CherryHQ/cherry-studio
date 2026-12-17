import DOMPurify from 'dompurify'
import { Puzzle } from 'lucide-react'
import { type RefObject, useMemo, useRef } from 'react'

import { type PluginIconComponent, PluginScopeProvider, useHostActions } from '@cherrystudio/plugin-sdk/ui'
import {
  agentRightPanelSlot,
  AgentSessionPluginProvider,
  useAgentSessionActions,
  type AgentRightPanelSlotContribution,
  type AgentSessionScope
} from '@cherrystudio/plugin-sdk/ui/agent'
import { loggerService } from '@logger'
import type { RightPanelCapability, RightPanelComponentProps } from '@renderer/components/chat/panes/Shell'
import { ErrorBoundary } from '@renderer/components/ErrorBoundary'
import {
  uiPluginRegistry,
  usePluginNamespaceTranslation,
  type RegisteredExtension,
  type UiPluginRegistry,
  useUiPluginRegistrySnapshot
} from '@renderer/services/plugins/uiPluginRegistry'

import { createPluginIconComponent } from './PluginIcon'
import { PluginPanelSessionContext } from './PluginSessionHost'

function PluginPanelTitle({ pluginId, titleKey }: { readonly pluginId: string; readonly titleKey: string }) {
  const { t } = usePluginNamespaceTranslation(pluginId)
  return <>{t(titleKey)}</>
}

function PanelActions({ scope, children }: { scope: AgentSessionScope; children: React.ReactNode }) {
  const actions = useAgentSessionActions()
  const host = useHostActions()
  return (
    <AgentSessionPluginProvider
      scope={scope}
      actions={{
        ...actions,
        sendAgentPrompt: (text, options) => host.sendMessage({ text, sessionId: options?.sessionId ?? scope.sessionId })
      }}>
      {children}
    </AgentSessionPluginProvider>
  )
}

const logger = loggerService.withContext('PluginRightPanel')

function SandboxedPanel({ title, html }: { title: string; html: string }) {
  const document = useMemo(() => {
    const body = DOMPurify.sanitize(html, {
      ALLOWED_TAGS: [
        'h1',
        'h2',
        'h3',
        'p',
        'pre',
        'code',
        'ul',
        'ol',
        'li',
        'b',
        'strong',
        'i',
        'em',
        'br',
        'hr',
        'table',
        'thead',
        'tbody',
        'tr',
        'td',
        'th',
        'blockquote'
      ],
      ALLOWED_ATTR: [],
      ALLOW_DATA_ATTR: false,
      ALLOW_ARIA_ATTR: false
    })
    return `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; base-uri 'none'; form-action 'none'"><body>${body}</body>`
  }, [html])
  return (
    <iframe className="size-full border-0" title={title} sandbox="" referrerPolicy="no-referrer" srcDoc={document} />
  )
}

export interface PluginRightPanelLauncherMeta {
  readonly id: string
  readonly pluginId: string
  readonly titleKey?: string
  readonly icon: PluginIconComponent
  readonly defaultOrder: number
}

export interface PluginRightPanelCapability<TScope> extends RightPanelCapability<TScope> {
  readonly pluginId: string
  readonly contributionId: string
  readonly titleKey?: string
  readonly launcher?: PluginRightPanelLauncherMeta
}

function createPluginRightPanelCapability<TScope>(
  entry: RegisteredExtension<AgentRightPanelSlotContribution>,
  toSessionScopeRef: RefObject<(scope: TScope) => AgentSessionScope | null>
): PluginRightPanelCapability<TScope> {
  const view = entry.contribution.view ?? ({ mode: 'component', component: entry.contribution.component } as const)

  function PluginRightPanelSlotWrapper({ active, panelId, scope }: RightPanelComponentProps<TScope>) {
    const sessionScope = toSessionScopeRef.current(scope)
    if (!sessionScope) return null
    return (
      <ErrorBoundary>
        <PluginScopeProvider pluginId={entry.pluginId}>
          {view.mode === 'component' ? (
            <PluginPanelSessionContext value={active ? sessionScope.sessionId : null}>
              <PanelActions scope={sessionScope}>
                <view.component active={active} panelId={panelId} scope={sessionScope} />
              </PanelActions>
            </PluginPanelSessionContext>
          ) : view.mode === 'declarative' ? (
            <div className="p-3 whitespace-pre-wrap">{view.entry}</div>
          ) : (
            <SandboxedPanel title={panelId} html={view.entry} />
          )}
        </PluginScopeProvider>
      </ErrorBoundary>
    )
  }

  const launcherIcon =
    entry.contribution.icon ??
    (entry.contribution.svgIcon
      ? createPluginIconComponent({ svgIcon: entry.contribution.svgIcon }, { prefer: 'svgIcon' })
      : entry.contribution.id.startsWith('plugin.')
        ? Puzzle
        : undefined)
  const launcher = launcherIcon
    ? {
        id: entry.contribution.id,
        pluginId: entry.pluginId,
        titleKey: entry.contribution.titleKey,
        icon: launcherIcon,
        defaultOrder: entry.contribution.order ?? 100
      }
    : undefined

  return {
    pluginId: entry.pluginId,
    contributionId: entry.contribution.id,
    titleKey: entry.contribution.titleKey,
    launcher,
    component: PluginRightPanelSlotWrapper,
    widthPreset: entry.contribution.widthPreset,
    resolve: (scope) => {
      const sessionScope = toSessionScopeRef.current(scope)
      if (!sessionScope) return null
      let resolved: ReturnType<AgentRightPanelSlotContribution['resolve']>
      try {
        resolved = entry.contribution.resolve(sessionScope)
      } catch (err) {
        logger.warn(`Plugin "${entry.pluginId}" right-panel resolver "${entry.contribution.id}" threw`, {
          error: err instanceof Error ? err.message : String(err)
        })
        return null
      }
      if (!resolved) return null
      return {
        id: entry.contribution.id,
        whenHidden:
          view.mode === 'component'
            ? entry.contribution.whenHidden
            : view.mode === 'webview'
              ? (view.whenHidden ?? 'close')
              : 'close',
        instanceKey: resolved.instanceKey,
        title:
          resolved.title ??
          (entry.contribution.titleKey ? (
            <PluginPanelTitle pluginId={entry.pluginId} titleKey={entry.contribution.titleKey} />
          ) : (
            entry.contribution.id
          )),
        readiness: resolved.readiness,
        headerMode: resolved.headerMode,
        canMaximize: resolved.canMaximize
      }
    }
  }
}

export function usePluginRightPanelCapabilities<TScope>(
  toSessionScope: (scope: TScope) => AgentSessionScope | null,
  registry: UiPluginRegistry = uiPluginRegistry
): readonly PluginRightPanelCapability<TScope>[] {
  const snapshot = useUiPluginRegistrySnapshot(registry)
  const toSessionScopeRef = useRef(toSessionScope)
  toSessionScopeRef.current = toSessionScope
  // Preserve React component identity when unrelated plugin changes rebuild the slot index.
  const adapters = useMemo(
    () => new WeakMap<RegisteredExtension<AgentRightPanelSlotContribution>, PluginRightPanelCapability<TScope>>(),
    []
  )
  return useMemo(() => {
    void snapshot.version
    return registry.getExtensions(agentRightPanelSlot).map((entry) => {
      const current = adapters.get(entry)
      if (current) return current
      const adapter = createPluginRightPanelCapability(entry, toSessionScopeRef)
      adapters.set(entry, adapter)
      return adapter
    })
  }, [adapters, registry, snapshot.version])
}
