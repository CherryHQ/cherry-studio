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
import type { PluginCatalogItem } from '@shared/ipc/schemas/plugin'
import type { MarketplaceInstallResult, MarketplaceSkill, MarketplaceSkillDetail } from '@shared/types/skillMarketplace'
import {
  localizeMarketplaceText,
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

export async function loadMarketplaceSkills(): Promise<MarketplaceSkill[]> {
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
    offset += page.pagination.limit
  }
  return [...items.values()]
}

export function useMarketplace(sourceId: string | null = null, active = true) {
  const { t, i18n } = useTranslation()
  const { cache, mutate } = useSWRConfig()
  const [persistedCatalog, setPersistedCatalog] = usePersistCache('feature.marketplace.skill_catalog')
  const [sourceSummary, setSourceSummary] = useState<{ sourceId: string; skipped: number } | null>(null)
  const cached = useSWR(
    sourceId ? ['skill.subscription.cache', sourceId] : null,
    ([, id]) => ipcApi.request('skill.subscription.list', { sourceId: id }),
    { revalidateOnFocus: false, shouldRetryOnError: false }
  )
  const catalogKey = sourceId ? ['skill.subscription.catalog', sourceId] : 'skill.marketplace.list'
  const catalog = useSWR<MarketplaceSkill[]>(
    active ? catalogKey : null,
    async () => {
      if (!sourceId) return loadMarketplaceSkills()
      const snapshot = await ipcApi.request('skill.subscription.refresh', { sourceId })
      setSourceSummary({ sourceId, skipped: snapshot.skipped })
      return snapshot.items
    },
    {
      revalidateOnFocus: false,
      shouldRetryOnError: false,
      fallbackData: sourceId ? cached.data?.items : (persistedCatalog ?? undefined),
      onSuccess: (items) => {
        if (!sourceId) setPersistedCatalog(items)
      }
    }
  )
  const installed = useInstalledSkills()
  const extensionsCtx = useOptionalExtensionsContext()
  const invalidateCache = useInvalidateCache()
  const refreshPluginsCatalog = extensionsCtx?.refreshPluginsCatalog
  const pluginsCatalog = extensionsCtx?.pluginsCatalog ?? EMPTY_PLUGINS
  const mutateCatalog = catalog.mutate
  useReconcileSkillsOnOpen(true)
  const invalidate = useInvalidateSkills()
  const pending = useRef(new Set<string>())
  const [mutating, setMutating] = useState<ReadonlySet<string>>(() => new Set())
  const [failures, setFailures] = useState<Record<string, MarketplaceInstallResult['failed']>>({})
  const installedPluginsByIdentity = useMemo(
    () =>
      new Map(
        pluginsCatalog.flatMap((plugin) =>
          !plugin.builtin && plugin.sourceUrl ? [[githubPackageIdentity(plugin.sourceUrl), plugin] as const] : []
        )
      ),
    [pluginsCatalog]
  )
  const installedPluginsById = useMemo(
    () => new Map(pluginsCatalog.filter((plugin) => !plugin.builtin).map((plugin) => [plugin.id, plugin])),
    [pluginsCatalog]
  )
  const isGithubPluginPackage = useCallback(
    (skill: MarketplaceSkill) => skill.subscription?.kind === 'github' && !parseGithubSkillUrl(skill.subscription.url),
    []
  )
  const installedPlugin = useCallback(
    (skill: MarketplaceSkill) =>
      isGithubPluginPackage(skill)
        ? installedPluginsByIdentity.get(githubPackageIdentity(skill.subscription!.url))
        : undefined,
    [installedPluginsByIdentity, isGithubPluginPackage]
  )
  const installedSources = useMemo(
    () =>
      new Map(
        installed.skills
          .filter((skill) => skill.source === 'marketplace' || Boolean(skill.sourcePluginId))
          .flatMap((skill) => (skill.sourceUrl ? [[skillInstallIdentity(skill.sourceUrl), skill] as const] : []))
      ),
    [installed.skills]
  )
  const installedMembers = useCallback(
    (skill: MarketplaceSkill) => {
      if (skill.subscription) {
        const members = skill.membersKnown
          ? skill.members
          : [...installedSources.values()].flatMap((local) => {
              if (!local.sourceUrl?.startsWith(skill.subscription!.url + '#')) return []
              try {
                return [{ path: decodeURIComponent(new URL(local.sourceUrl).hash.slice(1)), name: local.name }]
              } catch {
                return []
              }
            })
        return members.flatMap((member) => {
          const local = installedSources.get(skillInstallIdentity(subscriptionMemberSource(skill, member.path)))
          return local ? [{ ...member, skillId: local.id, sourcePluginId: local.sourcePluginId ?? null }] : []
        })
      }
      return (
        skill.membersKnown
          ? skill.members
          : [...installedSources.values()].flatMap((local) => {
              if (local.namespace !== marketplaceSkillNamespace(skill.id) || !local.sourceUrl) return []
              try {
                const path = decodeURIComponent(new URL(local.sourceUrl).hash.slice(1))
                return [{ path, name: local.name }]
              } catch {
                return []
              }
            })
      ).flatMap((member) => {
        const local = installedSources.get(marketplaceSkillSource(skill.id, member.path))
        return local?.namespace === marketplaceSkillNamespace(skill.id)
          ? [{ ...member, skillId: local.id, sourcePluginId: local.sourcePluginId ?? null }]
          : []
      })
    },
    [installedSources]
  )
  const installedCount = useCallback((skill: MarketplaceSkill) => installedMembers(skill).length, [installedMembers])
  const isInstalled = useCallback(
    (skill: MarketplaceSkill) =>
      Boolean(installedPlugin(skill)) || (skill.members.length > 0 && installedCount(skill) === skill.members.length),
    [installedCount, installedPlugin]
  )
  const uninstallPlugin = useCallback(
    (skill: MarketplaceSkill): PluginCatalogItem | undefined => {
      const direct = installedPlugin(skill)
      if (direct && isTruePlugin(direct)) return direct
      for (const member of installedMembers(skill)) {
        if (!member.sourcePluginId) continue
        const plugin = installedPluginsById.get(member.sourcePluginId)
        if (plugin && isTruePlugin(plugin)) return plugin
      }
      return undefined
    },
    [installedMembers, installedPlugin, installedPluginsById]
  )
  // Root provenance identifies older single-skill installs without downloading again.
  // Legacy collections need a ZIP manifest before their completeness can be known.
  const items = useMemo(
    () =>
      catalog.data?.map((skill) => {
        const local = skill.subscription ? undefined : installedSources.get(marketplaceSkillSource(skill.id, ''))
        return !skill.membersKnown && local?.namespace === marketplaceSkillNamespace(skill.id)
          ? { ...skill, membersKnown: true, isCollection: false, members: [{ path: '', name: local.name }] }
          : skill
      }),
    [catalog.data, installedSources]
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
    async (skill: MarketplaceSkill, action: 'install' | 'uninstall') => {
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
            : await ipcApi.request('skill.marketplace.install', { id: skill.id })
          const contents = {
            members: result.members,
            membersKnown: true,
            isCollection: result.members.some((m) => m.path !== '')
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

        const failed: MarketplaceInstallResult['failed'] = []
        const uninstalledPlugins = new Set<string>()
        for (const member of installedMembers(skill)) {
          try {
            if (member.sourcePluginId) {
              if (!uninstalledPlugins.has(member.sourcePluginId)) {
                uninstalledPlugins.add(member.sourcePluginId)
                await ipcApi.request('plugin.uninstall', { pluginId: member.sourcePluginId })
              }
              continue
            }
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
        // Handle 0-skill (MCP-only) plugin packages whose installation is tracked only in the plugins catalog.
        const matchedPlugin = installedPlugin(skill)
        if (matchedPlugin && !uninstalledPlugins.has(matchedPlugin.id)) {
          uninstalledPlugins.add(matchedPlugin.id)
          try {
            await ipcApi.request('plugin.uninstall', { pluginId: matchedPlugin.id })
          } catch (error) {
            failed.push({
              path: '',
              name,
              error: error instanceof Error ? error.message : String(error)
            })
          }
        }
        if (uninstalledPlugins.size > 0) {
          await Promise.allSettled([invalidateCache('/mcp-servers'), refreshPluginsCatalog?.() ?? Promise.resolve()])
        }
        setFailures((current) => ({ ...current, [skill.id]: failed }))
        if (failed.length) {
          logger.warn('Marketplace uninstall failed', { id: skill.id, failed })
          toast.error(t('common.delete_failed'))
        } else {
          toast.success(t('common.success'))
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
      i18n.language,
      installedMembers,
      installedPlugin,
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
    skipped: sourceSummary?.sourceId === sourceId ? sourceSummary.skipped : (cached.data?.skipped ?? 0),
    installed,
    installedCount,
    installedPlugin,
    installedMembers,
    isGithubPluginPackage,
    isInstalled,
    uninstallPlugin,
    mutating,
    failures,
    mutateSkill,
    completePluginInstall
  }
}
