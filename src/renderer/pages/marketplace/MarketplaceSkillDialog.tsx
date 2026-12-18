import { Check, Download, ExternalLink, Loader2, Package, Sparkles } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import useSWR, { useSWRConfig } from 'swr'

import { Button, Dialog, Input, Skeleton } from '@cherrystudio/ui'
import { useSkillMemberSelection } from '@renderer/hooks/useSkills'
import { ipcApi } from '@renderer/ipc'
import { openExternalWebsite } from '@renderer/services/website'
import type { MarketplaceInstallResult, MarketplaceSkill } from '@shared/types/skillMarketplace'
import { localizeMarketplaceText } from '@shared/utils/cherrySkillMarketplace'

import {
  SkillMemberRow,
  MarketplaceDetailBody,
  MarketplaceDetailContent,
  MarketplaceDetailFooter,
  MarketplaceDetailHeader,
  MarketplaceDetailProperties
} from './MarketplaceComponents'
import { MARKETPLACE_CATEGORY_KEYS } from './marketplaceLabels'
import { MarketplaceSkillIcon } from './MarketplaceSkillIcon'

// Curated long descriptions append labelled paragraphs (Chinese labels in every language).
const LONG_DESCRIPTION_FIELD = /^(推荐理由|分类|推荐来源|中文适配|Stars|来源)\s*[:：]\s*([\s\S]*)$/

/** Splits a curated long description into its free-text intro and labelled fields. */
export function parseSkillLongDescription(value: string) {
  const fields: Record<string, string> = {}
  const intro: string[] = []
  for (const paragraph of value.split(/\n{2,}/)) {
    const match = paragraph.trim().match(LONG_DESCRIPTION_FIELD)
    if (match) fields[match[1]] = match[2].trim()
    else if (paragraph.trim()) intro.push(paragraph.trim())
  }
  return { intro: intro.join('\n\n'), fields }
}

type Props = {
  skill: MarketplaceSkill | null
  fetchDetail?: boolean
  descriptionLoading?: boolean
  retryDescription?: () => void
  open: boolean
  onOpenChange: (open: boolean) => void
  onReturnFocus: () => void
  installedCount: number
  installedComplete?: boolean
  installing: boolean
  installedLoading: boolean
  failures: MarketplaceInstallResult['failed']
  installedPaths?: ReadonlySet<string>
  onMembers?: (skill: MarketplaceSkill) => void
  onInstall: (skill: MarketplaceSkill, memberPaths?: string[]) => void
}

export function MarketplaceSkillDialog({
  skill,
  fetchDetail = true,
  descriptionLoading,
  retryDescription,
  open,
  onOpenChange,
  onReturnFocus,
  installedCount,
  installedComplete,
  installing,
  installedLoading,
  failures,
  installedPaths,
  onMembers,
  onInstall
}: Props) {
  const { t, i18n } = useTranslation()
  const { selected, toggle } = useSkillMemberSelection()
  const [query, setQuery] = useState('')
  const [expanded, setExpanded] = useState<string | null>(null)
  const { mutate: mutateCache } = useSWRConfig()
  const {
    data: detail,
    error,
    isLoading,
    mutate
  } = useSWR(
    open && skill && fetchDetail
      ? skill.subscription
        ? ['skill.subscription.detail', skill.subscription.sourceId, skill.id]
        : ['skill.marketplace.detail', skill.id]
      : null,
    () =>
      skill!.subscription
        ? ipcApi.request('skill.subscription.detail', { sourceId: skill!.subscription.sourceId, itemId: skill!.id })
        : ipcApi.request('skill.marketplace.detail', { id: skill!.id }),
    {
      revalidateOnFocus: false,
      shouldRetryOnError: false,
      onSuccess: (result) => {
        if (!skill?.subscription) {
          onMembers?.(result)
          return
        }
        const { id, members, membersKnown, isCollection } = result
        void mutateCache<MarketplaceSkill[]>(
          ['skill.subscription.catalog', skill.subscription.sourceId],
          (items) => items?.map((item) => (item.id === id ? { ...item, members, membersKnown, isCollection } : item)),
          { revalidate: false }
        )
      }
    }
  )
  if (!skill) return null
  const item = detail ?? skill
  const text = (value: { en: string; zh: string | null }) => localizeMarketplaceText(value, i18n.language)
  const installed = installedComplete ?? (item.members.length > 0 && installedCount === item.members.length)
  const collection = fetchDetail && !item.subscription && item.isCollection
  const selectable = collection && item.membersKnown && item.members.length > 0
  const available = selectable ? item.members.filter((m) => !installedPaths?.has(m.path)) : []
  const paths = available.filter((m) => selected.has(m.path)).map((m) => m.path)
  const term = query.trim().toLowerCase()
  const visible = term
    ? item.members.filter((m) => m.name.toLowerCase().includes(term) || m.path.toLowerCase().includes(term))
    : item.members
  const choices = visible.filter((m) => !installedPaths?.has(m.path)).map((m) => m.path)
  const all = choices.length > 0 && choices.every((path) => selected.has(path))
  const source = item.githubRepoUrl || item.sourceUrl
  const validSource = source && /^https?:\/\//i.test(source) ? source : null
  const date = new Date(item.releaseDate)
  const published = Number.isNaN(date.getTime())
    ? item.releaseDate
    : new Intl.DateTimeFormat(i18n.resolvedLanguage, { dateStyle: 'medium' }).format(date)
  const language = [detail?.longDescription.zh, detail?.longDescription.en]
    .map((description) => description?.match(/^\s*中文适配[：:][ \t]*([^\r\n]*)/m)?.[1].trim())
    .find(Boolean)
  const { intro, fields } = parseSkillLongDescription(detail ? text(detail.longDescription) : '')
  const compact = new Intl.NumberFormat(i18n.resolvedLanguage, { notation: 'compact' })
  const stars = Number(fields.Stars) || 0
  const category = MARKETPLACE_CATEGORY_KEYS[item.domain] ? t(MARKETPLACE_CATEGORY_KEYS[item.domain]) : item.domain
  const author = item.author.replace(/^@/, '')
  const details = [
    [t('marketplace.recommended_by'), fields.推荐来源 && fields.推荐来源 !== author ? fields.推荐来源 : ''],
    [t('common.language'), language ?? ''],
    [t('marketplace.version'), stars ? item.version : ''],
    [t('marketplace.tags'), fields.分类 && fields.分类 !== category ? fields.分类 : '']
  ].filter(([, value]) => value)

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <MarketplaceDetailContent
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          onReturnFocus()
        }}>
        <MarketplaceDetailHeader
          name={text(item.name)}
          description={text(item.description) || text(item.name)}
          type={t('marketplace.type.skill')}
          category={category}
          icon={<MarketplaceSkillIcon skill={item} name={text(item.name)} large />}>
          {author ? <p className="mt-0.5 truncate text-xs leading-5 text-muted-foreground">@{author}</p> : null}
        </MarketplaceDetailHeader>

        <MarketplaceDetailBody>
          <MarketplaceDetailProperties
            items={[
              {
                label: t('marketplace.downloads'),
                value: item.downloads === null ? '' : compact.format(item.downloads)
              },
              stars
                ? { label: t('marketplace.stars'), value: compact.format(stars) }
                : { label: t('marketplace.version'), value: item.version },
              { label: t('marketplace.published'), value: published }
            ]}
          />
          <p className="whitespace-pre-wrap wrap-anywhere text-[13px] leading-5.5 text-foreground">
            {intro || text(item.description)}
          </p>
          {fields.推荐理由 ? (
            <div className="rounded-lg bg-background-subtle px-3 py-2.5 text-[13px] leading-5.5 text-foreground">
              <div className="mb-0.5 text-xs text-muted-foreground">{t('marketplace.recommendation')}</div>
              {fields.推荐理由}
            </div>
          ) : null}
          {details.length ? (
            <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-xs">
              {details.map(([label, value]) => (
                <div key={label} className="contents">
                  <dt className="text-foreground-tertiary">{label}</dt>
                  <dd className="min-w-0 wrap-anywhere text-foreground">{value}</dd>
                </div>
              ))}
            </dl>
          ) : null}
          {isLoading || descriptionLoading ? (
            <div role="status" aria-label={t('common.loading')} className="space-y-2">
              <Skeleton className="h-4 w-full" />
              <Skeleton className="h-4 w-5/6" />
              <Skeleton className="h-4 w-2/3" />
            </div>
          ) : null}
          {error || retryDescription ? (
            <div role="alert" className="flex items-center justify-between gap-3 text-sm text-error">
              {t('marketplace.load_failed')}
              <Button variant="outline" size="sm" onClick={retryDescription ?? (() => void mutate())}>
                {t('common.retry')}
              </Button>
            </div>
          ) : null}

          <section className="space-y-2">
            <h3 className="flex items-center gap-2 text-xs font-medium">
              <Package className="size-3.5 text-foreground-tertiary" />
              {t('marketplace.included_skills', { total: item.membersKnown ? item.members.length : '—' })}
            </h3>
            {selectable ? (
              <div className="space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <Input
                    type="search"
                    aria-label={t('library.skill_marketplace.search_label')}
                    placeholder={t('library.skill_marketplace.search_placeholder')}
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                  />
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={installing || installedLoading || !choices.length}
                    onClick={() => toggle(choices, !all)}>
                    {all ? t('common.clear') : t('common.select_all')}
                  </Button>
                </div>
                {!visible.length && (
                  <p className="py-4 text-center text-sm text-muted-foreground">
                    {t('library.skill_marketplace.no_results_title')}
                  </p>
                )}
                {visible.map((m) => (
                  <SkillMemberRow
                    key={m.path}
                    name={m.name}
                    description={m.description}
                    installed={Boolean(installedPaths?.has(m.path))}
                    disabled={installing || installedLoading}
                    checked={selected.has(m.path)}
                    onCheck={(checked) => toggle([m.path], checked)}
                    expanded={expanded === m.path}
                    onExpand={() => setExpanded(expanded === m.path ? null : m.path)}
                  />
                ))}
              </div>
            ) : (
              <div className="grid grid-cols-2 gap-2">
                {item.members.map((member) => (
                  <div
                    key={member.path}
                    className="flex min-w-0 items-start gap-2 rounded-xl border border-border-subtle bg-background-subtle p-3">
                    <Sparkles className="mt-0.5 size-3 shrink-0 text-foreground-tertiary" />
                    <span className="break-words text-xs leading-5">{member.name}</span>
                  </div>
                ))}
              </div>
            )}
          </section>

          {installed ? (
            <div
              role="status"
              className="flex gap-2 rounded-xl border border-success-border bg-success-subtle p-3 text-xs leading-5 text-success-subtle-foreground">
              <Check className="mt-0.5 size-3.5 shrink-0" />
              {t('marketplace.installed_hint')}
            </div>
          ) : installedCount > 0 ? (
            <p role="status" className="text-sm text-muted-foreground">
              {t('marketplace.partial_install', {
                installed: installedCount,
                total: item.membersKnown ? item.members.length : '—'
              })}
            </p>
          ) : null}
          {failures.length ? (
            <ul
              role="alert"
              className="space-y-1 rounded-xl border border-error-border bg-error-subtle p-3 text-xs text-error-subtle-foreground">
              {failures.map((failure) => (
                <li key={failure.path} className="break-words">
                  {failure.name}: {failure.error}
                </li>
              ))}
            </ul>
          ) : null}
        </MarketplaceDetailBody>

        <MarketplaceDetailFooter>
          {validSource ? (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => openExternalWebsite(validSource)}
              className="text-xs text-muted-foreground">
              <ExternalLink className="size-3.5" />
              {t(item.githubRepoUrl ? 'marketplace.view_repository' : 'marketplace.view_source')}
            </Button>
          ) : (
            <span />
          )}
          <Button
            size="sm"
            variant={installed ? 'outline' : 'default'}
            disabled={installed || installing || installedLoading || !item.hasPackage || (collection && !paths.length)}
            aria-busy={installing}
            onClick={() => (selectable ? onInstall(item, paths) : onInstall(item))}>
            {installing ? (
              <Loader2 className="size-4 animate-spin" />
            ) : installed ? (
              <Check className="size-4" />
            ) : (
              <Download className="size-4" />
            )}
            {t(
              installed
                ? 'settings.skills.installed'
                : !item.hasPackage
                  ? 'marketplace.unavailable'
                  : installing
                    ? 'common.loading'
                    : installedCount && !selectable
                      ? 'marketplace.install_remaining'
                      : 'marketplace.install_now'
            )}
            {selectable && !installed && ' (' + paths.length + ')'}
          </Button>
        </MarketplaceDetailFooter>
      </MarketplaceDetailContent>
    </Dialog>
  )
}
