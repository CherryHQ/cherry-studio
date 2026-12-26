import {
  BookOpen,
  Bot,
  Box,
  Briefcase,
  Camera,
  Cloud,
  Code,
  Compass,
  Cpu,
  Database,
  FileText,
  Flame,
  FlaskConical,
  Folder,
  FolderOpen,
  Gamepad2,
  Globe,
  GraduationCap,
  Layers,
  type LucideIcon,
  Music,
  Package,
  Palette,
  Rocket,
  Server,
  Shield,
  Smartphone,
  Sparkles,
  Terminal,
  Wrench
} from 'lucide-react'
import { useState } from 'react'

import { cn } from '@renderer/utils/style'
import { parseWorkspaceIcon, type WorkspaceIconId } from '@shared/data/api/schemas/agentWorkspaces'

export const WORKSPACE_LUCIDE_ICONS: Record<WorkspaceIconId, LucideIcon> = {
  folder: Folder,
  code: Code,
  terminal: Terminal,
  globe: Globe,
  database: Database,
  cpu: Cpu,
  rocket: Rocket,
  'book-open': BookOpen,
  briefcase: Briefcase,
  layers: Layers,
  package: Package,
  sparkles: Sparkles,
  bot: Bot,
  'file-text': FileText,
  palette: Palette,
  'flask-conical': FlaskConical,
  shield: Shield,
  server: Server,
  smartphone: Smartphone,
  'gamepad-2': Gamepad2,
  music: Music,
  camera: Camera,
  'graduation-cap': GraduationCap,
  wrench: Wrench,
  cloud: Cloud,
  box: Box,
  compass: Compass,
  flame: Flame
}

export interface WorkspaceIconProps {
  readonly icon?: string | null
  readonly open?: boolean
  readonly size?: number
  readonly className?: string
}

export function WorkspaceIcon({ icon, open = false, size = 16, className }: WorkspaceIconProps) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null)
  const parsed = parseWorkspaceIcon(icon)

  if (parsed?.kind === 'url' && failedUrl !== parsed.url) {
    return (
      <img
        src={parsed.url}
        alt=""
        aria-hidden="true"
        referrerPolicy="no-referrer"
        width={size}
        height={size}
        style={{ width: size, height: size }}
        onError={() => setFailedUrl(parsed.url)}
        className={cn('shrink-0 rounded-[4px] object-cover', className)}
      />
    )
  }

  if (parsed?.kind === 'emoji') {
    return (
      <span
        aria-hidden="true"
        data-workspace-icon-emoji={parsed.value}
        style={{
          width: size,
          height: size,
          fontSize: Math.max(10, Math.round(size * 0.85)),
          lineHeight: 1
        }}
        className={cn('inline-flex shrink-0 items-center justify-center select-none', className)}>
        {parsed.value}
      </span>
    )
  }

  if (parsed?.kind === 'lucide') {
    const Icon = parsed.id === 'folder' && open ? FolderOpen : WORKSPACE_LUCIDE_ICONS[parsed.id]
    return (
      <Icon
        aria-hidden="true"
        size={size}
        style={{ width: size, height: size }}
        className={cn('shrink-0', className)}
      />
    )
  }

  const DefaultFolderIcon = open ? FolderOpen : Folder
  return (
    <DefaultFolderIcon
      aria-hidden="true"
      size={size}
      style={{ width: size, height: size }}
      className={cn('shrink-0', className)}
    />
  )
}
