import type { ReactNode } from 'react'
import { createContext, use, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { useCache } from '@data/hooks/useCache'
import { loggerService } from '@logger'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { formatErrorMessageWithPrefix } from '@renderer/utils/error'
import { normalizeKnowledgeError } from '@renderer/utils/knowledgeError'

import type { RecallQueryContextValue, RecallResultContextValue, RecallResultItem, RecallResultState } from './types'
import { mapRecallResult, prependHistoryQuery } from './utils'

const logger = loggerService.withContext('KnowledgeV2RecallTest')

const RecallQueryContext = createContext<RecallQueryContextValue | null>(null)
const RecallResultContext = createContext<RecallResultContextValue | null>(null)

export const useRecallQuery = () => {
  const context = use(RecallQueryContext)

  if (!context) {
    throw new Error('Recall query components must be used within RecallTestProvider')
  }

  return context
}

export const useRecallResult = () => {
  const context = use(RecallResultContext)

  if (!context) {
    throw new Error('Recall result components must be used within RecallTestProvider')
  }

  return context
}

interface RecallTestProviderProps {
  baseId: string
  children: ReactNode
}

const RecallTestProvider = ({ baseId, children }: RecallTestProviderProps) => {
  const { t } = useTranslation()
  const latestSearchIdRef = useRef(0)
  const [query, setQuery] = useState('')
  const [historyQueriesByBaseId, setHistoryQueriesByBaseId] = useCache('knowledge.recall.search_queries')
  const [isHistoryOpen, setIsHistoryOpen] = useState(false)
  const [searchOutcome, setSearchOutcome] = useState<RecallResultState['searchOutcome']>(null)
  const [results, setResults] = useState<RecallResultItem[]>([])
  const [duration, setDuration] = useState(0)
  const [isSearching, setIsSearching] = useState(false)

  useEffect(() => {
    latestSearchIdRef.current += 1
    setQuery('')
    setIsHistoryOpen(false)
    setSearchOutcome(null)
    setResults([])
    setDuration(0)
    setIsSearching(false)

    return () => {
      latestSearchIdRef.current += 1
    }
  }, [baseId])

  const historyQueries = historyQueriesByBaseId[baseId] ?? []
  const historyItems = historyQueries.map((query) => ({ id: query, query }))
  const scoreKind = results[0]?.scoreKind ?? null
  const topScore = scoreKind === 'relevance' ? results.reduce((score, item) => Math.max(score, item.score), 0) : 0

  const runSearch = async () => {
    const trimmedQuery = query.trim()

    if (trimmedQuery.length === 0) {
      return
    }

    setHistoryQueriesByBaseId((prev) => ({
      ...prev,
      [baseId]: prependHistoryQuery(prev[baseId] ?? [], trimmedQuery)
    }))

    const searchId = latestSearchIdRef.current + 1
    latestSearchIdRef.current = searchId
    const searchBaseId = baseId
    const isCurrentSearch = () => latestSearchIdRef.current === searchId

    setIsSearching(true)
    setResults([])
    const startTime = performance.now()

    try {
      const searchResults = await ipcApi.request('knowledge.search', { baseId: searchBaseId, query: trimmedQuery })
      logger.info('Knowledge recall search IPC result', {
        baseId: searchBaseId,
        query: trimmedQuery,
        results: searchResults
      })
      if (!isCurrentSearch()) {
        return
      }
      setResults(searchResults.map(mapRecallResult))
      setSearchOutcome('success')
    } catch (error) {
      const normalizedError = normalizeKnowledgeError(error)
      logger.error('Knowledge recall search IPC failed', normalizedError, { baseId: searchBaseId, query: trimmedQuery })
      if (!isCurrentSearch()) {
        return
      }
      toast.error(formatErrorMessageWithPrefix(normalizedError, t('knowledge.recall.search_failed')))
      setSearchOutcome('failure')
    }

    if (!isCurrentSearch()) {
      return
    }

    setDuration(Math.round(performance.now() - startTime))
    setIsSearching(false)
  }

  const queryValue: RecallQueryContextValue = {
    state: {
      query,
      historyItems,
      isHistoryOpen
    },
    actions: {
      setQuery,
      setHistoryOpen: setIsHistoryOpen,
      runSearch,
      selectHistory: (item) => {
        setQuery(item.query)
        setIsHistoryOpen(false)
      },
      removeHistory: (historyId) =>
        setHistoryQueriesByBaseId((prev) => ({
          ...prev,
          [baseId]: (prev[baseId] ?? []).filter((item) => item !== historyId)
        })),
      clearHistory: () =>
        setHistoryQueriesByBaseId((prev) => ({
          ...prev,
          [baseId]: []
        }))
    },
    meta: { baseId }
  }
  const resultValue = useMemo<RecallResultContextValue>(
    () => ({
      state: {
        isSearching,
        searchOutcome,
        results,
        duration,
        topScore,
        scoreKind
      }
    }),
    [duration, isSearching, results, scoreKind, searchOutcome, topScore]
  )

  return (
    <RecallQueryContext value={queryValue}>
      <RecallResultContext value={resultValue}>{children}</RecallResultContext>
    </RecallQueryContext>
  )
}

export default RecallTestProvider
