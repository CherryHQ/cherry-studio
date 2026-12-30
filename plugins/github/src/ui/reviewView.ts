import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef } from 'react'

export function useLoadGitHubListOnEntry<T>(
  requestSequence: { current: number },
  load: (force: boolean, revalidate: boolean, displayed?: T) => Promise<void>,
  displayed?: T
): void {
  const entering = useRef(true)
  const getDisplayed = useEffectEvent(() => displayed)

  // React Activity disconnects effects when a tab is hidden but preserves its refs.
  useLayoutEffect(
    () => () => {
      entering.current = true
      requestSequence.current += 1
    },
    [requestSequence]
  )

  useLayoutEffect(() => {
    const revalidate = entering.current
    entering.current = false
    void load(revalidate && requestSequence.current > 0, revalidate, getDisplayed())
  }, [load, requestSequence])
}

export function inboxQueryKey(params: {
  readonly identityKey: string
  readonly query: string
  readonly filter: string
  readonly state: string
  readonly sort: string
  readonly repo?: string
  readonly author?: string
  readonly labels?: readonly string[]
  readonly draft?: string
  readonly review?: string
  readonly checks?: string
  readonly limit: number
}): string {
  return JSON.stringify([
    params.identityKey,
    params.filter,
    params.state,
    params.sort,
    params.repo ?? '',
    params.author ?? '',
    [...(params.labels ?? [])].sort(),
    params.draft ?? 'all',
    params.review ?? 'all',
    params.checks ?? 'all',
    params.limit,
    params.query
  ])
}

export function reviewKey(identityKey: string, owner: string, repo: string, number: number): string {
  return `${identityKey}\0${owner}/${repo}#${number}`
}

export function revisionKey(
  identityKey: string,
  owner: string,
  repo: string,
  number: number,
  revision: string
): string {
  return `${reviewKey(identityKey, owner, repo, number)}@${revision}`
}

export function issueQueryKey(params: {
  readonly identityKey: string
  readonly query: string
  readonly scope: string
  readonly repo: string | null
  readonly label: string | null
  readonly state: string
  readonly sort: string
  readonly limit: number
}): string {
  return JSON.stringify([
    params.identityKey,
    params.scope,
    params.repo ?? '',
    params.label ?? '',
    params.state,
    params.sort,
    params.limit,
    params.query
  ])
}

export function useIntentPrefetch<T>(
  onPrefetch: (target: T) => void,
  delayMs = 150
): {
  readonly schedule: (target: T) => void
  readonly cancel: () => void
} {
  const timerRef = useRef<number | null>(null)
  const callbackRef = useRef(onPrefetch)
  callbackRef.current = onPrefetch

  const cancel = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current)
      timerRef.current = null
    }
  }, [])

  const schedule = useCallback(
    (target: T) => {
      cancel()
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null
        callbackRef.current(target)
      }, delayMs)
    },
    [cancel, delayMs]
  )

  useEffect(() => cancel, [cancel])

  return { schedule, cancel }
}
