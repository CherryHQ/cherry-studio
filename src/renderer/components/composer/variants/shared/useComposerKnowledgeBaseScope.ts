import {
  type Dispatch,
  type RefObject,
  type SetStateAction,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState
} from 'react'

import type { KnowledgeBase } from '@shared/data/types/knowledge'

import type { ComposerDraftToken } from '../../tokens'
import { composerKnowledgeBaseTokenId, knowledgeBaseToComposerToken } from './composerTokens'

const KNOWLEDGE_BASE_IDS_KEY_SEPARATOR = '\u0000'

interface UseComposerKnowledgeBaseScopeParams {
  /** While true (input-history preview), draft-cache hydration holds for the live draft. */
  suspendDraftHydration?: boolean
  /** Knowledge base ids configured on the active assistant or Agent. */
  configuredKnowledgeBaseIds: readonly string[] | undefined
  allKnowledgeBases: KnowledgeBase[]
  isKnowledgeBasesLoading: boolean
  /** Whether the upstream knowledge-base query is enabled (`false` while deferred). */
  isKnowledgeBasesEnabled?: boolean
  scopeKey: string
  /** Optional topic/draft scope key when the caller keeps one hook instance across draft switches. */
  draftScopeKey?: string
  selectedKnowledgeBases: KnowledgeBase[]
  setSelectedKnowledgeBases: Dispatch<SetStateAction<KnowledgeBase[]>>
  knowledgeBaseRetrievalLabel?: string
  /** Ids saved in the draft cache, restored once the knowledge bases have loaded. */
  initialKnowledgeBaseIds: readonly string[]
  /**
   * The caller remounts this hook whenever `scopeKey` changes — the Agent composer's tool provider is
   * keyed by agent + session, the same granularity as the scope. That makes a selection already
   * present at mount a draft-cache seed belonging to `scopeKey`, to be pruned like any other, rather
   * than another conversation's leftover to clear. Chat keeps one provider across topics and so omits
   * this.
   */
  remountsOnScopeChange?: boolean
}

interface UseComposerKnowledgeBaseScopeResult {
  selectableKnowledgeBases: KnowledgeBase[]
  selectedKnowledgeBasesInScope: KnowledgeBase[]
  resolveKnowledgeBaseMarker: (marker: string) => ComposerDraftToken | null
  restoreKnowledgeBaseSelection: (baseIds: readonly string[], options?: { retryUnavailable?: boolean }) => void
  /** Whether the saved selection has been restored; draft writes must wait for this. */
  isKnowledgeBaseDraftHydrated: boolean
  /** True while a restored draft still has knowledge-base ids waiting on the loading catalog. */
  hasPendingKnowledgeBaseRestore: boolean
  /** Drops restored ids still waiting on the catalog; for content replaced without a restore. */
  pendingKnowledgeBaseRestoreIds: readonly string[] | null
  clearPendingKnowledgeBaseRestore: () => void
  resumePendingKnowledgeBaseRestore: (ids: readonly string[] | null | undefined) => void
  /** Ids to persist with the draft, including saved ids that are not selectable right now. */
  knowledgeBaseIdsRef: RefObject<string[]>
  /** Folds the current selection into `knowledgeBaseIdsRef`, keeping ids that are unavailable for now. */
  syncKnowledgeBaseIds: () => void
  /** Synchronously re-seeds `knowledgeBaseIdsRef` after the previous draft scope has been persisted. */
  resetKnowledgeBaseDraftScope: (nextInitialIds: readonly string[]) => void
}

/**
 * Owns knowledge-base availability, marker resolution, selection pruning, and the draft's saved
 * knowledge-base ids for one composer scope.
 */
export function useComposerKnowledgeBaseScope({
  suspendDraftHydration = false,
  configuredKnowledgeBaseIds,
  allKnowledgeBases,
  isKnowledgeBasesLoading,
  isKnowledgeBasesEnabled = true,
  scopeKey,
  draftScopeKey,
  selectedKnowledgeBases,
  setSelectedKnowledgeBases,
  knowledgeBaseRetrievalLabel,
  initialKnowledgeBaseIds,
  remountsOnScopeChange
}: UseComposerKnowledgeBaseScopeParams): UseComposerKnowledgeBaseScopeResult {
  const effectiveDraftScopeKey = draftScopeKey ?? scopeKey
  const effectiveDraftScopeKeyRef = useRef(effectiveDraftScopeKey)
  effectiveDraftScopeKeyRef.current = effectiveDraftScopeKey
  const selectedKnowledgeBasesScopeKeyRef = useRef<string | null>(remountsOnScopeChange ? scopeKey : null)
  const lastDraftScopeKeyRef = useRef(effectiveDraftScopeKey)
  const knowledgeBaseIdsRef = useRef([...initialKnowledgeBaseIds])
  const observedKnowledgeBaseSelectionKeyRef = useRef<string | null>(
    initialKnowledgeBaseIds.length === 0 ? JSON.stringify([]) : null
  )
  const [hydrationState, setHydrationState] = useState(() => ({
    draftScopeKey: effectiveDraftScopeKey,
    hydrated: initialKnowledgeBaseIds.length === 0
  }))
  if (hydrationState.draftScopeKey !== effectiveDraftScopeKey) {
    setHydrationState({
      draftScopeKey: effectiveDraftScopeKey,
      hydrated: initialKnowledgeBaseIds.length === 0
    })
  }
  const isKnowledgeBaseDraftHydrated =
    hydrationState.draftScopeKey === effectiveDraftScopeKey
      ? hydrationState.hydrated
      : initialKnowledgeBaseIds.length === 0

  const configuredKnowledgeBaseIdsKey = (configuredKnowledgeBaseIds ?? []).join(KNOWLEDGE_BASE_IDS_KEY_SEPARATOR)
  const configuredKnowledgeBaseIdSet = useMemo(
    () =>
      new Set(
        configuredKnowledgeBaseIdsKey ? configuredKnowledgeBaseIdsKey.split(KNOWLEDGE_BASE_IDS_KEY_SEPARATOR) : []
      ),
    [configuredKnowledgeBaseIdsKey]
  )
  const availableKnowledgeBaseIdsKey = useMemo(
    () => allKnowledgeBases.map((base) => base.id).join(KNOWLEDGE_BASE_IDS_KEY_SEPARATOR),
    [allKnowledgeBases]
  )
  const availableKnowledgeBaseIdSet = useMemo(
    () =>
      new Set(availableKnowledgeBaseIdsKey ? availableKnowledgeBaseIdsKey.split(KNOWLEDGE_BASE_IDS_KEY_SEPARATOR) : []),
    [availableKnowledgeBaseIdsKey]
  )
  const filterSelectableKnowledgeBases = useCallback(
    (bases: readonly KnowledgeBase[]) => {
      if (configuredKnowledgeBaseIdSet.size === 0)
        return bases.filter((base) => isKnowledgeBasesLoading || availableKnowledgeBaseIdSet.has(base.id))
      return bases.filter(
        (base) =>
          configuredKnowledgeBaseIdSet.has(base.id) &&
          (isKnowledgeBasesLoading || availableKnowledgeBaseIdSet.has(base.id))
      )
    },
    [availableKnowledgeBaseIdSet, configuredKnowledgeBaseIdSet, isKnowledgeBasesLoading]
  )
  const selectableKnowledgeBases = useMemo(
    () => filterSelectableKnowledgeBases(allKnowledgeBases),
    [allKnowledgeBases, filterSelectableKnowledgeBases]
  )
  const knowledgeBaseMarkerMap = useMemo(() => {
    const map = new Map<string, KnowledgeBase>()
    selectableKnowledgeBases.forEach((base) => {
      map.set(base.id, base)
      map.set(base.name, base)
      map.set(composerKnowledgeBaseTokenId(base), base)
    })
    return map
  }, [selectableKnowledgeBases])
  const resolveKnowledgeBaseMarker = useCallback(
    (marker: string): ComposerDraftToken | null => {
      const base = knowledgeBaseMarkerMap.get(marker)
      return base ? knowledgeBaseToComposerToken(base, knowledgeBaseRetrievalLabel) : null
    },
    [knowledgeBaseMarkerMap, knowledgeBaseRetrievalLabel]
  )
  const isSelectedKnowledgeBasesScopeCurrent = selectedKnowledgeBasesScopeKeyRef.current === scopeKey
  const selectedKnowledgeBasesInScope = useMemo(
    () => (isSelectedKnowledgeBasesScopeCurrent ? filterSelectableKnowledgeBases(selectedKnowledgeBases) : []),
    [filterSelectableKnowledgeBases, isSelectedKnowledgeBasesScopeCurrent, selectedKnowledgeBases]
  )

  /**
   * Re-select a persisted scope by id — used when editing a queued follow-up back into the composer.
   * Mapped through `selectableKnowledgeBases`, not the raw list, so a payload naming a base the
   * assistant no longer configures cannot come back as a checked-but-unsendable pick.
   *
   * With `retryUnavailable` (explicit draft restores), ids the catalog cannot offer yet are kept
   * with the draft and retried on availability changes: knowledge loading can be disabled (empty
   * composer) until a restored draft needs it, and dropping the ids here would strip their
   * still-unmatched tokens instead. Draft-cache hydration leaves this off so an unavailable saved
   * id stays persisted-but-unselected.
   */
  const [pendingKnowledgeBaseRestoreIds, setPendingKnowledgeBaseRestoreIds] = useState<readonly string[] | null>(null)
  const restoreKnowledgeBaseSelection = useCallback(
    (baseIds: readonly string[], options?: { retryUnavailable?: boolean }) => {
      const wanted = new Set(baseIds)
      const restored = selectableKnowledgeBases.filter((base) => wanted.has(base.id))
      if (options?.retryUnavailable) {
        const restoredIds = new Set(restored.map((base) => base.id))
        const pending = baseIds.filter((id) => !restoredIds.has(id))
        // The restored draft's scope replaces the persisted one outright: the content it belonged
        // to was already parked with its own snapshot, and unioning would leak its unavailable ids
        // into this draft's next save.
        knowledgeBaseIdsRef.current = [...new Set(baseIds)]
        setPendingKnowledgeBaseRestoreIds(pending.length > 0 ? pending : null)
        // An explicit restore supersedes the pending draft-cache hydration: it must not run later
        // and restore the cached scope over this one.
        setHydrationState({ draftScopeKey: effectiveDraftScopeKey, hydrated: true })
      } else {
        // A plain restore replaces the composer content: a retry still pending from previous
        // content must not merge its ids into the replacement when the catalog later offers them.
        setPendingKnowledgeBaseRestoreIds(null)
      }
      setSelectedKnowledgeBases(restored)
    },
    [effectiveDraftScopeKey, selectableKnowledgeBases, setSelectedKnowledgeBases]
  )

  /** Drops restored ids still waiting on the catalog; for content replaced without a restore. */
  const clearPendingKnowledgeBaseRestore = useCallback(() => {
    setPendingKnowledgeBaseRestoreIds(null)
  }, [])

  /** Re-attaches ids parked with their owning draft; for that content returning to the composer. */
  const resumePendingKnowledgeBaseRestore = useCallback((ids: readonly string[] | null | undefined) => {
    setPendingKnowledgeBaseRestoreIds(ids && ids.length > 0 ? [...ids] : null)
  }, [])

  // Retry restored ids the catalog could not offer when the restore ran.
  useEffect(() => {
    if (!pendingKnowledgeBaseRestoreIds || pendingKnowledgeBaseRestoreIds.length === 0) return
    const wanted = new Set(pendingKnowledgeBaseRestoreIds)
    const restorable = selectableKnowledgeBases.filter((base) => wanted.has(base.id))
    if (restorable.length === 0) return
    const restorableIds = new Set(restorable.map((base) => base.id))
    const remaining = pendingKnowledgeBaseRestoreIds.filter((id) => !restorableIds.has(id))
    setPendingKnowledgeBaseRestoreIds(remaining.length > 0 ? remaining : null)
    setSelectedKnowledgeBases((prev) => {
      const merged = [...prev, ...restorable.filter((base) => !prev.some((current) => current.id === base.id))]
      return merged.length === prev.length ? prev : merged
    })
  }, [pendingKnowledgeBaseRestoreIds, selectableKnowledgeBases, setSelectedKnowledgeBases])

  // Draft-persist effects see selection changes only through this identity, so it must keep these deps.
  const syncKnowledgeBaseIds = useCallback(() => {
    const selectedKnowledgeBaseIds = selectedKnowledgeBasesInScope.map((base) => base.id)
    const selectedKnowledgeBaseIdsKey = JSON.stringify(selectedKnowledgeBaseIds)
    if (observedKnowledgeBaseSelectionKeyRef.current === null) {
      observedKnowledgeBaseSelectionKeyRef.current = selectedKnowledgeBaseIdsKey
    } else if (observedKnowledgeBaseSelectionKeyRef.current !== selectedKnowledgeBaseIdsKey) {
      observedKnowledgeBaseSelectionKeyRef.current = selectedKnowledgeBaseIdsKey
      const selectableKnowledgeBaseIdSet = new Set(selectableKnowledgeBases.map((base) => base.id))
      const unresolvedKnowledgeBaseIds = knowledgeBaseIdsRef.current.filter(
        (id) => !selectableKnowledgeBaseIdSet.has(id)
      )
      knowledgeBaseIdsRef.current = [...new Set([...unresolvedKnowledgeBaseIds, ...selectedKnowledgeBaseIds])]
    }
  }, [selectableKnowledgeBases, selectedKnowledgeBasesInScope])

  const resetKnowledgeBaseDraftScope = useCallback((nextInitialIds: readonly string[]) => {
    lastDraftScopeKeyRef.current = effectiveDraftScopeKeyRef.current
    knowledgeBaseIdsRef.current = [...nextInitialIds]
    observedKnowledgeBaseSelectionKeyRef.current = nextInitialIds.length === 0 ? JSON.stringify([]) : null
  }, [])

  useEffect(() => {
    if (lastDraftScopeKeyRef.current === effectiveDraftScopeKey) return
    lastDraftScopeKeyRef.current = effectiveDraftScopeKey
    knowledgeBaseIdsRef.current = [...initialKnowledgeBaseIds]
    observedKnowledgeBaseSelectionKeyRef.current = initialKnowledgeBaseIds.length === 0 ? JSON.stringify([]) : null
  }, [effectiveDraftScopeKey, initialKnowledgeBaseIds])

  useEffect(() => {
    const scopeChanged = selectedKnowledgeBasesScopeKeyRef.current !== scopeKey
    selectedKnowledgeBasesScopeKeyRef.current = scopeKey
    if (scopeChanged) {
      // An assistant switch inside the same topic does not remount this hook: drop a restore
      // still pending from the previous scope so its ids cannot merge into the new selection.
      setPendingKnowledgeBaseRestoreIds(null)
    }
    setSelectedKnowledgeBases((prev) => {
      const next = scopeChanged ? [] : filterSelectableKnowledgeBases(prev)
      if (next.length === prev.length && next.every((base, index) => base.id === prev[index]?.id)) return prev
      return next
    })
  }, [filterSelectableKnowledgeBases, scopeKey, setSelectedKnowledgeBases])

  useEffect(() => {
    if (
      isKnowledgeBaseDraftHydrated ||
      isKnowledgeBasesLoading ||
      suspendDraftHydration ||
      (initialKnowledgeBaseIds.length > 0 && !isKnowledgeBasesEnabled)
    ) {
      return
    }

    const wantedIds = new Set(initialKnowledgeBaseIds)
    const restoredIds = selectableKnowledgeBases.filter((base) => wantedIds.has(base.id)).map((base) => base.id)
    observedKnowledgeBaseSelectionKeyRef.current = JSON.stringify(restoredIds)
    restoreKnowledgeBaseSelection(initialKnowledgeBaseIds)
    setHydrationState({ draftScopeKey: effectiveDraftScopeKey, hydrated: true })
  }, [
    effectiveDraftScopeKey,
    initialKnowledgeBaseIds,
    isKnowledgeBaseDraftHydrated,
    isKnowledgeBasesEnabled,
    isKnowledgeBasesLoading,
    restoreKnowledgeBaseSelection,
    selectableKnowledgeBases,
    suspendDraftHydration
  ])

  return {
    selectableKnowledgeBases,
    selectedKnowledgeBasesInScope,
    resolveKnowledgeBaseMarker,
    restoreKnowledgeBaseSelection,
    isKnowledgeBaseDraftHydrated,
    hasPendingKnowledgeBaseRestore: pendingKnowledgeBaseRestoreIds !== null && isKnowledgeBasesLoading,
    pendingKnowledgeBaseRestoreIds,
    clearPendingKnowledgeBaseRestore,
    resumePendingKnowledgeBaseRestore,
    knowledgeBaseIdsRef,
    syncKnowledgeBaseIds,
    resetKnowledgeBaseDraftScope
  }
}
