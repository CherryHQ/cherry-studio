import { Check, ChevronRight, Download, Loader2 } from 'lucide-react'
import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Checkbox, Dialog, Input, Skeleton } from '@cherrystudio/ui'
import { useSkillRepository, type useSkillInstall } from '@renderer/hooks/useSkills'

import {
  MarketplaceDetailBody,
  MarketplaceDetailContent,
  MarketplaceDetailFooter,
  MarketplaceDetailHeader
} from './MarketplaceComponents'
import { MarketplaceSkillIcon } from './MarketplaceSkillIcon'
import { repositoryMembers, type RepositoryGroup } from './registrySkills'

type Props = Pick<ReturnType<typeof useSkillInstall>, 'installRepository' | 'isInstalling'> & {
  group: RepositoryGroup
  installed: Set<string>
  unavailable: boolean
  open: boolean
  onReturnFocus: () => void
  onClose: () => void
}

export function RepositorySkillsDialog({
  group,
  installed,
  unavailable,
  installRepository,
  isInstalling,
  onClose,
  open,
  onReturnFocus
}: Props) {
  const { t, i18n } = useTranslation()
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState(new Set<string>())
  const [completed, setCompleted] = useState(new Set<string>())
  const [failures, setFailures] = useState(new Map<string, string>())
  const [busy, setBusy] = useState(false)
  const [expanded, setExpanded] = useState<string | null>(null)
  const { data, error, isValidating, mutate } = useSkillRepository(group)
  const members = useMemo(() => repositoryMembers(group, data), [group, data])
  const filter = query.trim().toLowerCase()
  const visible = members.filter(
    (m) => m.name.toLowerCase().includes(filter) || m.directory?.toLowerCase().includes(filter)
  )
  const added = (key: string) => installed.has(key) || completed.has(key)
  const available = visible.filter((m) => !added(m.key) && !isInstalling(m.installSource))
  const all = available.length > 0 && available.every((m) => selected.has(m.installSource))
  const picks = members.filter((m) => selected.has(m.installSource) && !added(m.key) && !isInstalling(m.installSource))
  function toggle(ids: string[], checked: boolean) {
    setSelected((previous) => {
      const next = new Set(previous)
      for (const id of ids) {
        if (checked) next.add(id)
        else next.delete(id)
      }
      return next
    })
  }
  async function submit() {
    if (busy || unavailable || !picks.length) return
    setBusy(true)
    try {
      const ids = picks.map((item) => item.installSource)
      const errors = await installRepository(ids)
      const successes = picks.filter((item) => !errors.has(item.installSource))
      setCompleted((previous) => new Set([...previous, ...successes.map((item) => item.key)]))
      toggle(
        successes.map((item) => item.installSource),
        false
      )
      setFailures((previous) => {
        const next = new Map(previous)
        for (const item of successes) next.delete(item.installSource)
        for (const [id, error] of errors) next.set(id, error)
        return next
      })
    } finally {
      setBusy(false)
    }
  }
  const searchLabel = t('library.skill_marketplace.search_label')
  return (
    <Dialog
      open={open}
      onOpenChange={(open) => {
        if (!open && !busy) onClose()
      }}>
      <MarketplaceDetailContent
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          onReturnFocus()
        }}
        className="h-[min(36rem,85dvh)]">
        <MarketplaceDetailHeader
          name={group.repository}
          description={t('marketplace.included_skills', { total: members.length })}
          type={group.registry}
          icon={<MarketplaceSkillIcon large skill={{ icon: null, sourceUrl: group.members[0].sourceUrl }} />}>
          <div className="mt-1 flex items-center gap-2 text-xs text-muted-foreground">
            {t('marketplace.included_skills', { total: members.length })}
            {isValidating && (
              <span role="status" className="flex min-w-0 items-center gap-1">
                <Loader2 aria-hidden className="size-3 shrink-0 animate-spin" />
                <span className="truncate">{t('marketplace.scanning_repository')}</span>
              </span>
            )}
          </div>
        </MarketplaceDetailHeader>
        <div className="px-5 pt-4">
          <Input
            type="search"
            value={query}
            aria-label={searchLabel}
            placeholder={t('library.skill_marketplace.search_placeholder')}
            onChange={(e) => setQuery(e.target.value)}
          />
          {error && !isValidating && (
            <div role="alert" className="mt-2 flex items-center justify-between gap-2 text-xs text-muted-foreground">
              {t('marketplace.scan_failed')}
              <Button variant="outline" size="sm" onClick={() => void mutate()}>
                {t('common.retry')}
              </Button>
            </div>
          )}
        </div>
        <MarketplaceDetailBody>
          <div className="space-y-1">
            {!visible.length && !isValidating && (
              <p className="py-6 text-center text-sm text-muted-foreground">
                {t('library.skill_marketplace.no_results_title')}
              </p>
            )}
            {visible.map(({ key, installSource: id, name, downloads, directory, description }) => (
              <div
                key={id}
                className="rounded-lg hover:bg-accent/50 data-[expanded=true]:bg-background-subtle"
                data-expanded={expanded === id}>
                <div className="flex min-h-10 items-center gap-3 px-2">
                  {added(key) ? (
                    <Check className="size-4 text-muted-foreground" />
                  ) : (
                    <Checkbox
                      aria-label={directory ? name + ' · ' + directory : name}
                      checked={selected.has(id)}
                      disabled={busy || unavailable || isInstalling(id)}
                      onCheckedChange={(checked) => toggle([id], checked === true)}
                    />
                  )}
                  <button
                    type="button"
                    aria-expanded={expanded === id}
                    onClick={() => setExpanded(expanded === id ? null : id)}
                    className="flex min-h-10 min-w-0 flex-1 items-center gap-2 rounded-md py-2 text-left focus-visible:ring-2 focus-visible:ring-ring">
                    <span className="min-w-0 flex-1 break-words text-sm">
                      {name}
                      {directory && <span className="block break-all text-xs text-muted-foreground">{directory}</span>}
                      {failures.has(id) && (
                        <span role="alert" className="block text-xs text-error">
                          {failures.get(id)}
                        </span>
                      )}
                    </span>
                    <span className="flex items-center gap-1 text-xs text-muted-foreground">
                      {added(key) ? (
                        t('settings.skills.installed')
                      ) : isInstalling(id) ? (
                        <Loader2 className="size-4 animate-spin" />
                      ) : downloads > 0 ? (
                        <>
                          <Download className="size-3" />
                          {downloads.toLocaleString(i18n.language)}
                        </>
                      ) : null}
                    </span>
                    <ChevronRight
                      aria-hidden
                      className="size-4 shrink-0 text-muted-foreground in-aria-expanded:rotate-90"
                    />
                  </button>
                </div>
                {expanded === id &&
                  (description ? (
                    <p className="pr-6 pb-3 pl-9 text-[13px] leading-5 whitespace-pre-wrap wrap-anywhere text-muted-foreground">
                      {description}
                    </p>
                  ) : isValidating ? (
                    <div role="status" aria-label={t('common.loading')} className="space-y-2 pr-6 pb-3 pl-9">
                      <Skeleton className="h-3 w-full" />
                      <Skeleton className="h-3 w-2/3" />
                    </div>
                  ) : (
                    !error && (
                      <p className="pb-3 pl-9 text-xs text-muted-foreground">
                        {t('library.skill_detail.no_description')}
                      </p>
                    )
                  ))}
              </div>
            ))}
          </div>
        </MarketplaceDetailBody>
        <MarketplaceDetailFooter>
          <Button
            variant="ghost"
            disabled={!available.length || busy || unavailable}
            onClick={() =>
              toggle(
                available.map((m) => m.installSource),
                !all
              )
            }>
            {all ? t('common.clear') : t('common.select_all')}
          </Button>
          <Button disabled={!picks.length || busy || unavailable} onClick={() => void submit()}>
            {busy && <Loader2 className="size-4 animate-spin" />}
            {t('marketplace.install_now')} ({busy ? selected.size : picks.length})
          </Button>
        </MarketplaceDetailFooter>
      </MarketplaceDetailContent>
    </Dialog>
  )
}
