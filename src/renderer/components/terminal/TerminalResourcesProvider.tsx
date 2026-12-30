import { isEqual } from 'es-toolkit/compat'
import { createContext, use, useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import useSWR from 'swr'

import { useCache } from '@renderer/data/hooks/useCache'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import { popup } from '@renderer/services/popup'
import { toast } from '@renderer/services/toast'
import { resolveTerminalShellForLanguage, type TerminalCreateShell } from '@renderer/utils/codeLanguage'
import { isIdleUserTerminal, type TerminalResourceState, type TerminalResourceView } from '@shared/types/terminal'

import { useRightPanelActions, useRightPanelState } from '../chat/panes/Shell'
import { newTerminalPresentation, type TerminalPresentation } from './terminalBlockLayout'

type TerminalRef = Pick<TerminalResourceView, 'id' | 'host'>
type TerminalCloseResult = 'closed' | 'unconfirmed' | 'rejected' | 'cancelled'
type TerminalList = { resources: TerminalResourceView[]; truncated: boolean }

const withoutProgress = (list?: TerminalList) =>
  list && { ...list, resources: list.resources.map((item) => ({ ...item, revision: 0, outputCursor: 0 })) }

async function lookup(sessionId: string, id: string, generation: string) {
  const { resources } = await ipcApi.request('terminal.list', { sessionId, selectedId: id })
  return resources.find(
    (item) => item.host.conversationId === sessionId && item.id === id && item.host.generation === generation
  )
}

function useTerminalResourcesState(sessionId: string, active: boolean, extraVisible = false) {
  const { t } = useTranslation()
  const panel = useRightPanelActions()
  const [tabs, setTabs] = useCache(`agent.resource_tabs.${sessionId || 'unbound'}`)
  const [claimId, setClaimId] = useState<string | null>(null)
  const [showSeq, setShowSeq] = useState(0)
  const [liveCalls, setLiveCalls] = useState(0)
  const [creating, setCreating] = useState(false)
  const [closingIds, setClosingIds] = useState<string[]>([])
  const presentations = useRef(new Map<string, TerminalPresentation>())
  const presentation = (ref: TerminalRef) => {
    const key = `${ref.host.generation}:${ref.id}`
    let value = presentations.current.get(key)
    if (!value) {
      value = newTerminalPresentation()
      presentations.current.set(key, value)
    }
    return value
  }
  const closes = useRef(new Map<string, Promise<TerminalCloseResult>>())
  const closeIntents = tabs.closeIntents
  const visible = (useRightPanelState().presentationOpen || extraVisible) && active
  const [closeError, setCloseError] = useState<{ ref: TerminalRef; message: string } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [previousSessionId, setPreviousSessionId] = useState(sessionId)
  const currentSession = useRef(sessionId)
  currentSession.current = sessionId
  const present = useRef(active)
  present.current = active
  useEffect(
    () => () => {
      present.current = false
    },
    []
  )
  const selectedId = useRef(tabs.selectedTerminalId)
  const observed = useRef<TerminalResourceView[]>([])
  if (previousSessionId !== sessionId) {
    setPreviousSessionId(sessionId)
    setClaimId(null)
    setCreating(false)
    setClosingIds([])
    setCloseError(null)
    setError(null)
    observed.current = []
  }
  selectedId.current = tabs.selectedTerminalId
  const {
    data,
    error: loadError,
    mutate
  } = useSWR(
    sessionId ? ['terminal-resources', sessionId] : null,
    async () => {
      const result = await ipcApi.request('terminal.list', { sessionId, selectedId: selectedId.current ?? undefined })
      const listed = result.resources.filter((item) => item.host.conversationId === sessionId)
      if (result.truncated) {
        for (const ref of closeIntents) {
          if (listed.some((item) => item.id === ref.id)) continue
          const exact = await lookup(sessionId, ref.id, ref.host.generation)
          if (exact) listed.push(exact)
        }
      }
      return {
        ...result,
        resources: listed.map((item) => {
          const newer = observed.current.find(
            (previous) =>
              previous.host.conversationId === sessionId &&
              previous.host.generation === item.host.generation &&
              previous.id === item.id &&
              previous.revision > item.revision
          )
          return newer ?? item
        })
      }
    },
    {
      refreshInterval: visible || liveCalls || closeIntents.length ? 500 : 0,
      dedupingInterval: 200,
      // Views report every frame; output progress alone changes nothing this list shows.
      compare: (first, second) => isEqual(withoutProgress(first), withoutProgress(second))
    }
  )
  useIpcOn('agent.workspace.cleanup_changed', () => {
    void mutate()
  })
  const completeList = useRef(false)
  completeList.current = !!data && !data.truncated
  const queuedRefresh = useRef<string | null>(null)
  const observeCall = useCallback(
    (toolCallId: string, toolTaskId: string, running: boolean) => {
      // Lazy timelines can mount many settled cards after the initial list request.
      const refresh = () => {
        if (queuedRefresh.current === sessionId || currentSession.current !== sessionId) return
        queuedRefresh.current = sessionId
        queueMicrotask(() => {
          if (queuedRefresh.current !== sessionId) return
          queuedRefresh.current = null
          if (currentSession.current === sessionId && present.current) void mutate()
        })
      }
      if (!running) {
        const cached = observed.current.find((item) => item.toolCallId === toolCallId && item.toolTaskId === toolTaskId)
        if (cached ? cached.process.kind === 'running' || cached.process.kind === 'starting' : completeList.current)
          refresh()
        return
      }
      setLiveCalls((count) => count + 1)
      return () => {
        setLiveCalls((count) => count - 1)
        refresh()
      }
    },
    [sessionId, mutate]
  )
  const resources = data?.resources ?? []
  observed.current = resources
  useEffect(() => {
    if (!data) return
    setTabs((current) => {
      const added = data.resources.filter(
        (item) =>
          item.host.conversationId === sessionId &&
          item.kind === 'pty' &&
          !current.terminals.some((tab) => tab.id === item.id) &&
          !current.hiddenTerminalIds.includes(item.id)
      )
      if (!added.length) return current
      return {
        ...current,
        terminals: [
          ...current.terminals,
          ...added.map((item, index) => ({
            id: item.id,
            generation: item.host.generation,
            title: `${item.shell} ${current.terminals.length + index + 1}`
          }))
        ]
      }
    })
  }, [data, setTabs, sessionId])
  const finishClose = useCallback(
    (closed: TerminalRef[]) => {
      for (const ref of closed) presentations.current.delete(`${ref.host.generation}:${ref.id}`)
      const ids = new Set<string>(closed.map((ref) => ref.id))
      const matches = (ref: TerminalRef) =>
        closed.some((item) => item.id === ref.id && item.host.generation === ref.host.generation)
      setTabs((current) => ({
        ...current,
        closeIntents: current.closeIntents.filter((ref) => !matches(ref)),
        hiddenTerminalIds: [...new Set([...current.hiddenTerminalIds, ...ids])],
        selectedTerminalId:
          current.selectedTerminalId && ids.has(current.selectedTerminalId) ? null : current.selectedTerminalId
      }))
      setClaimId((current) => (current && ids.has(current) ? null : current))
      setCloseError((current) => (current && matches(current.ref) ? null : current))
    },
    [setTabs]
  )
  useEffect(() => {
    const completed = closeIntents.filter((ref) =>
      data?.resources.some(
        (item) => item.id === ref.id && item.host.generation === ref.host.generation && item.cleanup === 'confirmed'
      )
    )
    if (completed.length) finishClose(completed)
  }, [data, closeIntents, finishClose])
  const update = useCallback(
    (resource: TerminalResourceState) => {
      if (currentSession.current !== sessionId || resource.host.conversationId !== sessionId) return
      void mutate(
        (current) => {
          const previous = current?.resources.find((item) => item.id === resource.id)
          if (previous && previous.revision >= resource.revision) return current
          const next = { ...previous, ...resource }
          return {
            resources: previous
              ? (current?.resources ?? []).map((item) => (item.id === resource.id ? next : item))
              : [...(current?.resources ?? []), next],
            truncated: current?.truncated ?? false
          }
        },
        { revalidate: false }
      )
    },
    [mutate, sessionId]
  )
  const show = useCallback(
    (id: string, title?: string, generation?: string, options?: { openPanel?: boolean }) => {
      setTabs((current) => ({
        ...current,
        selectedTerminalId: id,
        hiddenTerminalIds: current.hiddenTerminalIds.filter((item) => item !== id),
        terminals: current.terminals.some((item) => item.id === id)
          ? [...current.terminals]
          : [
              ...current.terminals,
              { id, generation, title: `${title ?? t('terminal.title')} ${current.terminals.length + 1}` }
            ]
      }))
      void mutate()
      if (options?.openPanel !== false) {
        setShowSeq((seq) => seq + 1)
        panel.requestOpen('terminal', { userInitiated: true })
      }
    },
    [setTabs, mutate, panel, t]
  )
  const close = (id: string): Promise<TerminalCloseResult> => {
    const generation =
      tabs.terminals.find((tab) => tab.id === id)?.generation ??
      observed.current.find((item) => item.id === id)?.host.generation
    if (!generation) return Promise.resolve('rejected')
    const key = JSON.stringify([sessionId, generation, id])
    const pending = closes.current.get(key)
    if (pending) return pending
    const resolveResource = () =>
      observed.current.find(
        (item) => item.id === id && item.host.generation === generation && item.host.conversationId === sessionId
      ) ?? lookup(sessionId, id, generation)
    const work = (async (): Promise<TerminalCloseResult> => {
      try {
        const resource = await resolveResource()
        if (!resource || currentSession.current !== sessionId) return 'rejected'
        const ref = { id: resource.id, host: resource.host }
        const stop = (target: TerminalResourceState, onlyIfIdle: boolean) => {
          setClosingIds((current) => [...current, id])
          return ipcApi.request('terminal.stop', {
            ref,
            operationId: crypto.randomUUID(),
            controlRevision: target.controlRevision,
            cancelRevision: target.cancelRevision,
            onlyIfIdle
          })
        }
        let receipt = isIdleUserTerminal(resource) ? await stop(resource, true) : undefined
        if (receipt?.kind === 'rejected' && receipt.reason === 'busy') {
          if (currentSession.current !== sessionId) return 'rejected'
          setClosingIds((current) => current.filter((item) => item !== id))
          receipt = undefined
        }
        if (resource.cleanup !== 'confirmed' && !receipt) {
          const confirmed = await popup.confirm({
            title: t('terminal.close'),
            content: t('terminal.close_confirm'),
            okText: t('terminal.close'),
            cancelText: t('common.cancel'),
            okButtonProps: { danger: true }
          })
          if (!confirmed) return 'cancelled'
          if (currentSession.current !== sessionId) return 'rejected'
          const latest = await resolveResource()
          if (!latest || currentSession.current !== sessionId) return 'rejected'
          if (latest.cleanup !== 'confirmed') receipt = await stop(latest, false)
        }
        if (receipt) {
          if (receipt.kind !== 'resource')
            throw new Error(
              t('terminal.error.rejected', { reason: receipt.kind === 'rejected' ? receipt.reason : 'unknown' })
            )
          if (
            receipt.resource.id !== id ||
            receipt.resource.host.conversationId !== sessionId ||
            receipt.resource.host.generation !== generation
          )
            return 'rejected'
          if (receipt.resource.cleanup !== 'confirmed' || currentSession.current !== sessionId) {
            setTabs((current) =>
              current.closeIntents.some((item) => item.id === id && item.host.generation === generation)
                ? current
                : { ...current, closeIntents: [...current.closeIntents, ref] }
            )
            if (currentSession.current !== sessionId) return 'unconfirmed'
            update(receipt.resource)
            return 'unconfirmed'
          }
        }
        if (currentSession.current !== sessionId) return 'rejected'
        finishClose([ref])
        return 'closed'
      } catch (cause) {
        if (currentSession.current === sessionId) {
          const item = observed.current.find((item) => item.id === id)
          if (item) setCloseError({ ref: item, message: String(cause) })
          toast.error(String(cause))
        }
        return 'rejected'
      }
    })().finally(() => {
      closes.current.delete(key)
      if (currentSession.current === sessionId) setClosingIds((current) => current.filter((item) => item !== id))
    })
    closes.current.set(key, work)
    return work
  }
  const createResource = async (options?: {
    openPanel?: boolean
    shell?: TerminalCreateShell
  }): Promise<TerminalResourceState | undefined> => {
    if (creating) return undefined
    setCreating(true)
    try {
      const receipt = await ipcApi.request('terminal.create', {
        sessionId,
        shell: options?.shell ?? 'default',
        operationId: crypto.randomUUID()
      })
      if (receipt.kind === 'rejected' && receipt.reason === 'admission_unavailable') {
        if (currentSession.current === sessionId) {
          setError(null)
          toast.error(t('terminal.error.start_unavailable'))
        }
        return undefined
      }
      if (receipt.kind !== 'resource')
        throw new Error(
          t('terminal.error.rejected', { reason: receipt.kind === 'rejected' ? receipt.reason : 'unknown' })
        )
      if (currentSession.current !== sessionId || receipt.resource.host.conversationId !== sessionId) return undefined
      update(receipt.resource)
      if (present.current && currentSession.current === sessionId) {
        setClaimId(receipt.resource.id)
        show(receipt.resource.id, receipt.resource.shell, receipt.resource.host.generation, options)
      }
      if (currentSession.current === sessionId) setError(null)
      return receipt.resource
    } catch (cause) {
      if (currentSession.current === sessionId) {
        setError(String(cause))
        toast.error(String(cause))
      }
      return undefined
    } finally {
      if (currentSession.current === sessionId) setCreating(false)
    }
  }
  const create = async (options?: { openPanel?: boolean; shell?: TerminalCreateShell }): Promise<string | undefined> =>
    (await createResource(options))?.id
  const canRunCommand = Boolean(sessionId && panel.canOpen('terminal'))
  const runCommand = async (command: string, options?: { language?: string }): Promise<boolean> => {
    if (!canRunCommand) return false
    const normalized = command.replace(/\r\n/g, '\n').trim()
    if (!normalized) return false
    if (normalized.includes('\0') || new TextEncoder().encode(normalized).byteLength > 32 * 1024) {
      toast.error(t('terminal.error.rejected', { reason: 'unsupported' }))
      return false
    }
    const { createShell, compatibleShells } = resolveTerminalShellForLanguage(options?.language ?? '')
    const closingSet = new Set(closingIds)
    const isReusable = (item: TerminalResourceView) =>
      item.host.conversationId === sessionId &&
      !tabs.hiddenTerminalIds.includes(item.id) &&
      !closingSet.has(item.id) &&
      !tabs.closeIntents.some((ref) => ref.id === item.id && ref.host.generation === item.host.generation) &&
      compatibleShells.includes(item.shell) &&
      isIdleUserTerminal(item)

    const resourceById = new Map<string, TerminalResourceView>(observed.current.map((item) => [item.id, item]))
    let reusable: TerminalResourceView | undefined
    if (tabs.selectedTerminalId) {
      const selected = resourceById.get(tabs.selectedTerminalId)
      if (selected && isReusable(selected)) reusable = selected
    }
    if (!reusable) {
      for (let i = tabs.terminals.length - 1; i >= 0; i--) {
        const item = resourceById.get(tabs.terminals[i].id)
        if (item && isReusable(item)) {
          reusable = item
          break
        }
      }
    }
    if (!reusable) {
      reusable = [...observed.current].reverse().find(isReusable)
    }

    const executeOn = (target: TerminalResourceState, waitForPromptMs: number) =>
      ipcApi.request('terminal.run_command', {
        ref: { host: target.host, id: target.id },
        command: normalized,
        operationId: crypto.randomUUID(),
        waitForPromptMs
      })

    try {
      if (reusable) {
        show(reusable.id, reusable.shell, reusable.host.generation)
        const receipt = await executeOn(reusable, 0)
        if (currentSession.current !== sessionId) return false
        if (receipt.kind === 'resource') {
          update(receipt.resource)
          setError(null)
          return true
        }
        if (
          receipt.kind === 'rejected' &&
          (receipt.reason === 'unsupported' ||
            receipt.reason === 'capacity_exceeded' ||
            receipt.reason === 'admission_unavailable')
        ) {
          toast.error(t('terminal.error.rejected', { reason: receipt.reason }))
          return false
        }
      }

      const created = await createResource({ shell: createShell })
      if (!created || currentSession.current !== sessionId) return false
      const receipt = await executeOn(created, 15_000)
      if (currentSession.current !== sessionId) return false
      if (receipt.kind === 'resource') {
        update(receipt.resource)
        setError(null)
        return true
      }
      toast.error(t('terminal.error.rejected', { reason: receipt.kind === 'rejected' ? receipt.reason : 'unknown' }))
      return false
    } catch (cause) {
      if (currentSession.current === sessionId) {
        toast.error(cause instanceof Error ? cause.message : String(cause))
      }
      return false
    }
  }
  const promote = async (resource: TerminalResourceState) => {
    try {
      const receipt = await ipcApi.request('terminal.promote', {
        ref: { host: resource.host, id: resource.id },
        operationId: crypto.randomUUID(),
        cancelRevision: resource.cancelRevision
      })
      if (receipt.kind !== 'resource')
        throw new Error(
          t('terminal.error.rejected', { reason: receipt.kind === 'rejected' ? receipt.reason : 'unknown' })
        )
      update(receipt.resource)
      if (currentSession.current === sessionId) setError(null)
    } catch (cause) {
      if (currentSession.current === sessionId) {
        setError(String(cause))
        toast.error(String(cause))
      }
    }
  }
  return {
    sessionId,
    observeCall,
    visible,
    presentation,
    resources,
    tabs,
    setTabs,
    show,
    showSeq,
    close,
    create,
    canRunCommand,
    runCommand,
    creating,
    closingIds,
    promote,
    update,
    claimId,
    clearClaim: () => setClaimId(null),
    error: error ?? closeError?.message ?? (loadError ? String(loadError) : null),
    truncated: data?.truncated ?? false
  }
}

const TerminalResourcesContext = createContext<ReturnType<typeof useTerminalResourcesState> | null>(null)

export function TerminalResourcesProvider({
  sessionId,
  active,
  extraVisible = false,
  children
}: {
  sessionId: string
  active: boolean
  extraVisible?: boolean
  children: ReactNode
}) {
  const value = useTerminalResourcesState(sessionId, active, extraVisible)
  return <TerminalResourcesContext value={value}>{children}</TerminalResourcesContext>
}

export const useOptionalTerminalResources = () => use(TerminalResourcesContext)
export function useTerminalResources() {
  const value = useOptionalTerminalResources()
  if (!value) throw new Error('Terminal resources provider is missing')
  return value
}
