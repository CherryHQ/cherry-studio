import { useEffect, useRef, useState } from 'react'

import type { ListView } from '../server/listView'
import { useGitHubClient, useGitHubPage } from './pageApi'

export function useListView<View extends ListView>(route: View['route'], defaults: View['preferences']) {
  const { data } = useGitHubPage()
  const client = useGitHubClient()
  const account = 'account' in data ? data.account : null
  const initial = data.view?.route === route ? (data.view as View) : undefined
  const [viewMode, setViewMode] = useState<View['mode']>(initial?.mode ?? 'grouped')
  const [preferencesByAccount, setPreferencesByAccount] = useState<Readonly<Record<string, View['preferences']>>>(() =>
    account && initial ? { [account]: initial.preferences } : {}
  )
  const preferences = account ? (preferencesByAccount[account] ?? defaults) : defaults
  const [searchInput, setInput] = useState('')
  const [debouncedQuery, setQuery] = useState('')
  function setSearchInput(value: string) {
    setInput(value)
    if (!value.trim()) setQuery('')
  }
  useEffect(() => {
    if (!searchInput.trim()) return
    const timer = window.setTimeout(() => setQuery(searchInput.trim()), 260)
    return () => window.clearTimeout(timer)
  }, [searchInput])

  const revision = useRef(0)
  useEffect(() => {
    if (
      !account ||
      (preferences === (initial?.preferences ?? defaults) &&
        (initial?.mode ?? 'grouped') === viewMode &&
        revision.current === 0)
    )
      return
    void client.list
      .view({ revision: ++revision.current, view: { route, mode: viewMode, preferences } as View })
      .catch(() => {})
  }, [account, defaults, initial, preferences, client, route, viewMode])
  return {
    preferencesByAccount,
    setPreferencesByAccount,
    viewMode,
    setViewMode,
    searchInput,
    setSearchInput,
    debouncedQuery
  }
}
