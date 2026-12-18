import { useCallback, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import useSWR, { useSWRConfig } from 'swr'

import { usePersistCache } from '@data/hooks/useCache'
import { useInvalidateCache } from '@data/hooks/useDataApi'
import { loggerService } from '@logger'
import { useOptionalExtensionsContext } from '@renderer/components/extensions/ExtensionsContext'
import { useInstalledSkills, useInvalidateSkills, useReconcileSkillsOnOpen } from '@renderer/hooks/useSkills'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import type { InstalledSkill } from '@shared/data/api/schemas/skills'
import { pluginErrorCodes } from '@shared/ipc/errors/plugin'
import type { PluginCatalogItem } from '@shared/ipc/schemas/plugin'
import type { MarketplaceInstallResult, MarketplaceSkill, MarketplaceSkillDetail } from '@shared/types/skillMarketplace'
import {
  localizeMarketplaceText,
  marketplaceRevision,
  marketplaceSkillNamespace,
  marketplaceSkillSource
} from '@shared/utils/cherrySkillMarketplace'
import { isTruePlugin } from '@shared/utils/pluginClassification'
import { parseGithubSkillUrl } from '@shared/utils/skillMarketplace'
import {
  normalizeSubscriptionUrl,
  skillInstallIdentity,
  subscriptionMemberSource
} from '@shared/utils/skillSubscription'

const logger = loggerService.withContext('Marketplace')
const EMPTY_PLUGINS: readonly PluginCatalogItem[] = []

function githubPackageIdentity(url: string): string {
  const normalized = normalizeSubscriptionUrl(url) ?? url
  try {
    const parsed = new URL(normalized)
    if (parsed.hostname === 'github.com') {
      const parts = parsed.pathname.split('/').filter(Boolean)
      if (parts.length >= 2) {
        parts[0] = parts[0].toLowerCase()
        parts[1] = parts[1].toLowerCase()
        parsed.pathname = '/' + parts.join('/')
      }
      return parsed.href
    }
  } catch {
    // Fall back to default subscription identity below
  }
  return skillInstallIdentity(normalized)
}

function sameMarketplaceCatalog(
  prev: readonly MarketplaceSkill[] | null | undefined,
  next: readonly MarketplaceSkill[]
): boolean {
  if (!prev || prev.length !== next.length) return false
  for (let i = 0; i < prev.length; i += 1) {
    const a = prev[i]
    const b = next[i]
    if (
      a.id !== b.id ||
      a.version !== b.version ||
      a.icon !== b.icon ||
      a.githubRepoUrl !== b.githubRepoUrl ||
      a.domain !== b.domain ||
      a.packageSize !== b.packageSize ||
      a.releaseDate !== b.releaseDate ||
      a.packageName !== b.packageName ||
      a.downloads !== b.downloads ||
      a.membersKnown !== b.membersKnown ||
      a.members.length !== b.members.length ||
      a.isCollection !== b.isCollection ||
      a.hasPackage !== b.hasPackage ||
      a.name.en !== b.name.en ||
      a.name.zh !== b.name.zh ||
      a.description.en !== b.description.en ||
      a.description.zh !== b.description.zh
    ) {
      return false
    }
  }
  return true
}

export async function loadMarketplaceSkills(
  onProgress?: (items: MarketplaceSkill[]) => void
): Promise<MarketplaceSkill[]> {
  const items = new Map<string, MarketplaceSkill>()
  const limit = 100
  let offset = 0
  while (true) {
    const page = await ipcApi.request('skill.marketplace.list', { offset, limit })
    if (page.pagination.offset !== offset || (page.pagination.hasMore && !page.items.length)) {
      throw new Error('Invalid CherryIN pagination')
    }
    for (const item of page.items) items.set(item.id, item)
    if (!page.pagination.hasMore) break
    onProgress?.([...items.values()])
    offset += page.pagination.limit
  }
  return [...items.values()]
}

export interface MarketplaceUninstallPlan {
  readonly cleanupOnly?: true
  readonly fingerprint: string
  readonly pluginIds: readonly string[]
  readonly resolvedPlugins: readonly PluginCatalogItem[]
  readonly truePlugins: readonly PluginCatalogItem[]
  readonly standaloneSkills: readonly { readonly skillId: string; readonly path: string; readonly name: string }[]
  readonly unresolvedPluginIds: readonly string[]
  readonly ownershipUnresolved: boolean
}

export function useMarketplace(sourceId: string | null = null, active = true) {
  const { t, i18n } = useTranslation()
  const { cache, mutate } = useSWRConfig()
  const [persistedCatalog, setPersistedCatalog] = usePersistCache('feature.marketplace.skill_catalog')
  const persistedCatalogRef = useRef(persistedCatalog)
  persistedCatalogRef.current = persistedCatalog
  const [sourceSummary, setSourceSummary] = useState<{ sourceId: string; skipped: number } | null>(null)
  const cached = useSWR(
    sourceId ? ['skill.subscription.cache', sourceId] : null,
    ([, id]) => ipcApi.request('skill.subscription.list', { sourceId: id }),
    { revalidateOnFocus: false, shouldRetryOnError: false }
  )
  const [partial, setPartial] = useState<MarketplaceSkill[]>()
  // Detail updates must not invalidate an in-flight SWR catalog request.
  const [manifests, setManifests] = useState(
    new Map<string, Pick<MarketplaceSkill, 'members' | 'membersKnown' | 'isCollection'> & { revision: string }>()
  )
  const rememberMembers = useCallback((skill: MarketplaceSkill) => {
    const { id, members, membersKnown, isCollection } = skill
    setManifests((current) =>
      new Map(current).set(id, { revision: marketplaceRevision(skill), members, membersKnown, isCollection })
    )
  }, [])
  const catalogKey = sourceId ? ['skill.subscription.catalog', sourceId] : 'skill.marketplace.list'
  const catalog = useSWR<MarketplaceSkill[]>(
    active ? catalogKey : null,
    async () => {
      if (!sourceId) return loadMarketplaceSkills(persistedCatalogRef.current ? undefined : setPartial)
      const snapshot = await ipcApi.request('skill.subscription.refresh', { sourceId })
      setSourceSummary({ sourceId, skipped: snapshot.skipped })
      return snapshot.items
    },
    {
      revalidateOnFocus: false,
      shouldRetryOnError: false,
      fallbackData: sourceId ? cached.data?.items : (persistedCatalog ?? undefined),
      onSuccess: (items) => {
        if (!sourceId) setPartial(undefined)
        if (!sourceId && !sameMarketplaceCatalog(persistedCatalogRef.current, items)) {
          setPersistedCatalog(items)
        }
      }
    }
  )
  const installed = useInstalledSkills()
  const extensionsCtx = useOptionalExtensionsContext()
  const invalidateCache = useInvalidateCache()
  const refreshPluginsCatalog = extensionsCtx?.refreshPluginsCatalog
  const pluginsCatalog = extensionsCtx?.pluginsCatalog ?? EMPTY_PLUGINS
  const pluginsCatalogStatus = extensionsCtx?.pluginsCatalogStatus ?? null
  const pluginsCatalogError = extensionsCtx?.pluginsCatalogError ?? null
  const pluginsCatalogReady = pluginsCatalogStatus === 'ready'
  const mutateCatalog = catalog.mutate
  useReconcileSkillsOnOpen(active)
  const invalidate = useInvalidateSkills()
  const pending = useRef(new Set<string>())
  const [mutating, setMutating] = useState<ReadonlySet<string>>(() => new Set())
  const [failures, setFailures] = useState<Record<string, MarketplaceInstallResult['failed']>>({})
  const installedPluginsByIdentity = useMemo(() => {
    const map = new Map<string, PluginCatalogItem[]>()
    for (const plugin of pluginsCatalog) {
      if (plugin.builtin || !plugin.sourceUrl) continue
      const key = githubPackageIdentity(plugin.sourceUrl)
      const list = map.get(key)
      if (list) list.push(plugin)
      else map.set(key, [plugin])
    }
    return map
  }, [pluginsCatalog])
  const installedPluginsById = useMemo(
    () => new Map(pluginsCatalog.filter((plugin) => !plugin.builtin).map((plugin) => [plugin.id, plugin])),
    [pluginsCatalog]
  )
  const isGithubPluginPackage = useCallback(
    (skill: MarketplaceSkill) => skill.subscription?.kind === 'github' && !parseGithubSkillUrl(skill.subscription.url),
    []
  )
  const installedPlugins = useCallback(
    (skill: MarketplaceSkill): readonly PluginCatalogItem[] =>
      isGithubPluginPackage(skill)
        ? (installedPluginsByIdentity.get(githubPackageIdentity(skill.subscription!.url)) ?? EMPTY_PLUGINS)
        : EMPTY_PLUGINS,
    [installedPluginsByIdentity, isGithubPluginPackage]
  )
  const installedIndex = useMemo(() => {
    const sources = new Map<string, InstalledSkill>()
    for (const skill of installed.skills) {
      if ((skill.source === 'marketplace' || Boolean(skill.sourcePluginId)) && skill.sourceUrl) {
        sources.set(skillInstallIdentity(skill.sourceUrl), skill)
      }
    }

    const byNamespace = new Map<string, Array<{ path: string; name: string }>>()
    const bySubscriptionUrl = new Map<string, Array<{ path: string; name: string }>>()

    for (const local of sources.values()) {
      const sourceUrl = local.sourceUrl
      if (!sourceUrl) continue
      const hashIndex = sourceUrl.indexOf('#')
      let memberPath: string | undefined
      const resolveHashPath = (): string | undefined => {
        if (memberPath !== undefined) return memberPath
        try {
          memberPath = decodeURIComponent(new URL(sourceUrl).hash.slice(1))
          return memberPath
        } catch {
          return undefined
        }
      }

      if (local.namespace) {
        const path = resolveHashPath()
        if (path !== undefined) {
          const list = byNamespace.get(local.namespace)
          const entry = { path, name: local.name }
          if (list) list.push(entry)
          else byNamespace.set(local.namespace, [entry])
        }
      }

      if (hashIndex >= 0) {
        const path = resolveHashPath()
        if (path !== undefined) {
          const baseUrl = sourceUrl.slice(0, hashIndex)
          const list = bySubscriptionUrl.get(baseUrl)
          const entry = { path, name: local.name }
          if (list) list.push(entry)
          else bySubscriptionUrl.set(baseUrl, [entry])
        }
      }
    }

    return { sources, byNamespace, bySubscriptionUrl }
  }, [installed.skills])
  const installedSources = installedIndex.sources
  const installedMembers = useCallback(
    (skill: MarketplaceSkill) => {
      if (skill.subscription) {
        const members = skill.membersKnown
          ? skill.members
          : (installedIndex.bySubscriptionUrl.get(skill.subscription.url) ?? [])
        return members.flatMap((member) => {
          const local = installedSources.get(skillInstallIdentity(subscriptionMemberSource(skill, member.path)))
          return local ? [{ ...member, skillId: local.id, sourcePluginId: local.sourcePluginId ?? null }] : []
        })
      }
      const namespace = marketplaceSkillNamespace(skill.id)
      const members = skill.membersKnown ? skill.members : (installedIndex.byNamespace.get(namespace) ?? [])
      return members.flatMap((member) => {
        const local = installedSources.get(marketplaceSkillSource(skill.id, member.path))
        return local?.namespace === namespace
          ? [{ ...member, skillId: local.id, sourcePluginId: local.sourcePluginId ?? null }]
          : []
      })
    },
    [installedIndex, installedSources]
  )
  const installedCount = useCallback((skill: MarketplaceSkill) => installedMembers(skill).length, [installedMembers])
  const isInstalled = useCallback(
    (skill: MarketplaceSkill) =>
      installedPlugins(skill).length > 0 ||
      (skill.members.length > 0 && installedCount(skill) === skill.members.length),
    [installedCount, installedPlugins]
  )
  const getUninstallPlan = useCallback(
    (skill: MarketplaceSkill): MarketplaceUninstallPlan => {
      const pluginIdSet = new Set<string>()
      const standaloneSkills: { readonly skillId: string; readonly path: string; readonly name: string }[] = []
      for (const member of installedMembers(skill)) {
        if (member.sourcePluginId) {
          pluginIdSet.add(member.sourcePluginId)
        } else {
          standaloneSkills.push({ skillId: member.skillId, path: member.path, name: member.name })
        }
      }
      for (const plugin of installedPlugins(skill)) {
        pluginIdSet.add(plugin.id)
      }

      const pluginIds = [...pluginIdSet]
      const resolvedPlugins: PluginCatalogItem[] = []
      const truePlugins: PluginCatalogItem[] = []
      const unresolvedPluginIds: string[] = []
      for (const pluginId of pluginIds) {
        const plugin = installedPluginsById.get(pluginId)
        if (!plugin) {
          unresolvedPluginIds.push(pluginId)
          continue
        }
        resolvedPlugins.push(plugin)
        if (isTruePlugin(plugin)) {
          truePlugins.push(plugin)
        }
      }

      const ownershipUnresolved =
        unresolvedPluginIds.length > 0 ||
        (!pluginsCatalogReady && (pluginIds.length > 0 || isGithubPluginPackage(skill)))
      const fingerprint = JSON.stringify({
        pluginIds,
        standaloneSkillIds: standaloneSkills.map((member) => member.skillId),
        unresolvedPluginIds,
        ownershipUnresolved
      })

      return {
        fingerprint,
        pluginIds,
        resolvedPlugins,
        truePlugins,
        standaloneSkills,
        unresolvedPluginIds,
        ownershipUnresolved
      }
    },
    [installedMembers, installedPlugins, installedPluginsById, isGithubPluginPackage, pluginsCatalogReady]
  )
  // Root provenance identifies older single-skill installs without downloading again.
  // Legacy collections need a ZIP manifest before their completeness can be known.
  const available = catalog.data ?? (sourceId ? undefined : partial)
  const items = useMemo(
    () =>
      available?.map((skill) => {
        const manifest = !skill.subscription && manifests.get(skill.id)
        if (manifest && manifest.revision === marketplaceRevision(skill))
          return {
            ...skill,
            members: manifest.members,
            membersKnown: manifest.membersKnown,
            isCollection: manifest.isCollection
          }
        const local = skill.subscription ? undefined : installedSources.get(marketplaceSkillSource(skill.id, ''))
        return !skill.membersKnown && local?.namespace === marketplaceSkillNamespace(skill.id)
          ? { ...skill, membersKnown: true, isCollection: false, members: [{ path: '', name: local.name }] }
          : skill
      }),
    [available, installedSources, manifests]
  )

  const completePluginInstall = useCallback(
    async (skill: MarketplaceSkill, installedPluginItem: PluginCatalogItem) => {
      const name = localizeMarketplaceText(skill.name, i18n.language)
      const contents = {
        members:
          installedPluginItem.skills.length > 0
            ? installedPluginItem.skills.map((member) => ({ path: member.relativeDir, name: member.name }))
            : skill.members,
        membersKnown: true,
        isCollection:
          installedPluginItem.skills.length > 1 ||
          installedPluginItem.skills.some((member) => member.relativeDir !== '')
      }
      await Promise.all([
        mutateCatalog((items) => items?.map((item) => (item.id === skill.id ? { ...item, ...contents } : item)), {
          revalidate: false
        }),
        mutate<MarketplaceSkillDetail>(
          skill.subscription
            ? ['skill.subscription.detail', skill.subscription.sourceId, skill.id]
            : ['skill.marketplace.detail', skill.id],
          (item) => (item ? { ...item, ...contents } : item),
          { revalidate: false }
        )
      ])
      await Promise.allSettled([
        invalidate(),
        invalidateCache('/mcp-servers'),
        refreshPluginsCatalog?.() ?? Promise.resolve()
      ])
      setFailures((current) => ({ ...current, [skill.id]: [] }))
      toast.success(t('settings.skills.installSuccess', { name }))
    },
    [i18n.language, invalidate, invalidateCache, mutate, mutateCatalog, refreshPluginsCatalog, t]
  )

  const mutateSkill = useCallback(
    async (
      skill: MarketplaceSkill,
      action: 'install' | 'uninstall',
      confirmedPlan?: MarketplaceUninstallPlan,
      memberPaths?: string[]
    ) => {
      if (pending.current.has(skill.id)) return false
      pending.current.add(skill.id)
      setMutating(new Set(pending.current))
      setFailures((current) => ({ ...current, [skill.id]: [] }))
      const name = localizeMarketplaceText(skill.name, i18n.language)
      try {
        if (action === 'install') {
          const result = skill.subscription
            ? await ipcApi.request('skill.subscription.install', {
                sourceId: skill.subscription.sourceId,
                itemId: skill.id
              })
            : await ipcApi.request('skill.marketplace.install', {
                id: skill.id,
                ...(memberPaths ? { memberPaths } : {})
              })
          const contents = {
            members: result.members,
            membersKnown: true,
            isCollection: result.members.some((m) => m.path !== '')
          }
          await Promise.all([
            skill.subscription
              ? mutateCatalog(
                  (items) => items?.map((item) => (item.id === skill.id ? { ...item, ...contents } : item)),
                  {
                    revalidate: false
                  }
                )
              : rememberMembers({ ...skill, ...contents }),
            mutate<MarketplaceSkillDetail>(
              skill.subscription
                ? ['skill.subscription.detail', skill.subscription.sourceId, skill.id]
                : ['skill.marketplace.detail', skill.id],
              (item) => (item ? { ...item, ...contents } : item),
              { revalidate: false }
            )
          ])
          setFailures((current) => ({ ...current, [skill.id]: result.failed }))
          if (result.failed.length) {
            toast.error(
              t('marketplace.partial_install', {
                installed: result.installed.length + result.alreadyInstalled.length,
                total: result.members.length
              })
            )
          } else {
            toast.success(t('settings.skills.installSuccess', { name }))
          }
          return result.failed.length === 0
        }

        const plan = confirmedPlan ?? getUninstallPlan(skill)
        if (plan.ownershipUnresolved) {
          logger.warn('Blocked marketplace uninstall with unresolved plugin ownership', {
            id: skill.id,
            unresolvedPluginIds: plan.unresolvedPluginIds
          })
          toast.error(t('common.delete_failed'))
          return false
        }
        const failed: MarketplaceInstallResult['failed'] = []
        const pendingCleanup: string[] = []
        const pluginById = new Map(plan.resolvedPlugins.map((plugin) => [plugin.id, plugin]))
        for (const pluginId of plan.pluginIds) {
          const pluginName = pluginById.get(pluginId)?.display?.displayName || pluginId
          try {
            await ipcApi.request('plugin.uninstall', plan.cleanupOnly ? { pluginId, cleanupOnly: true } : { pluginId })
          } catch (error) {
            if (error instanceof Error && 'code' in error && error.code === pluginErrorCodes.CLEANUP_PENDING) {
              pendingCleanup.push(pluginId)
            }
            failed.push({
              path: pluginId,
              name: pluginName,
              error: error instanceof Error ? error.message : String(error)
            })
          }
        }
        for (const member of plan.standaloneSkills) {
          try {
            const result = await ipcApi.request('skill.uninstall', { skillId: member.skillId })
            if (!result.success) throw result.error
          } catch (error) {
            failed.push({
              path: member.path,
              name: member.name,
              error: error instanceof Error ? error.message : String(error)
            })
          }
        }
        if (plan.pluginIds.length > 0) {
          await Promise.allSettled([invalidateCache('/mcp-servers'), refreshPluginsCatalog?.() ?? Promise.resolve()])
        }
        setFailures((current) => ({ ...current, [skill.id]: failed }))
        if (failed.length) {
          logger.warn('Marketplace uninstall failed', { id: skill.id, failed })
          toast.error(t('common.delete_failed'))
        } else {
          toast.success(t('common.success'))
        }
        if (pendingCleanup.length) {
          const remaining = (plugin: PluginCatalogItem) => pendingCleanup.includes(plugin.id)
          return {
            ...plan,
            cleanupOnly: true,
            pluginIds: pendingCleanup,
            standaloneSkills: [],
            resolvedPlugins: plan.resolvedPlugins.filter(remaining),
            truePlugins: plan.truePlugins.filter(remaining)
          } satisfies MarketplaceUninstallPlan
        }
        return failed.length === 0
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        setFailures((current) => ({ ...current, [skill.id]: [{ path: '', name, error: message }] }))
        logger.warn('Marketplace mutation failed', { id: skill.id, action, error: message })
        toast.error(
          `${t(action === 'install' ? 'settings.skills.installFailed' : 'common.delete_failed', { name })}: ${message}`
        )
        return false
      } finally {
        try {
          await invalidate()
        } catch (error) {
          logger.warn('Failed to refresh installed skills', { error })
        }
        pending.current.delete(skill.id)
        setMutating(new Set(pending.current))
      }
    },
    [
      rememberMembers,
      getUninstallPlan,
      i18n.language,
      invalidate,
      invalidateCache,
      mutate,
      mutateCatalog,
      refreshPluginsCatalog,
      t
    ]
  )

  return {
    curatedCount:
      (cache.get('skill.marketplace.list')?.data as MarketplaceSkill[] | undefined)?.length ??
      persistedCatalog?.length ??
      null,
    catalog: {
      ...catalog,
      data: items,
      isLoading: !items && (catalog.isLoading || cached.isLoading),
      error: catalog.error ?? cached.error
    },
    rememberMembers,
    skipped: sourceSummary?.sourceId === sourceId ? sourceSummary.skipped : (cached.data?.skipped ?? 0),
    installed,
    installedCount,
    installedMembers,
    isGithubPluginPackage,
    isInstalled,
    getUninstallPlan,
    pluginsCatalogStatus,
    pluginsCatalogError,
    refreshPluginsCatalog,
    mutating,
    failures,
    mutateSkill,
    completePluginInstall
  }
}
