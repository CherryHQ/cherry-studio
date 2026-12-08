import type {
  NativeHistoryAddUrlOptions,
  NativeHistoryItem,
  NativeHistoryQueryOptions,
  NativeHistoryVisit,
  NativeSessionHistory
} from './browserApiContract'

type ForkSession = Electron.Session & {
  history?: NativeSessionHistory
}

function getSessionHistory(ses: Electron.Session): NativeSessionHistory | undefined {
  const forkSession = ses as ForkSession
  if (
    forkSession.history &&
    typeof forkSession.history.enable === 'function' &&
    typeof forkSession.history.query === 'function'
  ) {
    return forkSession.history
  }
  return undefined
}

export function hasNativeSessionHistory(ses: Electron.Session): boolean {
  return getSessionHistory(ses) !== undefined
}

export function enableNativeSessionHistory(
  ses: Electron.Session,
  options?: { maxDays?: number; recordWebviews?: boolean }
): boolean {
  const history = getSessionHistory(ses)
  if (!history) return false
  history.enable(options)
  return true
}

export async function queryNativeSessionHistory(
  ses: Electron.Session,
  options: NativeHistoryQueryOptions = {}
): Promise<NativeHistoryItem[]> {
  const history = getSessionHistory(ses)
  if (!history) return []
  return history.query(options)
}

export async function autocompleteNativeSessionHistory(
  ses: Electron.Session,
  prefix: string,
  maxResults = 10
): Promise<NativeHistoryItem[]> {
  const history = getSessionHistory(ses)
  if (!history) return []
  return history.autocomplete(prefix, maxResults)
}

export async function getNativeSessionHistoryVisits(ses: Electron.Session, url: string): Promise<NativeHistoryVisit[]> {
  const history = getSessionHistory(ses)
  if (!history) return []
  return history.getVisits(url)
}

export async function addNativeSessionHistoryUrl(
  ses: Electron.Session,
  entry: NativeHistoryAddUrlOptions
): Promise<void> {
  const history = getSessionHistory(ses)
  if (!history) return
  await history.addUrl(entry)
}

export async function deleteNativeSessionHistoryUrl(ses: Electron.Session, url: string): Promise<void> {
  const history = getSessionHistory(ses)
  if (!history) return
  await history.deleteUrl(url)
}

export async function deleteNativeSessionHistoryRange(
  ses: Electron.Session,
  startTime: number,
  endTime: number
): Promise<void> {
  const history = getSessionHistory(ses)
  if (!history) return
  await history.deleteRange(startTime, endTime)
}

export async function clearNativeSessionHistory(ses: Electron.Session): Promise<void> {
  const history = getSessionHistory(ses)
  if (!history) return
  await history.deleteAll()
}

export function subscribeNativeSessionHistory(
  ses: Electron.Session,
  handlers: {
    onVisited?: (item: NativeHistoryItem) => void
    onVisitRemoved?: (info: { allHistory: boolean; urls: string[] }) => void
  }
): () => void {
  const history = getSessionHistory(ses)
  if (!history || typeof history.on !== 'function') return () => {}

  const onVisited = (_event: Electron.Event, item: NativeHistoryItem) => handlers.onVisited?.(item)
  const onVisitRemoved = (_event: Electron.Event, info: { allHistory: boolean; urls: string[] }) =>
    handlers.onVisitRemoved?.(info)

  if (handlers.onVisited) history.on('visited', onVisited)
  if (handlers.onVisitRemoved) history.on('visit-removed', onVisitRemoved)

  return () => {
    if (handlers.onVisited) history.removeListener('visited', onVisited)
    if (handlers.onVisitRemoved) history.removeListener('visit-removed', onVisitRemoved)
  }
}
