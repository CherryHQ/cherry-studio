import type { KnowledgeItemType, KnowledgeSearchScoreKind } from '@shared/data/types/knowledge'

export interface RecallHistoryItem {
  id: string
  query: string
}

export interface RecallResultItem {
  id: string
  sourceType: KnowledgeItemType
  sourceName: string
  chunkIndex: number
  tokenCount: number
  score: number
  scoreKind: KnowledgeSearchScoreKind
  rank: number
  content: string
  plainText: string
}

interface RecallQueryState {
  query: string
  historyItems: RecallHistoryItem[]
  isHistoryOpen: boolean
}

interface RecallResultState {
  isSearching: boolean
  hasSearched: boolean
  results: RecallResultItem[]
  duration: number
  topScore: number
  scoreKind: KnowledgeSearchScoreKind | null
}

interface RecallQueryActions {
  setQuery: (query: string) => void
  setHistoryOpen: (open: boolean) => void
  runSearch: () => void
  selectHistory: (item: RecallHistoryItem) => void
  removeHistory: (historyId: string) => void
  clearHistory: () => void
}

interface RecallQueryMeta {
  baseId: string
}

export interface RecallQueryContextValue {
  state: RecallQueryState
  actions: RecallQueryActions
  meta: RecallQueryMeta
}

export interface RecallResultContextValue {
  state: RecallResultState
}
