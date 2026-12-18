import {
  BookOpen,
  Bot,
  Brain,
  Code,
  Cpu,
  Database,
  FileText,
  Palette,
  Sparkles,
  Terminal,
  ToolCase,
  Workflow,
  Wrench
} from 'lucide-react'

import { Avatar, AvatarFallback, AvatarImage } from '@cherrystudio/ui'
import { getSkillSourceAvatarUrl } from '@renderer/utils/skillSourceAvatar'
import type { MarketplaceSkill } from '@shared/types/skillMarketplace'
import { parseSkillSourceUrl } from '@shared/utils/skillMarketplace'

const icons = {
  bot: Bot,
  brain: Brain,
  code: Code,
  cpu: Cpu,
  database: Database,
  'file-text': FileText,
  'book-open': BookOpen,
  palette: Palette,
  sparkles: Sparkles,
  terminal: Terminal,
  workflow: Workflow,
  wrench: Wrench
}

/** First letter or digit of a name, for icon-less tiles. */
export function getMonogram(name: string): string {
  return ([...name.replace(/^[^\p{L}\p{N}]+/u, '')][0] ?? '?').toLocaleUpperCase()
}

export function MarketplaceSkillIcon({
  skill,
  name,
  large = false,
  size
}: {
  skill: Pick<MarketplaceSkill, 'icon' | 'sourceUrl'> & { githubRepoUrl?: string | null }
  /** When given, icon-less skills show its monogram instead of the generic sparkles. */
  name?: string
  large?: boolean
  size?: 'sm' | 'md' | 'lg'
}) {
  const resolvedSize = size ?? (large ? 'lg' : 'md')
  const boxClass =
    resolvedSize === 'sm' ? 'size-8 rounded-lg' : resolvedSize === 'lg' ? 'size-11 rounded-xl' : 'size-10 rounded-xl'
  const iconClass = resolvedSize === 'sm' ? 'size-4' : resolvedSize === 'lg' ? 'size-6' : 'size-5'
  const Icon = skill.icon && Object.hasOwn(icons, skill.icon) ? icons[skill.icon as keyof typeof icons] : ToolCase
  const source = skill.sourceUrl ? parseSkillSourceUrl(skill.sourceUrl) : null
  const avatarUrl =
    getSkillSourceAvatarUrl(skill.githubRepoUrl ?? null) ??
    (source?.sourceRegistry === 'skills.sh' || source?.sourceRegistry === 'claude-plugins.dev'
      ? getSkillSourceAvatarUrl(skill.sourceUrl)
      : null)
  if (!skill.icon && avatarUrl) {
    return (
      <Avatar className={boxClass} aria-hidden="true">
        <AvatarImage src={avatarUrl} alt="" />
        <AvatarFallback className="rounded-[inherit] bg-background-subtle text-muted-foreground">
          <Icon className={iconClass} strokeWidth={1.5} />
        </AvatarFallback>
      </Avatar>
    )
  }
  const monogram = name && !(skill.icon && Object.hasOwn(icons, skill.icon)) ? getMonogram(name) : null
  return (
    <div
      className={`flex shrink-0 items-center justify-center border border-border-subtle bg-background text-muted-foreground ${boxClass}`}>
      {monogram ? (
        <span aria-hidden="true" className={resolvedSize === 'sm' ? 'text-sm font-medium' : 'text-base font-medium'}>
          {monogram}
        </span>
      ) : (
        <Icon className={iconClass} strokeWidth={1.5} aria-hidden="true" />
      )}
    </div>
  )
}
