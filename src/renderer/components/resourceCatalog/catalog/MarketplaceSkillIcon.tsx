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
  Workflow,
  Wrench
} from 'lucide-react'

import { Avatar, AvatarFallback, AvatarImage } from '@cherrystudio/ui'
import type { MarketplaceSkill } from '@shared/types/skillMarketplace'
import { buildGithubSkillResult, parseSkillSourceUrl } from '@shared/utils/skillMarketplace'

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

/** GitHub avatar of the repository owner a skill was installed from, when the source names one. */
export function getSkillSourceAvatarUrl(sourceUrl: string | null | undefined): string | null {
  if (!sourceUrl) return null
  let owner = buildGithubSkillResult(sourceUrl)?.author
  const source = owner ? null : parseSkillSourceUrl(sourceUrl)
  if (source?.sourceRegistry === 'skills.sh' || source?.sourceRegistry === 'claude-plugins.dev') {
    owner = source.installSource.slice(source.installSource.indexOf(':') + 1).split('/')[0]
  }
  return owner ? `https://github.com/${owner}.png?size=96` : null
}

export function MarketplaceSkillIcon({
  skill,
  large = false,
  size
}: {
  skill: Pick<MarketplaceSkill, 'icon' | 'sourceUrl'>
  large?: boolean
  size?: 'sm' | 'md' | 'lg'
}) {
  const resolvedSize = size ?? (large ? 'lg' : 'md')
  const boxClass =
    resolvedSize === 'sm' ? 'size-8 rounded-lg' : resolvedSize === 'lg' ? 'size-11 rounded-xl' : 'size-10 rounded-xl'
  const iconClass = resolvedSize === 'sm' ? 'size-4' : resolvedSize === 'lg' ? 'size-6' : 'size-5'
  const Icon = skill.icon && Object.hasOwn(icons, skill.icon) ? icons[skill.icon as keyof typeof icons] : Sparkles
  const source = skill.sourceUrl ? parseSkillSourceUrl(skill.sourceUrl) : null
  const avatarUrl =
    source?.sourceRegistry === 'skills.sh' || source?.sourceRegistry === 'claude-plugins.dev'
      ? getSkillSourceAvatarUrl(skill.sourceUrl)
      : null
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
  return (
    <div
      className={`flex shrink-0 items-center justify-center border border-border-subtle bg-background text-muted-foreground ${boxClass}`}>
      <Icon className={iconClass} strokeWidth={1.5} aria-hidden="true" />
    </div>
  )
}
