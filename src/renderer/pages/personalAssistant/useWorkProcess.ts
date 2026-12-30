import { useEffect, useMemo, useRef, useState } from 'react'

import { useDataChange, useQuery } from '@renderer/data/hooks/useDataApi'
import { toolResultService } from '@renderer/services/aiTransport'
import type { WorkCardData, WorkProcess } from '@shared/data/api/schemas/personalAssistant'

type Child = { workerRef: string; childPath: string[] }
type History = { anchor: string; pages: WorkProcess[]; loading: boolean }
const path = '/pa/works/:id/process'

export function useWorkProcess(work: WorkCardData, workspaceId?: string, child?: Child) {
  const query = { workspaceId, expectedRevision: work.revision, ...child }
  const key = JSON.stringify([work.workRef, query])
  const [checked, setChecked] = useState<string>()
  const { data, error, isLoading, mutate } = useQuery(path, {
    params: { id: work.workRef },
    query,
    swrOptions: { keepPreviousData: false, revalidateOnMount: false, shouldRetryOnError: false }
  })
  useEffect(() => {
    let active = true
    // Returning before a child request settles must still recheck the parent's access.
    setChecked(undefined)
    void mutate()
      .then(() => {
        if (active) setChecked(key)
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [key, mutate])
  const current = checked === key && !error ? data : undefined
  const retained = useRef(new Map<string, () => void>())
  useEffect(() => {
    const topics = new Set(current?.runs.map((run) => run.topicId))
    for (const [id, release] of retained.current) {
      if (topics.has(id)) continue
      release()
      retained.current.delete(id)
    }
    for (const id of topics) {
      if (!retained.current.has(id)) retained.current.set(id, toolResultService.retainTopic(id))
    }
  }, [current?.runs])
  useEffect(() => {
    const owners = retained.current
    return () => {
      owners.forEach((release) => release())
      owners.clear()
    }
  }, [])
  useDataChange([path, '/pa/works/:id', '/pa/scopes'], (effects) => {
    if (effects.some((effect) => effect.endpoint === path)) {
      for (const id of retained.current.keys()) toolResultService.invalidateTopic(id)
    }
    void mutate()
  })

  // Pages are contiguous only while the latest page still ends at their original cursor.
  const anchor = child && current?.olderCursor
  const [history, setHistory] = useState<History>()
  useEffect(() => setHistory(undefined), [key, anchor])
  const chain = history?.anchor === anchor ? history : undefined
  const pages = chain?.pages
  const before = pages?.length ? pages[0].olderCursor : anchor
  const loadingPage = !!chain?.loading
  const page = useQuery(path, {
    params: { id: work.workRef },
    query: { ...query, before },
    enabled: loadingPage,
    swrOptions: { keepPreviousData: false, revalidateOnMount: true, dedupingInterval: 0, shouldRetryOnError: false }
  })
  useEffect(() => {
    if (!chain?.loading || page.isRefreshing || page.isLoading) return
    if (page.data && !page.error) {
      setHistory({ ...chain, pages: [page.data, ...chain.pages], loading: false })
    } else {
      setHistory({ ...chain, loading: false })
      void mutate()
    }
  }, [chain, page.data, page.error, page.isLoading, page.isRefreshing, mutate])
  const process = useMemo(() => {
    if (!current || !pages?.length) return current
    const rows = [...pages, current].flatMap((page) => page.runs[0]?.messages ?? [])
    const messages = [...new Map(rows.map((message) => [message.id, message])).values()]
    return { ...current, olderCursor: before, runs: current.runs.map((run) => ({ ...run, messages })) }
  }, [current, pages, before])
  const loadOlder = anchor && before ? () => setHistory({ anchor, pages: pages ?? [], loading: true }) : undefined
  return { data: process, error, isLoading: isLoading || (!error && !current) || loadingPage, loadOlder }
}
