import { Check, Loader2, Plus, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { ConfirmDialog, ScrollArea } from '@cherrystudio/ui'
import { PluginInstallReviewDialog } from '@renderer/components/extensions/PluginInstallReviewDialog'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import type { PluginInstallPreview } from '@shared/ipc/schemas/plugin'
import type { MarketplaceSkill } from '@shared/types/skillMarketplace'
import { localizeMarketplaceText } from '@shared/utils/cherrySkillMarketplace'

import { MarketplaceCard, MarketplaceCardAction, MarketplaceGrid, MarketplaceLoadState } from './MarketplaceComponents'
import { MARKETPLACE_CATEGORY_KEYS } from './marketplaceLabels'
import { MarketplaceSkillDialog } from './MarketplaceSkillDialog'
import { MarketplaceSkillIcon } from './MarketplaceSkillIcon'
import type { MarketplaceUninstallPlan, useMarketplace } from './useMarketplace'

export function MarketplaceSkills({
  market,
  query,
  category = '',
  preview = false,
  active
}: {
  market: ReturnType<typeof useMarketplace>
  query: string
  category?: string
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
      setSelected(null)
      setUninstallTarget(null)
    },
    []
  )

  const handleInstall = useCallback(
    async (skill: MarketplaceSkill) => {
      if (!isGithubPluginPackage?.(skill)) {
        await mutateSkill(skill, 'install')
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
  const filtered = useMemo(() => {
    const search = query.trim().toLocaleLowerCase()
    return (catalog.data ?? [])
      .filter(
        (skill) =>
          (preview || !category || skill.domain === category) &&
          [skill.name.en, skill.name.zh, skill.description.en, skill.description.zh, skill.author, ...skill.tags]
            .join(' ')
            .toLocaleLowerCase()
            .includes(search)
      )
      .sort((a, b) => (b.downloads ?? 0) - (a.downloads ?? 0))
  }, [catalog.data, query, category, preview])
  const groups = useMemo<[string, MarketplaceSkill[]][]>(() => {
    if (preview) return [['', filtered.slice(0, 6)]]
    const grouped = new Map<string, MarketplaceSkill[]>()
    for (const skill of filtered) {
      const group = grouped.get(skill.domain) ?? []
      group.push(skill)
      grouped.set(skill.domain, group)
    }
    return [...grouped]
  }, [filtered, preview])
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

  return (
    <>
      <MarketplaceLoadState
        loading={catalog.isLoading}
        error={catalog.error}
        empty={!filtered.length}
        retry={() => catalog.mutate().catch(() => {})}
      />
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
      {groups.map(([domain, skills]) => (
        <section key={domain} className="mb-7 last:mb-0">
          {domain ? (
            <h2 className="mb-3 text-sm font-medium">
              {MARKETPLACE_CATEGORY_KEYS[domain] ? t(MARKETPLACE_CATEGORY_KEYS[domain]) : domain}
            </h2>
          ) : null}
          <MarketplaceGrid
            items={skills}
            renderItem={(skill) => {
              const count = installedCount(skill)
              const complete = isInstalled
                ? isInstalled(skill)
                : skill.members.length > 0 && count === skill.members.length
              const uninstallPlan = complete || count > 0 ? resolveUninstallPlan(skill) : null
              const uninstallBlocked = Boolean(uninstallPlan?.ownershipUnresolved)
              const isGithubPackage = Boolean(isGithubPluginPackage?.(skill))
              const busy =
                mutating.has(skill.id) ||
                previewingSkillId === skill.id ||
                (confirmingPluginReview && pendingPluginReview?.skill.id === skill.id)
              const name = localizeMarketplaceText(skill.name, i18n.language)
              return (
                <MarketplaceCard
                  name={name}
                  description={localizeMarketplaceText(skill.description, i18n.language)}
                  icon={<MarketplaceSkillIcon skill={skill} />}
                  onOpen={(event) => {
                    triggerRef.current = event.currentTarget
                    setSelected(skill)
                    setDetailOpen(true)
                  }}
                  action={
                    <>
                      <MarketplaceCardAction
                        className={complete ? 'hover:bg-destructive/10 hover:text-destructive' : undefined}
                        aria-label={t(complete ? 'library.action.uninstall' : 'settings.skills.install') + ': ' + name}
                        title={t(complete ? 'library.action.uninstall' : 'settings.skills.install')}
                        disabled={
                          busy ||
                          installedUnavailable ||
                          (complete ? uninstallBlocked : !skill.hasPackage || (isGithubPackage && pluginReviewBusy))
                        }
                        aria-busy={busy}
                        onClick={() => {
                          if (complete) {
                            if (uninstallPlan && !uninstallPlan.ownershipUnresolved) {
                              setUninstallTarget({ skill, plan: uninstallPlan })
                            }
                          } else {
                            void handleInstall(skill)
                          }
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
                          aria-label={t('library.action.uninstall') + ': ' + name}
                          title={t('library.action.uninstall')}
                          disabled={busy || installedUnavailable || uninstallBlocked}
                          onClick={() => {
                            if (uninstallPlan && !uninstallPlan.ownershipUnresolved) {
                              setUninstallTarget({ skill, plan: uninstallPlan })
                            }
                          }}>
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
                  ) : null}
                </MarketplaceCard>
              )
            }}
          />
        </section>
      ))}
      <MarketplaceSkillDialog
        skill={catalog.data?.find((item) => item.id === selected?.id) ?? selected}
        open={detailOpen && active}
        onOpenChange={setDetailOpen}
        onReturnFocus={() => triggerRef.current?.focus()}
        installedCount={selected ? installedCount(selected) : 0}
        installedComplete={
          selected
            ? isInstalled
              ? isInstalled(selected)
              : selected.members.length > 0 && installedCount(selected) === selected.members.length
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
        onInstall={(skill) => void handleInstall(skill)}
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
        confirmText={uninstallPluginSummary ? t('settings.plugins.uninstall') : t('library.action.uninstall')}
        cancelText={t('common.cancel')}
        destructive
        confirmLoading={uninstallBusy}
        confirmDisabled={installedUnavailable || Boolean(uninstallTarget?.plan.ownershipUnresolved)}
        cancelDisabled={uninstallBusy}
        onConfirm={() => {
          if (!uninstallTarget) return false
          const currentPlan = getUninstallPlan ? getUninstallPlan(uninstallTarget.skill) : uninstallTarget.plan
          if (currentPlan.ownershipUnresolved || currentPlan.fingerprint !== uninstallTarget.plan.fingerprint) {
            setUninstallTarget({ skill: uninstallTarget.skill, plan: currentPlan })
            return false
          }
          return mutateSkill(uninstallTarget.skill, 'uninstall', uninstallTarget.plan)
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
