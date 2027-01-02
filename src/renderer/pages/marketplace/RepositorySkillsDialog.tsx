import { Loader2 } from 'lucide-react'
import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Dialog, Input } from '@cherrystudio/ui'
import { useSkillMemberSelection, useSkillRepository, type useSkillInstall } from '@renderer/hooks/useSkills'

import {
  SkillMemberRow,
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
  const { t } = useTranslation()
  const [query, setQuery] = useState('')
  const { selected, toggle } = useSkillMemberSelection()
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
  const added = (member: { key: string; aliasKeys: string[] }) =>
    installed.has(member.key) ||
    completed.has(member.key) ||
    member.aliasKeys.some((aliasKey) => installed.has(aliasKey) || completed.has(aliasKey))
  const available = visible.filter((m) => !added(m) && !isInstalling(m.installSource))
  const all = available.length > 0 && available.every((m) => selected.has(m.installSource))
  const picks = members.filter((m) => selected.has(m.installSource) && !added(m) && !isInstalling(m.installSource))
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
            {visible.map((member) => {
              const { installSource: id, name, downloads, directory, description } = member
              return (
                <SkillMemberRow
                  key={id}
                  name={name}
                  directory={directory}
                  downloads={downloads}
                  description={description}
                  installed={added(member)}
                  checked={selected.has(id)}
                  disabled={busy || unavailable || isInstalling(id)}
                  onCheck={(checked) => toggle([id], checked)}
                  expanded={expanded === id}
                  onExpand={() => setExpanded(expanded === id ? null : id)}
                  failure={failures.get(id)}
                  installing={isInstalling(id)}
                  loading={isValidating}
                  failed={Boolean(error)}
                />
              )
            })}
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
