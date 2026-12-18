import { Check, ChevronRight, Download, Loader2, Trash2 } from 'lucide-react'
import { memo, type MouseEvent, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { ConfirmDialog, Dialog, ScrollArea } from '@cherrystudio/ui'
import { PluginInstallReviewDialog } from '@renderer/components/extensions/PluginInstallReviewDialog'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { githubRepository } from '@renderer/utils/skillSourceAvatar'
import type { PluginInstallPreview } from '@shared/ipc/schemas/plugin'
import type { MarketplaceSkill } from '@shared/types/skillMarketplace'
import { localizeMarketplaceText } from '@shared/utils/cherrySkillMarketplace'

import {
  MarketplaceDetailBody,
  MarketplaceDetailContent,
  MarketplaceDetailHeader,
  MarketplaceSkeleton,
  MarketplaceCard,
  MarketplaceCardAction,
  MarketplaceGrid,
  MarketplaceLoadState,
  MarketplaceVirtualSections
} from './MarketplaceComponents'
import { MARKETPLACE_CATEGORY_KEYS } from './marketplaceLabels'
import { MarketplaceSkillDialog } from './MarketplaceSkillDialog'
import { MarketplaceSkillIcon } from './MarketplaceSkillIcon'
import type { MarketplaceUninstallPlan, useMarketplace } from './useMarketplace'

type CuratedGroup = { id: string; repository: string; packages: MarketplaceSkill[] }
type CuratedEntry = MarketplaceSkill | CuratedGroup

function groupPackages(items: MarketplaceSkill[]): CuratedEntry[] {
  const groups = new Map<string, CuratedGroup>()
  const entries: CuratedEntry[] = []
  for (const item of items) {
    const repository = !item.subscription && githubRepository(item.githubRepoUrl)
    if (!repository) {
      entries.push(item)
      continue
    }
    const key = repository.toLowerCase()
    const group = groups.get(key)
    if (group) group.packages.push(item)
    else {
      const entry = { id: 'repo:' + item.domain + ':' + key, repository, packages: [item] }
      groups.set(key, entry)
      entries.push(entry)
    }
  }
  return entries.map((item) => ('packages' in item && item.packages.length === 1 ? item.packages[0] : item))
}

const MarketplaceSkillCard = memo(function MarketplaceSkillCard({
  skill,
  count,
  complete,
  busy,
  installDisabled,
  uninstallDisabled,
  language,
  installLabel,
  installedLabel,
  uninstallLabel,
  onOpen,
  onInstall,
  onRequestUninstall
}: {
  skill: MarketplaceSkill
  count: number
  complete: boolean
  busy: boolean
  installDisabled: boolean
  uninstallDisabled: boolean
  language: string
  installLabel: string
  installedLabel: string
  uninstallLabel: string
  onOpen: (skill: MarketplaceSkill, event: MouseEvent<HTMLButtonElement>) => void
  onInstall: (skill: MarketplaceSkill) => void
  onRequestUninstall: (skill: MarketplaceSkill) => void
}) {
  const { t } = useTranslation()
  const name = localizeMarketplaceText(skill.name, language)
  const description = localizeMarketplaceText(skill.description, language)

  return (
    <MarketplaceCard
      name={name}
      description={description}
      icon={<MarketplaceSkillIcon skill={skill} name={name} />}
      onOpen={(event) => onOpen(skill, event)}
      action={
        <>
          <MarketplaceCardAction
            label={complete ? installedLabel : installLabel}
            done={complete}
            doneHoverLabel={uninstallLabel}
            aria-label={(complete ? uninstallLabel : installLabel) + ': ' + name}
            disabled={installDisabled}
            aria-busy={busy}
            onClick={(event) => {
              if (complete) onRequestUninstall(skill)
              else if (!skill.subscription && skill.isCollection) onOpen(skill, event)
              else onInstall(skill)
            }}>
            {busy ? <Loader2 className="animate-spin" /> : complete ? <Check /> : null}
          </MarketplaceCardAction>
          {count > 0 && !complete ? (
            <MarketplaceCardAction
              className="hover:bg-destructive/10 hover:text-destructive"
              aria-label={uninstallLabel + ': ' + name}
              title={uninstallLabel}
              disabled={uninstallDisabled}
              onClick={() => onRequestUninstall(skill)}>
              <Trash2 className="size-4" />
            </MarketplaceCardAction>
          ) : null}
        </>
      }>
      {count > 0 && !complete ? (
        <span className="text-foreground-tertiary text-xs">
          {t('marketplace.partial_install', {
            installed: count,
            total: skill.membersKnown ? skill.members.length : '—'
          })}
        </span>
      ) : (
        <span className="mt-1 flex min-w-0 items-center gap-1 text-xs font-normal text-foreground-tertiary">
          {skill.author ? <span className="mr-2.5 truncate">{skill.author}</span> : null}
          <Download className="size-3 shrink-0" aria-hidden />
          {(skill.downloads ?? 0).toLocaleString(language)}
        </span>
      )}
    </MarketplaceCard>
  )
})

export function MarketplaceSkills({
  market,
  query,
  category = '',
  categoryOf = (domain) => domain,
  categoryOrder,
  preview = false,
  active
}: {
  market: ReturnType<typeof useMarketplace>
  query: string
  category?: string
  /** Maps a skill domain to the category it is listed under. */
  categoryOf?: (domain: string) => string
  /** Section order; sections follow the catalog order when omitted. */
  categoryOrder?: readonly string[]
  preview?: boolean
  active: boolean
}) {
  const { t, i18n } = useTranslation()
  const {
    catalog,
    installed,
    installedCount,
    installedMembers,
    isGithubPluginPackage,
    isInstalled,
    getUninstallPlan,
    pluginsCatalogError,
    refreshPluginsCatalog,
    mutating,
    failures,
    mutateSkill,
    completePluginInstall,
    skipped
  } = market
  const [groupId, setGroupId] = useState<string | null>(null)
  const groupTrigger = useRef<HTMLButtonElement | null>(null)
  const [selected, setSelected] = useState<MarketplaceSkill | null>(null)
  const [detailOpen, setDetailOpen] = useState(false)
  const [uninstallTarget, setUninstallTarget] = useState<{
    skill: MarketplaceSkill
    plan: MarketplaceUninstallPlan
  } | null>(null)
  const [pendingPluginReview, setPendingPluginReview] = useState<{
    skill: MarketplaceSkill
    preview: PluginInstallPreview
  } | null>(null)
  const [previewingSkillId, setPreviewingSkillId] = useState<string | null>(null)
  const [confirmingPluginReview, setConfirmingPluginReview] = useState(false)
  const mountedRef = useRef(true)
  const activePreviewIdRef = useRef<string | null>(null)
  const previewInFlightRef = useRef(false)
  const confirmingPluginReviewRef = useRef(false)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      const previewId = activePreviewIdRef.current
      if (previewId) {
        activePreviewIdRef.current = null
        void ipcApi.request('plugin.install.cancel', { previewId }).catch(() => undefined)
      }
    }
  }, [])

  useLayoutEffect(
    () => () => {
      setDetailOpen(false)
      setGroupId(null)
      setSelected(null)
      setUninstallTarget(null)
    },
    []
  )

  const handleInstall = useCallback(
    async (skill: MarketplaceSkill, memberPaths?: string[]) => {
      if (!isGithubPluginPackage?.(skill)) {
        if (memberPaths) await mutateSkill(skill, 'install', undefined, memberPaths)
        else await mutateSkill(skill, 'install')
        return
      }
      if (
        previewInFlightRef.current ||
        activePreviewIdRef.current !== null ||
        confirmingPluginReviewRef.current ||
        mutating.has(skill.id)
      ) {
        return
      }
      previewInFlightRef.current = true
      setPreviewingSkillId(skill.id)
      try {
        const preview = await ipcApi.request('plugin.install.preview', {
          kind: 'url',
          target: skill.subscription!.url
        })
        if (!mountedRef.current || activePreviewIdRef.current !== null || confirmingPluginReviewRef.current) {
          void ipcApi.request('plugin.install.cancel', { previewId: preview.previewId }).catch(() => undefined)
          return
        }
        activePreviewIdRef.current = preview.previewId
        setPendingPluginReview({ skill, preview })
      } catch (error) {
        const name = localizeMarketplaceText(skill.name, i18n.language)
        const message = error instanceof Error ? error.message : String(error)
        toast.error(`${t('settings.skills.installFailed', { name })}: ${message}`)
      } finally {
        previewInFlightRef.current = false
        if (mountedRef.current) {
          setPreviewingSkillId(null)
        }
      }
    },
    [i18n.language, isGithubPluginPackage, mutating, mutateSkill, t]
  )

  const handleCancelPluginReview = useCallback(() => {
    if (confirmingPluginReviewRef.current || !pendingPluginReview) return
    const previewId = pendingPluginReview.preview.previewId
    activePreviewIdRef.current = null
    setPendingPluginReview(null)
    void ipcApi.request('plugin.install.cancel', { previewId }).catch(() => undefined)
  }, [pendingPluginReview])

  const handleConfirmPluginReview = useCallback(async () => {
    if (
      !pendingPluginReview ||
      confirmingPluginReviewRef.current ||
      activePreviewIdRef.current !== pendingPluginReview.preview.previewId
    ) {
      return
    }
    const { skill, preview } = pendingPluginReview
    confirmingPluginReviewRef.current = true
    setConfirmingPluginReview(true)
    try {
      const installedPlugin = await ipcApi.request('plugin.install.confirm', { previewId: preview.previewId })
      if (activePreviewIdRef.current === preview.previewId) {
        activePreviewIdRef.current = null
        if (mountedRef.current) {
          setPendingPluginReview(null)
        }
      }
      await completePluginInstall?.(skill, installedPlugin)
    } catch (error) {
      if (activePreviewIdRef.current === preview.previewId) {
        activePreviewIdRef.current = null
        if (mountedRef.current) {
          setPendingPluginReview(null)
        }
      }
      void ipcApi.request('plugin.install.cancel', { previewId: preview.previewId }).catch(() => undefined)
      toast.error(error instanceof Error ? error.message : t('settings.plugins.installFailed'))
    } finally {
      confirmingPluginReviewRef.current = false
      if (mountedRef.current) {
        setConfirmingPluginReview(false)
      }
    }
  }, [completePluginInstall, pendingPluginReview, t])
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const preparedSkills = useMemo(() => {
    const items = (catalog.data ?? []).map((skill) => ({
      skill,
      haystack: [
        skill.name.en,
        skill.name.zh,
        skill.description.en,
        skill.description.zh,
        skill.author,
        skill.githubRepoUrl,
        ...skill.tags
      ]
        .join(' ')
        .toLocaleLowerCase()
    }))
    items.sort((a, b) => (b.skill.downloads ?? 0) - (a.skill.downloads ?? 0))
    return items
  }, [catalog.data])
  const filtered = useMemo(() => {
    const search = query.trim().toLocaleLowerCase()
    return preparedSkills
      .filter(
        ({ skill, haystack }) =>
          (preview || !category || categoryOf(skill.domain) === category) && (!search || haystack.includes(search))
      )
      .map(({ skill }) => skill)
  }, [preparedSkills, query, category, categoryOf, preview])
  const sections = useMemo(() => {
    if (preview) return [{ key: '', title: undefined, items: filtered.slice(0, 6) }]
    // The selected category pill already names the list, so it needs no heading.
    if (category) return [{ key: category, title: undefined, items: filtered }]
    const grouped = new Map<string, MarketplaceSkill[]>(categoryOrder?.map((key) => [key, []]))
    for (const skill of filtered) {
      const key = categoryOf(skill.domain)
      const group = grouped.get(key) ?? []
      group.push(skill)
      grouped.set(key, group)
    }
    return [...grouped]
      .filter(([, skills]) => skills.length > 0)
      .map(([domain, skills]) => ({
        key: domain,
        title: domain ? (MARKETPLACE_CATEGORY_KEYS[domain] ? t(MARKETPLACE_CATEGORY_KEYS[domain]) : domain) : undefined,
        count: skills.length,
        items: groupPackages(skills)
      }))
  }, [category, categoryOf, categoryOrder, filtered, preview, t])
  const group = groupId
    ? sections.flatMap((s) => s.items).find((s): s is CuratedGroup => 'packages' in s && s.id === groupId)
    : undefined
  const resolveUninstallPlan = useCallback(
    (skill: MarketplaceSkill): MarketplaceUninstallPlan => {
      if (getUninstallPlan) return getUninstallPlan(skill)
      const standaloneSkills = installedMembers(skill).map((member) => ({
        skillId: member.skillId,
        path: member.path,
        name: member.name
      }))
      return {
        fingerprint: JSON.stringify({
          pluginIds: [],
          standaloneSkillIds: standaloneSkills.map((member) => member.skillId),
          unresolvedPluginIds: [],
          ownershipUnresolved: false
        }),
        pluginIds: [],
        resolvedPlugins: [],
        truePlugins: [],
        standaloneSkills,
        unresolvedPluginIds: [],
        ownershipUnresolved: false
      }
    },
    [getUninstallPlan, installedMembers]
  )
  const installedUnavailable = installed.loading || Boolean(installed.error)
  const uninstallBusy = uninstallTarget ? mutating.has(uninstallTarget.skill.id) : false
  const uninstallPlugins =
    uninstallTarget && uninstallTarget.plan.truePlugins.length > 0 ? uninstallTarget.plan.resolvedPlugins : []
  const uninstallPluginSummary =
    uninstallPlugins.length > 0
      ? uninstallPlugins.map((plugin) => plugin.display?.displayName || plugin.id).join(', ')
      : null
  const uninstallStandaloneSkills = uninstallTarget?.plan.standaloneSkills ?? []
  const pluginReviewBusy = previewingSkillId !== null || pendingPluginReview !== null || confirmingPluginReview
  const installLabel = t('settings.skills.install')
  const installedLabel = t('settings.skills.installed')
  const uninstallLabel = t('library.action.uninstall')

  const handleOpen = useCallback((skill: MarketplaceSkill, event: MouseEvent<HTMLButtonElement>) => {
    triggerRef.current = event.currentTarget
    setSelected(skill)
    setDetailOpen(true)
  }, [])
  const handleInstallCard = useCallback(
    (skill: MarketplaceSkill) => {
      void handleInstall(skill)
    },
    [handleInstall]
  )
  const handleRequestUninstall = useCallback(
    (skill: MarketplaceSkill) => {
      const plan = resolveUninstallPlan(skill)
      if (!plan.ownershipUnresolved) {
        setUninstallTarget({ skill, plan })
      }
    },
    [resolveUninstallPlan]
  )
  const renderSkillItem = useCallback(
    (skill: MarketplaceSkill) => {
      const count = installedCount(skill)
      const complete = isInstalled ? isInstalled(skill) : skill.members.length > 0 && count === skill.members.length
      const uninstallPlan = complete || count > 0 ? resolveUninstallPlan(skill) : null
      const uninstallBlocked = Boolean(uninstallPlan?.ownershipUnresolved)
      const isGithubPackage = Boolean(isGithubPluginPackage?.(skill))
      const busy =
        mutating.has(skill.id) ||
        previewingSkillId === skill.id ||
        (confirmingPluginReview && pendingPluginReview?.skill.id === skill.id)
      const installDisabled =
        busy ||
        installedUnavailable ||
        (complete ? uninstallBlocked : !skill.hasPackage || (isGithubPackage && pluginReviewBusy))
      const uninstallDisabled = busy || installedUnavailable || uninstallBlocked
      return (
        <MarketplaceSkillCard
          skill={skill}
          count={count}
          complete={complete}
          busy={busy}
          installDisabled={installDisabled}
          uninstallDisabled={uninstallDisabled}
          language={i18n.language}
          installLabel={installLabel}
          installedLabel={installedLabel}
          uninstallLabel={uninstallLabel}
          onOpen={handleOpen}
          onInstall={handleInstallCard}
          onRequestUninstall={handleRequestUninstall}
        />
      )
    },
    [
      confirmingPluginReview,
      handleInstallCard,
      handleOpen,
      handleRequestUninstall,
      i18n.language,
      installLabel,
      installedLabel,
      installedCount,
      installedUnavailable,
      isGithubPluginPackage,
      isInstalled,
      mutating,
      pendingPluginReview?.skill.id,
      pluginReviewBusy,
      previewingSkillId,
      resolveUninstallPlan,
      uninstallLabel
    ]
  )

  const currentSkill = catalog.data?.find((item) => item.id === selected?.id) ?? selected
  const renderEntry = (entry: CuratedEntry) => {
    if (!('packages' in entry)) return renderSkillItem(entry)
    return (
      <MarketplaceCard
        name={entry.repository}
        description={entry.packages
          .slice(0, 3)
          .map((pkg) => localizeMarketplaceText(pkg.name, i18n.language))
          .join(' · ')}
        icon={<MarketplaceSkillIcon skill={{ ...entry.packages[0], icon: null }} />}
        action={<ChevronRight aria-hidden className="mr-1 size-4 text-muted-foreground" />}
        onOpen={(event) => {
          groupTrigger.current = event.currentTarget
          setGroupId(entry.id)
        }}>
        <span className="text-xs font-normal text-foreground-tertiary">
          {t('marketplace.included_skills', { total: entry.packages.length })}
        </span>
      </MarketplaceCard>
    )
  }
  const headerContent = (
    <>
      {catalog.isLoading && !catalog.error ? (
        <MarketplaceSkeleton count={preview ? 6 : 12} />
      ) : (
        <MarketplaceLoadState
          loading={catalog.isValidating && !filtered.length}
          error={catalog.error}
          empty={!filtered.length}
          retry={() => catalog.mutate().catch(() => {})}
        />
      )}
      {installed.error ? (
        <MarketplaceLoadState error={installed.error} empty={false} retry={() => installed.refresh().catch(() => {})} />
      ) : pluginsCatalogError ? (
        <MarketplaceLoadState
          error={pluginsCatalogError}
          empty={false}
          retry={() => {
            void refreshPluginsCatalog?.()
          }}
        />
      ) : null}
      {skipped > 0 ? (
        <p role="status" className="text-muted-foreground mb-3 text-xs">
          {t('marketplace.subscription.skipped', { count: skipped })}
        </p>
      ) : null}
    </>
  )

  return (
    <>
      {preview ? (
        <>
          {headerContent}
          {sections.map((section) => (
            <section key={section.key} className="mb-7 last:mb-0">
              {section.title ? <h2 className="mb-3 text-sm font-medium">{section.title}</h2> : null}
              <MarketplaceGrid items={section.items} renderItem={renderEntry} />
            </section>
          ))}
        </>
      ) : (
        <MarketplaceVirtualSections
          sections={sections}
          header={headerContent}
          resetScrollKey={`${query}:${category}`}
          renderItem={renderEntry}
        />
      )}
      {group && (
        <Dialog
          open={active}
          onOpenChange={(open) => {
            if (!open) setGroupId(null)
          }}>
          <MarketplaceDetailContent
            onCloseAutoFocus={(event) => {
              event.preventDefault()
              groupTrigger.current?.focus()
            }}>
            <MarketplaceDetailHeader
              name={group.repository}
              description={group.repository}
              type={t('marketplace.type.skill')}
              icon={<MarketplaceSkillIcon large skill={{ ...group.packages[0], icon: null }} />}>
              <span className="text-xs text-muted-foreground">
                {t('marketplace.included_skills', { total: group.packages.length })}
              </span>
            </MarketplaceDetailHeader>
            <MarketplaceDetailBody>
              <div className="space-y-2">
                {group.packages.map((pkg) => (
                  <div key={pkg.id}>{renderSkillItem(pkg)}</div>
                ))}
              </div>
            </MarketplaceDetailBody>
          </MarketplaceDetailContent>
        </Dialog>
      )}
      <MarketplaceSkillDialog
        key={selected?.id}
        onMembers={market.rememberMembers}
        installedPaths={currentSkill ? new Set(installedMembers(currentSkill).map((m) => m.path)) : undefined}
        skill={currentSkill}
        open={detailOpen && active}
        onOpenChange={setDetailOpen}
        onReturnFocus={() => triggerRef.current?.focus()}
        installedCount={currentSkill ? installedCount(currentSkill) : 0}
        installedComplete={
          currentSkill
            ? isInstalled
              ? isInstalled(currentSkill)
              : currentSkill.members.length > 0 && installedCount(currentSkill) === currentSkill.members.length
            : false
        }
        installing={
          selected
            ? mutating.has(selected.id) ||
              previewingSkillId === selected.id ||
              (confirmingPluginReview && pendingPluginReview?.skill.id === selected.id)
            : false
        }
        installedLoading={installedUnavailable}
        failures={selected ? (failures[selected.id] ?? []) : []}
        onInstall={(skill, paths) => void handleInstall(skill, paths)}
      />
      <ConfirmDialog
        contentClassName="max-h-[90vh]"
        open={Boolean(uninstallTarget) && active}
        onOpenChange={(open) => {
          if (!open && !uninstallBusy) setUninstallTarget(null)
        }}
        title={
          uninstallPluginSummary
            ? t('settings.plugins.uninstallConfirmTitle', { name: uninstallPluginSummary })
            : t('library.delete.skill.title')
        }
        description={
          uninstallPluginSummary
            ? t('settings.plugins.uninstallConfirmDescription', { name: uninstallPluginSummary })
            : t('marketplace.uninstall_confirm')
        }
        content={
          uninstallTarget ? (
            <ScrollArea className="max-h-60" contentProps={{ className: 'space-y-3 text-sm' }}>
              {uninstallPlugins.length > 0 ? (
                <>
                  {uninstallPlugins.map((plugin) => {
                    const pluginName = plugin.display?.displayName || plugin.id
                    return (
                      <div key={plugin.id} className="space-y-2">
                        <div>
                          <p className="font-medium">{pluginName}</p>
                          {plugin.id !== pluginName ? (
                            <p className="font-mono text-xs text-muted-foreground">{plugin.id}</p>
                          ) : null}
                        </div>
                        {plugin.mcpServers.length > 0 ? (
                          <div className="text-muted-foreground">
                            <p>
                              {t('settings.plugins.mcpServersSection', {
                                count: plugin.mcpServers.length
                              })}
                            </p>
                            <ul className="mt-1 list-inside list-disc">
                              {plugin.mcpServers.map((server) => (
                                <li key={server.key}>{server.name}</li>
                              ))}
                            </ul>
                          </div>
                        ) : null}
                        {plugin.skills.length > 0 ? (
                          <div className="text-muted-foreground">
                            <p>{t('settings.plugins.skillsSection', { count: plugin.skills.length })}</p>
                            <ul className="mt-1 list-inside list-disc">
                              {plugin.skills.map((member) => (
                                <li key={member.id}>{member.name}</li>
                              ))}
                            </ul>
                          </div>
                        ) : null}
                      </div>
                    )
                  })}
                  {uninstallStandaloneSkills.length > 0 ? (
                    <div className="text-muted-foreground">
                      <p>{t('marketplace.included_skills', { total: uninstallStandaloneSkills.length })}</p>
                      <ul className="mt-1 list-inside list-disc">
                        {uninstallStandaloneSkills.map((member) => (
                          <li key={member.skillId}>{member.name}</li>
                        ))}
                      </ul>
                    </div>
                  ) : null}
                </>
              ) : (
                <>
                  <p className="font-medium">{localizeMarketplaceText(uninstallTarget.skill.name, i18n.language)}</p>
                  {uninstallTarget.skill.isCollection || installedCount(uninstallTarget.skill) > 1 ? (
                    <div className="text-muted-foreground">
                      <p>{t('marketplace.included_skills', { total: installedCount(uninstallTarget.skill) })}</p>
                      <ul className="mt-1 list-inside list-disc">
                        {installedMembers(uninstallTarget.skill).map((member) => (
                          <li key={member.skillId}>{member.name}</li>
                        ))}
                      </ul>
                    </div>
                  ) : null}
                </>
              )}
              {(failures[uninstallTarget.skill.id] ?? []).map((failure) => (
                <p key={failure.path} role="alert" className="text-error break-words">
                  {failure.name}: {failure.error}
                </p>
              ))}
            </ScrollArea>
          ) : null
        }
        confirmText={
          uninstallTarget?.plan.cleanupOnly
            ? t('common.retry')
            : uninstallPluginSummary
              ? t('settings.plugins.uninstall')
              : t('library.action.uninstall')
        }
        cancelText={t('common.cancel')}
        destructive
        confirmLoading={uninstallBusy}
        confirmDisabled={
          !uninstallTarget?.plan.cleanupOnly &&
          (installedUnavailable || Boolean(uninstallTarget?.plan.ownershipUnresolved))
        }
        cancelDisabled={uninstallBusy}
        onConfirm={async () => {
          if (!uninstallTarget) return false
          const { skill, plan } = uninstallTarget
          if (!plan.cleanupOnly) {
            const currentPlan = getUninstallPlan ? getUninstallPlan(skill) : plan
            if (currentPlan.ownershipUnresolved || currentPlan.fingerprint !== plan.fingerprint) {
              setUninstallTarget({ skill, plan: currentPlan })
              return false
            }
          }
          const result = await mutateSkill(skill, 'uninstall', plan)
          if (typeof result === 'object') {
            setUninstallTarget({ skill, plan: result })
            return false
          }
          // A partially executed package plan needs fresh consent before any further removal.
          return plan.pluginIds.length > 0 || result
        }}
      />
      <PluginInstallReviewDialog
        open={Boolean(pendingPluginReview) && active}
        preview={pendingPluginReview?.preview ?? null}
        confirming={confirmingPluginReview}
        onConfirm={() => void handleConfirmPluginReview()}
        onCancel={handleCancelPluginReview}
      />
    </>
  )
}
