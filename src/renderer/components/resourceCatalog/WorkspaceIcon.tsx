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
import { useCallback, useState } from 'react'

import { useWorkspaceIcon } from '@renderer/hooks/agent/useWorkspaceIcon'
import { workspaceIconService } from '@renderer/services/WorkspaceIconService'
import { cn } from '@renderer/utils/style'
import { parseWorkspaceIcon, PROJECT_ICON_MARKER, type WorkspaceIconId } from '@shared/data/api/schemas/agentWorkspaces'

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
  readonly workspaceId?: string
  readonly current?: boolean
  readonly open?: boolean
  readonly size?: number
  readonly className?: string
}

function getWorkspaceLucideIcon(id: WorkspaceIconId, open?: boolean) {
  return id === 'folder' && open ? FolderOpen : WORKSPACE_LUCIDE_ICONS[id]
}

function ProjectFileIcon({ icon, workspaceId, current, size, open, className }: WorkspaceIconProps) {
  const [visible, setVisible] = useState(false)
  const [failed, setFailed] = useState<string>()
  const watch = useCallback((node: HTMLSpanElement | null) => {
    if (!node) return
    return workspaceIconService.observe(node, setVisible)
  }, [])
  const thumbnail = useWorkspaceIcon(visible ? workspaceId : undefined, { current, icon: icon ?? null })?.thumbnail
  const Fallback = getWorkspaceLucideIcon('folder', open)
  return (
    <span
      ref={watch}
      aria-hidden="true"
      style={{ width: size, height: size }}
      className={cn('inline-flex shrink-0 items-center justify-center', className)}>
      {thumbnail && failed !== thumbnail ? (
        <img
          src={thumbnail}
          alt=""
          width={size}
          height={size}
          className="size-full object-contain"
          onError={() => setFailed(thumbnail)}
        />
      ) : (
        <Fallback size={size} style={{ width: size, height: size }} />
      )}
    </span>
  )
}

export function WorkspaceIcon({ icon, workspaceId, current, open = false, size = 16, className }: WorkspaceIconProps) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null)
  const parsed = parseWorkspaceIcon(icon)
  if (workspaceId && (!icon || icon === PROJECT_ICON_MARKER)) {
    return (
      <ProjectFileIcon
        icon={icon}
        workspaceId={workspaceId}
        current={current}
        size={size}
        open={open}
        className={className}
      />
    )
  }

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

  const Icon = getWorkspaceLucideIcon(parsed?.kind === 'lucide' ? parsed.id : 'folder', open)
  return (
    <Icon aria-hidden="true" size={size} style={{ width: size, height: size }} className={cn('shrink-0', className)} />
  )
}
