import { application } from '@application'
import { WindowType } from '@main/core/window/types'
import { AGENT_WORKSPACE_TYPE } from '@shared/data/api/schemas/agentWorkspaces'
import { isSettingsPath } from '@shared/data/types/settingsPath'
import type { WindowId } from '@shared/ipc/types'
import { isAgentSelectionAction, SelectionActionSchema } from '@shared/types/selection'
import type { SubWindowInitData } from '@shared/types/subWindow'
import { CONVERSATION_ROUTES } from '@shared/utils/conversationRoute'
import { resolveAgentSelectionAction } from '@shared/utils/selectionAction'

export function workspaceIconAccess(senderId: WindowId | null, workspaceId?: string): 'editor' | 'viewer' | null {
  if (!senderId) return null
  const wm = application.get('WindowManager')
  const win = wm.getWindow(senderId)
  if (
    !win ||
    win.isDestroyed() ||
    win.webContents.isDestroyed() ||
    win.webContents.isCrashed() ||
    win.webContents.getType() !== 'window'
  ) {
    return null
  }

  const type = wm.getWindowType(senderId)
  if (type === WindowType.Main) return 'editor'
  if (type === WindowType.SubWindow) {
    const init = wm.getInitData(senderId) as SubWindowInitData | null
    if (init?.type !== 'route' || typeof init.url !== 'string' || !/^\/[^/]/.test(init.url)) return null
    // Match the route after URL normalization, including dot segments and an optional trailing slash.
    const route = URL.parse(init.url, 'app:/')
    if (!route || route.host) return null
    const path = route.pathname.replace(/\/$/, '')
    if (path === '/app/scheduled-tasks' || isSettingsPath(path)) return 'viewer'
    return path === CONVERSATION_ROUTES.agent.path ? 'editor' : null
  }
  if (type !== WindowType.SelectionAgent || !workspaceId) return null
  return selectionWorkspace(senderId) === workspaceId ? 'viewer' : null
}

function selectionWorkspace(senderId: WindowId) {
  const initial = SelectionActionSchema.safeParse(application.get('WindowManager').getInitData(senderId)).data
  if (!initial || !isAgentSelectionAction(initial)) return null

  // A live selection window follows rebindings in settings, just like SelectionAgentWindow.
  const items = application.get('PreferenceService').get('feature.selection.action_items') ?? []
  const { agentWorkspace } = resolveAgentSelectionAction(initial, items)
  return agentWorkspace?.type === AGENT_WORKSPACE_TYPE.USER ? agentWorkspace.workspaceId : null
}

/** A pooled window or a new document must not inherit the old document's subscriptions. */
export function watchWorkspaceIconDocument(id: WindowId, disconnect: () => void) {
  const wm = application.get('WindowManager')
  const contents = wm.getWindow(id)?.webContents
  const binding = wm.getWindowType(id) === WindowType.SelectionAgent ? selectionWorkspace(id) : null
  const stopWatching =
    binding &&
    application.get('PreferenceService').subscribeChange('feature.selection.action_items', () => {
      if (selectionWorkspace(id) !== binding) disconnect()
    })
  const navigate = (event: Electron.WebContentsDidStartNavigationEventParams) => {
    if (event.isMainFrame && !event.isSameDocument) disconnect()
  }
  contents?.on('render-process-gone', disconnect)
  contents?.on('did-start-navigation', navigate)
  return () => {
    if (stopWatching) stopWatching()
    contents?.removeListener('render-process-gone', disconnect)
    contents?.removeListener('did-start-navigation', navigate)
  }
}
