import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import useSWR, { useSWRConfig } from 'swr'

import { useDataChange, useInvalidateCache, useQuery } from '@data/hooks/useDataApi'
import { loggerService } from '@logger'
import i18n from '@renderer/i18n/resolver'
import { ipcApi } from '@renderer/ipc'
import { toastAppError } from '@renderer/services/AppErrorDetailService'
import { searchSkills, SKILL_SEARCH_FAILED_ERROR } from '@renderer/utils/skillSearch'
import type {
  InstalledSkill,
  LocalSkill,
  RepositorySkillRegistry,
  SkillCatalogEntry,
  SkillResult,
  SkillSearchResult,
  SkillSearchSource,
  SystemSkillCandidate
} from '@shared/types/skill'

export function useSkillMemberSelection() {
  const [selected, setSelected] = useState(new Set<string>())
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
  return { selected, toggle }
}

export function useSkillRepository(source: { registry: RepositorySkillRegistry; repository: string } | null) {
  return useSWR(
    source ? (['skill.marketplace.scan_repo', source.registry, source.repository.toLowerCase()] as const) : null,
    ([, registry, repository]) => ipcApi.request('skill.marketplace.scan_repo', { repository, registry }),
    { dedupingInterval: 60000, revalidateOnFocus: false, revalidateOnReconnect: false, shouldRetryOnError: false }
  )
}

const logger = loggerService.withContext('useSkills')

// Stable fallback while the /skills query is in flight. An inline `data ?? []`
// would change identity every render, and AgentComposer re-registers its skills
// launcher whenever the array changes — an infinite render loop during load.
const EMPTY_SKILLS: readonly InstalledSkill[] = Object.freeze([])

function skillErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) return error.message
  if (typeof error === 'string' && error.trim().length > 0) return error
  return i18n.t('error.unknown')
}

function searchFailureMessage(cause: unknown): string {
  if (cause instanceof Error && cause.message.trim().length > 0) return cause.message
  if (typeof cause === 'string' && cause.trim().length > 0) return cause
  return SKILL_SEARCH_FAILED_ERROR
}

function unwrapSkillResult<T>(result: SkillResult<T>): T {
  if (result.success) return result.data
  throw new Error(skillErrorMessage(result.error))
}

function logAndRethrowSkillMutationError(action: string, error: unknown): never {
  const message = skillErrorMessage(error)
  logger.error(`Failed to ${action}`, { error: message })
  throw error instanceof Error ? error : new Error(message)
}

const SKILL_CATALOG_KEY = 'skill.list_catalog'
const AGENT_SKILLS_KEY = 'skill.list_for_agent'

/** Refresh both SQLite consumers and the filesystem-enriched catalog after skill mutations. */
export function useInvalidateSkills() {
  const invalidate = useInvalidateCache()
  const { mutate } = useSWRConfig()
  return useCallback(async () => {
    await Promise.all([
      invalidate('/skills'),
      mutate((key) => Array.isArray(key) && (key[0] === SKILL_CATALOG_KEY || key[0] === AGENT_SKILLS_KEY))
    ])
  }, [invalidate, mutate])
}

export function useSkillCatalog(search?: string, enabled = true) {
  const query = search?.trim() ? { search: search.trim() } : {}
  const { data, error, isLoading, isValidating, mutate } = useSWR<SkillCatalogEntry[], Error>(
    enabled ? [SKILL_CATALOG_KEY, query] : null,
    () => ipcApi.request('skill.list_catalog', query),
    { revalidateOnFocus: false, shouldRetryOnError: false, keepPreviousData: true }
  )
  useDataChange(enabled ? '/skills' : [], () => void mutate())
  useReconcileSkillsOnOpen(enabled)
  const refetch = useCallback(() => {
    void mutate()
  }, [mutate])
  return { data: data ?? [], error, isLoading, isRefreshing: isValidating, refetch }
}

async function refreshSkillsBestEffort(invalidate: ReturnType<typeof useInvalidateSkills>): Promise<void> {
  try {
    await invalidate()
  } catch (error) {
    logger.warn('Failed to refresh skills cache after IPC mutation', { error })
  }
}

/**
 * Reconcile the on-disk skill library into the catalog once each time a skill view opens, then
 * refresh skill lists. This is how skills an agent authored via native file tools (which never hit an
 * install route) surface without an app restart. Shared by every skill-list entry point — the
 * resource library and the agent edit dialog's Skills tab — so a skill becomes visible immediately
 * from wherever the user looks. Best-effort: a failure logs and resets so the next open retries,
 * and never blanks the list; the main process single-flights the actual reconcile.
 */
export function useReconcileSkillsOnOpen(enabled: boolean): void {
  const invalidate = useInvalidateSkills()
  const reconciled = useRef(false)
  useEffect(() => {
    if (!enabled) {
      reconciled.current = false
      return
    }
    if (reconciled.current) return
    reconciled.current = true
    let cancelled = false
    ipcApi
      .request('skill.reconcile', {})
      .then(() => {
        // refreshSkillsBestEffort swallows its own errors, so fire-and-forget is safe here.
        if (!cancelled) void refreshSkillsBestEffort(invalidate)
      })
      .catch((error) => {
        // Reset so re-opening the view retries instead of staying stuck after one failure.
        reconciled.current = false
        logger.warn('Failed to reconcile skills on open', { error })
      })
    return () => {
      cancelled = true
    }
  }, [enabled, invalidate])
}

/**
 * Hook to read installed skills.
 *
 * Pass `agentId` to get per-agent enablement state. Without `agentId`, the
 * hook returns the global skill library with `isEnabled` forced to false and
 * `isGlobalEnabled` carrying the library-wide switch.
 * Per-agent enablement is edited through the agent form and saved via
 * PATCH /agents (see `AgentEditDialog`), not through this hook.
 * `loading` covers the initial fetch; `refreshing` reports background
 * revalidation separately so cached rows can remain visible while consumers
 * that initialize editable state wait for the authoritative projection.
 */
export function useInstalledSkills(agentId?: string, options: { enabled?: boolean } = {}) {
  const enabled = options.enabled !== false
  const globalQuery = useQuery('/skills', { enabled: enabled && !agentId })
  const agentQuery = useSWR<InstalledSkill[], Error>(
    enabled && agentId ? ([AGENT_SKILLS_KEY, agentId] as const) : null,
    () => ipcApi.request('skill.list_for_agent', { agentId: agentId! }),
    { revalidateOnFocus: false, shouldRetryOnError: false, keepPreviousData: true }
  )
  const refetchGlobal = globalQuery.refetch
  const mutateAgent = agentQuery.mutate
  useDataChange(enabled ? (agentId ? ['/skills', '/agents'] : '/skills') : [], () => {
    if (agentId) void mutateAgent()
    else void refetchGlobal()
  })
  const refresh = useCallback(async () => {
    await ipcApi.request('skill.reconcile', {})
    if (agentId) return mutateAgent()
    return refetchGlobal()
  }, [agentId, mutateAgent, refetchGlobal])

  const data = agentId ? agentQuery.data : globalQuery.data
  const isLoading = agentId ? agentQuery.isLoading : globalQuery.isLoading
  const isRefreshing = agentId ? agentQuery.isValidating : globalQuery.isRefreshing
  const error = agentId ? agentQuery.error : globalQuery.error

  return {
    skills: data ?? (EMPTY_SKILLS as InstalledSkill[]),
    loading: isLoading,
    refreshing: isRefreshing,
    error: error?.message ?? null,
    refresh
  }
}

function buildAvailableSkills(globalSkills: readonly InstalledSkill[], localSkills: readonly LocalSkill[]) {
  const seen = new Set<string>()
  const available: LocalSkill[] = []

  for (const skill of globalSkills) {
    if (!skill.isEnabled) continue
    seen.add(skill.folderName)
    available.push({
      name: skill.name,
      description: skill.description ?? undefined,
      filename: skill.folderName
    })
  }

  for (const skill of localSkills) {
    if (seen.has(skill.filename)) continue
    seen.add(skill.filename)
    available.push({
      name: skill.name,
      description: skill.description,
      filename: skill.filename
    })
  }

  return available
}

export function useAvailableSkills(agentId?: string, workdir?: string, options: { enabled?: boolean } = {}) {
  const enabled = options.enabled ?? true
  const installed = useInstalledSkills(agentId, { enabled })
  const [localSkills, setLocalSkills] = useState<LocalSkill[]>([])
  const [localLoading, setLocalLoading] = useState(false)
  const [localError, setLocalError] = useState<string | null>(null)
  const [loadedLocalSkillsWorkdir, setLoadedLocalSkillsWorkdir] = useState<string>()
  const localRequestIdRef = useRef(0)
  const nextLocalRequestId = useCallback(() => {
    localRequestIdRef.current += 1
    return localRequestIdRef.current
  }, [])
  const invalidateLocalRequests = useCallback(() => {
    localRequestIdRef.current += 1
  }, [])

  const refreshLocalSkills = useCallback(async () => {
    const requestId = nextLocalRequestId()
    if (!workdir) {
      setLocalSkills([])
      setLocalError(null)
      setLocalLoading(false)
      setLoadedLocalSkillsWorkdir(undefined)
      return
    }

    setLocalLoading(true)
    setLocalError(null)

    try {
      const result = await ipcApi.request('skill.list_local', { workdir })
      const data = unwrapSkillResult(result)
      if (requestId === localRequestIdRef.current) {
        setLocalSkills(data)
        setLoadedLocalSkillsWorkdir(workdir)
      }
    } catch (error) {
      if (requestId !== localRequestIdRef.current) return
      const message = skillErrorMessage(error)
      setLocalSkills([])
      setLocalError(message)
      setLoadedLocalSkillsWorkdir(workdir)
      logger.warn('Failed to list local skills', { workdir, error: message })
    } finally {
      if (requestId === localRequestIdRef.current) setLocalLoading(false)
    }
  }, [nextLocalRequestId, workdir])

  useEffect(() => {
    if (!enabled) {
      invalidateLocalRequests()
      setLocalSkills([])
      setLocalError(null)
      setLocalLoading(false)
      setLoadedLocalSkillsWorkdir(undefined)
      return
    }

    void refreshLocalSkills()

    return invalidateLocalRequests
  }, [enabled, invalidateLocalRequests, refreshLocalSkills])

  const refreshInstalledSkills = installed.refresh
  const refresh = useCallback(async () => {
    await Promise.all([Promise.resolve(refreshInstalledSkills()), refreshLocalSkills()])
  }, [refreshInstalledSkills, refreshLocalSkills])

  const skills = useMemo(() => buildAvailableSkills(installed.skills, localSkills), [installed.skills, localSkills])
  const isInitialLocalLoad = enabled && Boolean(workdir) && loadedLocalSkillsWorkdir !== workdir

  return {
    skills,
    loading: installed.loading || localLoading || isInitialLocalLoad,
    error: installed.error ?? localError,
    refresh
  }
}

/** Discover and import skills from known system-level CLI directories. */
export function useSystemSkills(enabled = true) {
  const [skills, setSkills] = useState<SystemSkillCandidate[]>([])
  const [loading, setLoading] = useState(false)
  const [cause, setCause] = useState<unknown>(null)
  const [importing, setImporting] = useState<Set<string>>(() => new Set())
  const importingRef = useRef<Set<string>>(new Set())
  const invalidate = useInvalidateSkills()
  const requestIdRef = useRef(0)

  const discover = useCallback(async () => {
    const requestId = ++requestIdRef.current
    if (!enabled) {
      setSkills([])
      setCause(null)
      setLoading(false)
      return
    }

    setLoading(true)
    setCause(null)
    try {
      const discovered = await ipcApi.request('skill.discover_system', {})
      if (requestId === requestIdRef.current) setSkills(discovered)
    } catch (caught) {
      if (requestId !== requestIdRef.current) return
      setSkills([])
      setCause(caught)
      logger.warn('Failed to discover system skills', { error: skillErrorMessage(caught) })
    } finally {
      if (requestId === requestIdRef.current) setLoading(false)
    }
  }, [enabled])

  useEffect(() => {
    void discover()
    return () => {
      requestIdRef.current += 1
    }
  }, [discover])

  /** Imports a candidate; failures toast unless `onFailure` takes them, e.g. for inline display inside a modal. */
  const importSkill = useCallback(
    async (
      skill: SystemSkillCandidate,
      options?: { onFailure?: (cause: unknown) => void }
    ): Promise<InstalledSkill | null> => {
      if (skill.status !== 'available') return null
      if (importingRef.current.has(skill.id)) return null
      importingRef.current.add(skill.id)
      setImporting((current) => new Set(current).add(skill.id))
      try {
        const installed = await ipcApi.request('skill.import_system', { directoryPath: skill.directoryPath })
        await refreshSkillsBestEffort(invalidate)
        await discover()
        return installed
      } catch (cause) {
        await discover()
        logger.error('Failed to import system skill', { error: skillErrorMessage(cause) })
        if (options?.onFailure) {
          options.onFailure(cause)
          return null
        }
        const name = skill.name.trim() || i18n.t('settings.skills.source.system')
        toastAppError(i18n.t('settings.skills.installFailed', { name }), cause, {
          source: 'skills',
          operation: 'skill.import_system',
          recordId: skill.id
        })
        return null
      } finally {
        importingRef.current.delete(skill.id)
        setImporting((current) => {
          const next = new Set(current)
          next.delete(skill.id)
          return next
        })
      }
    },
    [discover, invalidate]
  )

  return {
    skills,
    loading,
    error: cause == null ? null : skillErrorMessage(cause),
    cause,
    importSkill,
    importing,
    refresh: discover
  }
}

/**
 * Hook for searching skills across all 3 registries.
 */
export function useSkillSearch(source?: SkillSearchSource) {
  const [results, setResults] = useState<SkillSearchResult[]>([])
  const [searching, setSearching] = useState(false)
  const [cause, setCause] = useState<unknown>(null)
  const abortRef = useRef(0)

  const search = useCallback(
    async (query: string) => {
      const requestId = ++abortRef.current

      if (!query.trim()) {
        setResults([])
        setSearching(false)
        return
      }

      setSearching(true)
      setCause(null)

      try {
        const data = await searchSkills(query, source)
        if (requestId === abortRef.current) {
          setResults(data)
        }
      } catch (err) {
        if (requestId === abortRef.current) setCause(err)
      } finally {
        if (requestId === abortRef.current) {
          setSearching(false)
        }
      }
    },
    [source]
  )

  const clear = useCallback(() => {
    abortRef.current++
    setResults([])
    setSearching(false)
    setCause(null)
  }, [])

  return {
    results,
    searching,
    error: cause == null ? null : searchFailureMessage(cause),
    cause,
    search,
    clear
  }
}

/**
 * Hook for installing a skill from search results.
 */
export function useSkillInstall() {
  const [installingCounts, setInstallingCounts] = useState<Map<string, number>>(() => new Map())
  const invalidate = useInvalidateSkills()
  const installingKey = useMemo(() => installingCounts.keys().next().value ?? null, [installingCounts])

  const beginInstalling = useCallback((keys: string | string[]) => {
    setInstallingCounts((current) => {
      const next = new Map(current)
      for (const key of typeof keys === 'string' ? [keys] : keys) next.set(key, (next.get(key) ?? 0) + 1)
      return next
    })
  }, [])

  const finishInstalling = useCallback((keys: string | string[]) => {
    setInstallingCounts((current) => {
      const next = new Map(current)
      for (const key of typeof keys === 'string' ? [keys] : keys) {
        const count = next.get(key) ?? 0
        if (count <= 1) next.delete(key)
        else next.set(key, count - 1)
      }
      return next
    })
  }, [])

  const install = useCallback(
    async (installSource: string): Promise<{ skill: InstalledSkill | null; error?: string; cause?: unknown }> => {
      beginInstalling(installSource)
      try {
        const skill = unwrapSkillResult(await ipcApi.request('skill.install', { installSource }))
        await refreshSkillsBestEffort(invalidate)
        return { skill }
      } catch (err) {
        return { skill: null, error: skillErrorMessage(err), cause: err }
      } finally {
        finishInstalling(installSource)
      }
    },
    [beginInstalling, finishInstalling, invalidate]
  )

  const installRepository = useCallback(
    async (installSources: string[]) => {
      beginInstalling(installSources)
      try {
        const failures = await ipcApi.request('skill.marketplace.install_repo', { installSources })
        if (failures.length < installSources.length) await refreshSkillsBestEffort(invalidate)
        return new Map(failures.map(({ installSource, error }) => [installSource, error]))
      } catch (error) {
        const message = skillErrorMessage(error)
        return new Map(installSources.map((id) => [id, message]))
      } finally {
        finishInstalling(installSources)
      }
    },
    [beginInstalling, finishInstalling, invalidate]
  )

  const installFromZip = useCallback(
    async (zipFilePath: string): Promise<InstalledSkill | null> => {
      beginInstalling('zip')
      try {
        const skill = unwrapSkillResult(await ipcApi.request('skill.install_from_zip', { zipFilePath }))
        await refreshSkillsBestEffort(invalidate)
        return skill
      } catch (error) {
        logAndRethrowSkillMutationError('install skill from zip', error)
      } finally {
        finishInstalling('zip')
      }
    },
    [beginInstalling, finishInstalling, invalidate]
  )

  const installFromDirectory = useCallback(
    async (directoryPath: string): Promise<InstalledSkill | null> => {
      beginInstalling('directory')
      try {
        const skill = unwrapSkillResult(await ipcApi.request('skill.install_from_directory', { directoryPath }))
        await refreshSkillsBestEffort(invalidate)
        return skill
      } catch (error) {
        logAndRethrowSkillMutationError('install skill from directory', error)
      } finally {
        finishInstalling('directory')
      }
    },
    [beginInstalling, finishInstalling, invalidate]
  )

  const isInstalling = useCallback(
    (key?: string) => {
      if (!key) return installingCounts.size > 0
      return installingCounts.has(key)
    },
    [installingCounts]
  )

  return { installingKey, isInstalling, install, installRepository, installFromZip, installFromDirectory }
}
