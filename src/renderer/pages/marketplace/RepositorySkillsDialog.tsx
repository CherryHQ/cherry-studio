import { Check, Download, Loader2 } from 'lucide-react'
import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import useSWR from 'swr'

import { Button, Checkbox, Dialog, Input } from '@cherrystudio/ui'
import type { useSkillInstall } from '@renderer/hooks/useSkills'
import { ipcApi } from '@renderer/ipc'
import type { SkillSearchResult } from '@shared/types/skill'

import {
  MarketplaceDetailBody,
  MarketplaceDetailContent,
  MarketplaceDetailFooter,
  MarketplaceDetailHeader
} from './MarketplaceComponents'
import { MarketplaceSkillIcon } from './MarketplaceSkillIcon'

export type DisplayRegistryItem = SkillSearchResult & {
  readonly id: string
  readonly supported: boolean
}

export type RepositoryGroup = { id: string; repository: string; members: DisplayRegistryItem[] }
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
  const { data, error, isValidating, mutate } = useSWR(
    ['skill.marketplace.scan_repo', group.id] as const,
    ([, repository]) => ipcApi.request('skill.marketplace.scan_repo', { repository }),
    { dedupingInterval: 60000, revalidateOnFocus: false, revalidateOnReconnect: false, shouldRetryOnError: false }
  )
  const members = useMemo(() => {
    const known = group.members.map(({ name, installSource, downloads }) => ({ name, installSource, downloads }))
    const ids = new Set(known.map((m) => m.installSource.split('/').at(-1)))
    return [
      ...known,
      ...(data ?? [])
        .filter((name) => !ids.has(name))
        .map((name) => ({ name, installSource: 'skills.sh:' + group.repository + '/' + name, downloads: 0 }))
    ]
  }, [group, data])
  const filter = query.trim().toLowerCase()
  const visible = members.filter((m) => m.name.toLowerCase().includes(filter))
  const added = (id: string) => installed.has(id) || completed.has(id)
  const available = visible.filter((m) => !added(m.installSource) && !isInstalling(m.installSource))
  const all = available.length > 0 && available.every((m) => selected.has(m.installSource))
  const picks = members.filter(
    (m) => selected.has(m.installSource) && !added(m.installSource) && !isInstalling(m.installSource)
  )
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
      const successes = ids.filter((id) => !errors.has(id))
      setCompleted((previous) => new Set([...previous, ...successes]))
      toggle(successes, false)
      setFailures((previous) => {
        const next = new Map(previous)
        for (const id of successes) next.delete(id)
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
          type="skills.sh"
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
            {visible.map(({ installSource: id, name, downloads }) => (
              <label key={id} className="flex min-h-10 items-center gap-3 rounded-lg px-2 py-2 hover:bg-accent/50">
                {added(id) ? (
                  <Check className="size-4 text-muted-foreground" />
                ) : (
                  <Checkbox
                    aria-label={name}
                    checked={selected.has(id)}
                    disabled={busy || unavailable || isInstalling(id)}
                    onCheckedChange={(checked) => toggle([id], checked === true)}
                  />
                )}
                <span className="min-w-0 flex-1 break-words text-sm">
                  {name}
                  {failures.has(id) && (
                    <span role="alert" className="block text-xs text-error">
                      {failures.get(id)}
                    </span>
                  )}
                </span>
                <span className="flex items-center gap-1 text-xs text-muted-foreground">
                  {added(id) ? (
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
              </label>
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
            {t('marketplace.install_now')} ({picks.length})
          </Button>
        </MarketplaceDetailFooter>
      </MarketplaceDetailContent>
    </Dialog>
  )
}
