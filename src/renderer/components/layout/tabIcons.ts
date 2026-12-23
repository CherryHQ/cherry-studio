import {
  Activity,
  Blocks,
  Bot,
  Code,
  Clock,
  FileSearch,
  Folder,
  Globe,
  Languages,
  LayoutGrid,
  MessageCircle,
  MousePointerClick,
  NotepadText,
  Palette,
  Rocket,
  ScanSearch,
  Settings,
  Sparkles
} from 'lucide-react'

import { appLaunchpadPageSlot } from '@cherrystudio/plugin-sdk/ui'
import { SIDEBAR_ICON_COMPONENTS } from '@renderer/components/app/sidebarIcons'
import { createPluginIconComponent } from '@renderer/components/plugins/PluginIcon'
import { parsePluginPagePathname } from '@renderer/components/plugins/pluginPageRoute'
import type { Tab } from '@renderer/hooks/tab'
import { uiPluginRegistry } from '@renderer/services/plugins/uiPluginRegistry'
import { parseAppRouteUrl } from '@renderer/utils/appRouteUrl'

export type IconComponent = React.FC<{ size?: number; strokeWidth?: number; className?: string }>

// ─── Route → Icon mapping ─────────────────────────────────────────────────────

export const ROUTE_ICONS: Record<string, IconComponent> = {
  '/app/chat': MessageCircle,
  '/app/browser': Globe,
  '/app/agents': MousePointerClick,
  '/app/personal-assistant': SIDEBAR_ICON_COMPONENTS.personal_assistant,
  '/app/projects': SIDEBAR_ICON_COMPONENTS.projects,
  '/app/scheduled-tasks': Clock,
  '/app/paintings': Palette,
  '/app/marketplace': SIDEBAR_ICON_COMPONENTS.marketplace,
  '/app/translate': Languages,
  '/app/mini-app': LayoutGrid,
  '/app/launchpad': Rocket,
  '/app/api-gateway': SIDEBAR_ICON_COMPONENTS.api_gateway,
  '/app/phone-remote': SIDEBAR_ICON_COMPONENTS.phone_remote,
  '/app/usage': Activity,
  '/app/archive': SIDEBAR_ICON_COMPONENTS.archive,
  '/app/knowledge': FileSearch,
  '/app/file-preview': ScanSearch,
  '/app/files': Folder,
  '/app/code': Code,
  '/app/local-agents': Bot,
  '/app/notes': NotepadText,
  '/app/release-notes': Sparkles,
  '/settings': Settings
}

export function getTabIcon(tab: Tab): IconComponent {
  if (tab.type === 'webview') return Globe
  const pathname = parseAppRouteUrl(tab.url)?.pathname ?? '/'
  const pluginTarget = parsePluginPagePathname(pathname)
  if (pluginTarget) {
    const entry = uiPluginRegistry
      .getExtensions(appLaunchpadPageSlot)
      .find((item) => item.pluginId === pluginTarget.pluginId && item.contribution.id === pluginTarget.pageId)
    return entry ? createPluginIconComponent(entry.contribution) : Blocks
  }
  const segments = pathname.split('/').filter(Boolean)
  const key = segments[0] === 'app' && segments.length >= 2 ? '/app/' + segments[1] : '/' + (segments[0] || '')
  return ROUTE_ICONS[key] || MessageCircle
}
