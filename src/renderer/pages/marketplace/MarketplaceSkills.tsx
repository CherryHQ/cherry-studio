import { Check, ChevronRight, Loader2, Plus, Trash2 } from 'lucide-react'
import {
  type Dispatch,
  memo,
  type MouseEvent,
  type RefObject,
  type SetStateAction,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from 'react'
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
type MarketHandle = ReturnType<typeof useMarketplace>

function resolveSkillUninstallPlan(
  skill: MarketplaceSkill,
  getUninstallPlan: MarketHandle['getUninstallPlan'] | undefined,
  installedMembers: MarketHandle['installedMembers']
): MarketplaceUninstallPlan {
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
}

type PendingPluginReviewState = {
  skill: MarketplaceSkill
  preview: PluginInstallPreview
}

type UninstallTargetState = {
  skill: MarketplaceSkill
  plan: MarketplaceUninstallPlan
}

interface MarketplaceSkillsDeps {
  completePluginInstall: MarketHandle['completePluginInstall'] | undefined
  getUninstallPlan: MarketHandle['getUninstallPlan'] | undefined
  installedMembers: MarketHandle['installedMembers']
  isGithubPluginPackage: MarketHandle['isGithubPluginPackage'] | undefined
  language: string
  mutateSkill: MarketHandle['mutateSkill']
  mutating: MarketHandle['mutating']
  pendingPluginReview: PendingPluginReviewState | null
  setConfirmingPluginReview: Dispatch<SetStateAction<boolean>>
  setDetailOpen: Dispatch<SetStateAction<boolean>>
  setPendingPluginReview: Dispatch<SetStateAction<PendingPluginReviewState | null>>
  setPreviewingSkillId: Dispatch<SetStateAction<string | null>>
  setSelected: Dispatch<SetStateAction<MarketplaceSkill | null>>
  setUninstallTarget: Dispatch<SetStateAction<UninstallTargetState | null>>
  t: ReturnType<typeof useTranslation>['t']
  triggerRef: RefObject<HTMLButtonElement | null>
}

function createMarketplaceSkillsActions(depsRef: { current: MarketplaceSkillsDeps }) {
  let mounted = true
  let activePreviewId: string | null = null
  let previewInFlight = false
  let confirmingPluginReview = false

  const handleInstall = async (skill: MarketplaceSkill, memberPaths?: string[]) => {
    const { isGithubPluginPackage, language, mutateSkill, mutating, setPendingPluginReview, setPreviewingSkillId, t } =
      depsRef.current
    if (!isGithubPluginPackage?.(skill)) {
      if (memberPaths) await mutateSkill(skill, 'install', undefined, memberPaths)
      else await mutateSkill(skill, 'install')
      return
    }
    if (previewInFlight || activePreviewId !== null || confirmingPluginReview || mutating.has(skill.id)) {
      return
    }
    previewInFlight = true
    setPreviewingSkillId(skill.id)
    try {
      const preview = await ipcApi.request('plugin.install.preview', {
        kind: 'url',
        target: skill.subscription!.url
      })
      if (!mounted || activePreviewId !== null || confirmingPluginReview) {
        void ipcApi.request('plugin.install.cancel', { previewId: preview.previewId }).catch(() => undefined)
        return
      }
      activePreviewId = preview.previewId
      setPendingPluginReview({ skill, preview })
    } catch (error) {
      const name = localizeMarketplaceText(skill.name, language)
      const message = error instanceof Error ? error.message : String(error)
      toast.error(`${t('settings.skills.installFailed', { name })}: ${message}`)
    } finally {
      previewInFlight = false
      if (mounted) {
        setPreviewingSkillId(null)
      }
    }
  }

  return {
    handleCancelPluginReview: () => {
      const { pendingPluginReview, setPendingPluginReview } = depsRef.current
      if (confirmingPluginReview || !pendingPluginReview) return
      const previewId = pendingPluginReview.preview.previewId
      activePreviewId = null
      setPendingPluginReview(null)
      void ipcApi.request('plugin.install.cancel', { previewId }).catch(() => undefined)
    },
    handleConfirmPluginReview: async () => {
      const { completePluginInstall, pendingPluginReview, setConfirmingPluginReview, setPendingPluginReview, t } =
        depsRef.current
      if (!pendingPluginReview || confirmingPluginReview || activePreviewId !== pendingPluginReview.preview.previewId) {
        return
      }
      const { skill, preview } = pendingPluginReview
      confirmingPluginReview = true
      setConfirmingPluginReview(true)
      try {
        const installedPlugin = await ipcApi.request('plugin.install.confirm', { previewId: preview.previewId })
        if (activePreviewId === preview.previewId) {
          activePreviewId = null
          if (mounted) {
            setPendingPluginReview(null)
          }
        }
        await completePluginInstall?.(skill, installedPlugin)
      } catch (error) {
        if (activePreviewId === preview.previewId) {
          activePreviewId = null
          if (mounted) {
            setPendingPluginReview(null)
          }
        }
        void ipcApi.request('plugin.install.cancel', { previewId: preview.previewId }).catch(() => undefined)
        toast.error(error instanceof Error ? error.message : t('settings.plugins.installFailed'))
      } finally {
        confirmingPluginReview = false
        if (mounted) {
          setConfirmingPluginReview(false)
        }
      }
    },
    handleInstall,
    handleInstallCard: (skill: MarketplaceSkill) => {
      void handleInstall(skill)
    },
    handleOpen: (skill: MarketplaceSkill, event: MouseEvent<HTMLButtonElement>) => {
      depsRef.current.triggerRef.current = event.currentTarget
      depsRef.current.setSelected(skill)
      depsRef.current.setDetailOpen(true)
    },
    handleRequestUninstall: (skill: MarketplaceSkill) => {
      const { getUninstallPlan, installedMembers, setUninstallTarget } = depsRef.current
      const plan = resolveSkillUninstallPlan(skill, getUninstallPlan, installedMembers)
      if (!plan.ownershipUnresolved) {
        setUninstallTarget({ skill, plan })
      }
    },
    mount: () => {
      mounted = true
      return () => {
        mounted = false
        const previewId = activePreviewId
        if (previewId) {
          activePreviewId = null
          void ipcApi.request('plugin.install.cancel', { previewId }).catch(() => undefined)
        }
      }
    }
  }
}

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
      icon={<MarketplaceSkillIcon skill={skill} />}
      onOpen={(event) => onOpen(skill, event)}
      action={
        <>
          <MarketplaceCardAction
            className={complete ? 'hover:bg-destructive/10 hover:text-destructive' : undefined}
            aria-label={(complete ? uninstallLabel : installLabel) + ': ' + name}
            title={complete ? uninstallLabel : installLabel}
            disabled={installDisabled}
            aria-busy={busy}
            onClick={(event) => {
              if (complete) onRequestUninstall(skill)
              else if (!skill.subscription && skill.isCollection) onOpen(skill, event)
              else onInstall(skill)
            }}>
            {busy ? (
              <Loader2 className="size-4 animate-spin" />
            ) : complete ? (
              <Check className="size-4" />
            ) : (
              <Plus className="size-4" />
            )}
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
        <span className="text-xs text-foreground-tertiary">
          {t('marketplace.partial_install', {
            installed: count,
            total: skill.membersKnown ? skill.members.length : '—'
          })}
        </span>
      ) : null}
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
  const [uninstallTarget, setUninstallTarget] = useState<UninstallTargetState | null>(null)
  const [pendingPluginReview, setPendingPluginReview] = useState<PendingPluginReviewState | null>(null)
  const [previewingSkillId, setPreviewingSkillId] = useState<string | null>(null)
  const [confirmingPluginReview, setConfirmingPluginReview] = useState(false)
  const triggerRef = useRef<HTMLButtonElement | null>(null)

  const [depsRef] = useState<{ current: MarketplaceSkillsDeps }>(() => ({
    current: {
      completePluginInstall,
      getUninstallPlan,
      installedMembers,
      isGithubPluginPackage,
      language: i18n.language,
      mutateSkill,
      mutating,
      pendingPluginReview,
      setConfirmingPluginReview,
      setDetailOpen,
      setPendingPluginReview,
      setPreviewingSkillId,
      setSelected,
      setUninstallTarget,
      t,
      triggerRef
    }
  }))
  useLayoutEffect(() => {
    depsRef.current = {
      completePluginInstall,
      getUninstallPlan,
      installedMembers,
      isGithubPluginPackage,
      language: i18n.language,
      mutateSkill,
      mutating,
      pendingPluginReview,
      setConfirmingPluginReview,
      setDetailOpen,
      setPendingPluginReview,
      setPreviewingSkillId,
      setSelected,
      setUninstallTarget,
      t,
      triggerRef
    }
  }, [
    completePluginInstall,
    depsRef,
    getUninstallPlan,
    i18n.language,
    installedMembers,
    isGithubPluginPackage,
    mutateSkill,
    mutating,
    pendingPluginReview,
    t
  ])
  const [actions] = useState(() => createMarketplaceSkillsActions(depsRef))

  useEffect(() => actions.mount(), [actions])

  useLayoutEffect(
    () => () => {
      setDetailOpen(false)
      setGroupId(null)
      setSelected(null)
      setUninstallTarget(null)
    },
    []
  )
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
        items: groupPackages(skills)
      }))
  }, [categoryOf, categoryOrder, filtered, preview, t])
  const group = groupId
    ? sections.flatMap((s) => s.items).find((s): s is CuratedGroup => 'packages' in s && s.id === groupId)
    : undefined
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
  const uninstallLabel = t('library.action.uninstall')

  const renderSkillItem = useCallback(
    (skill: MarketplaceSkill) => {
      const count = installedCount(skill)
      const complete = isInstalled ? isInstalled(skill) : skill.members.length > 0 && count === skill.members.length
      const uninstallPlan =
        complete || count > 0 ? resolveSkillUninstallPlan(skill, getUninstallPlan, installedMembers) : null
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
          uninstallLabel={uninstallLabel}
          onOpen={actions.handleOpen}
          onInstall={actions.handleInstallCard}
          onRequestUninstall={actions.handleRequestUninstall}
        />
      )
    },
    [
      actions,
      confirmingPluginReview,
      getUninstallPlan,
      i18n.language,
      installLabel,
      installedCount,
      installedMembers,
      installedUnavailable,
      isGithubPluginPackage,
      isInstalled,
      mutating,
      pendingPluginReview?.skill.id,
      pluginReviewBusy,
      previewingSkillId,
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
        <p role="status" className="mb-3 text-xs text-muted-foreground">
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
        onInstall={(skill, paths) => void actions.handleInstall(skill, paths)}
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
                <p key={failure.path} role="alert" className="break-words text-error">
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
        onConfirm={() => void actions.handleConfirmPluginReview()}
        onCancel={actions.handleCancelPluginReview}
      />
    </>
  )
}
