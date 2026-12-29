import DOMPurify from 'dompurify'
import MarkdownIt from 'markdown-it'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  type AgentInteractionSummary,
  type AgentMessageListItem,
  type AgentPart,
  type AgentProjection,
  type ContentRef,
  type CommandReceipt
} from '@cherrystudio/remote-protocol/agent'
import { Button, ScrollArea } from '@cherrystudio/ui'
import { connected } from '@renderer/hooks/useRemoteDesktops'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import type { DesktopProfile } from '@shared/ipc/schemas/remoteDesktop'

import { RemoteApproval } from './RemoteApproval'
import { readText } from './remoteContent'
import { pages } from './remotePages'
import { useRemoteCommand } from './useRemoteCommand'

const markdown = new MarkdownIt({ html: false }).disable(['image', 'link', 'autolink'])
type Target = { connectionId: string; sessionId: string }
function Content({ target, part, online }: { target: Target; part: AgentPart; online: boolean }) {
  const { t } = useTranslation()
  const ref: ContentRef | undefined = part.kind !== 'file' && 'ref' in part.content ? part.content.ref : undefined
  const [open, setOpen] = useState(false)
  const [result, setResult] = useState<{ key: string; data: string }>()
  const [failedKey, setFailedKey] = useState<string>()
  const { connectionId, sessionId } = target
  const { contentId, revision, byteLength, sha256 } = ref ?? {}
  const key = ref && JSON.stringify([contentId, revision, sha256])
  const visible = part.kind === 'text' || open
  useEffect(() => {
    if (!online || !visible || !contentId || !revision || !sha256 || !byteLength || !key || result?.key === key) return
    setFailedKey(undefined)
    const controller = new AbortController()
    const { signal } = controller
    void readText({ connectionId, sessionId }, { contentId, revision, byteLength, sha256 }, signal).then(
      (data) => {
        if (!signal.aborted) setResult({ key, data })
      },
      () => {
        if (!signal.aborted) setFailedKey(key)
      }
    )
    return () => controller.abort()
  }, [connectionId, sessionId, online, visible, contentId, revision, byteLength, sha256, key, result])
  const data = result?.key === key ? result?.data : undefined
  const error = !!key && failedKey === key
  if (part.kind === 'file')
    return (
      <div className="my-2 rounded-md border border-border p-2">
        {part.name} · {part.ref.mediaType}
      </div>
    )
  const text = 'text' in part.content ? part.content.text : (data ?? t(error ? 'common.error' : 'common.loading'))
  if (part.kind === 'text')
    return (
      <div
        className="prose max-w-none break-words dark:prose-invert [&_pre]:overflow-x-auto"
        dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(markdown.render(text)) }}
      />
    )
  return (
    <details onToggle={(event) => setOpen(event.currentTarget.open)} className="my-2 rounded-lg bg-muted p-3">
      <summary className="cursor-pointer">
        {part.kind === 'reasoning' ? t('stream.thinking') : part.kind === 'data' ? part.name : part.toolName}
      </summary>
      <pre className="overflow-x-auto whitespace-pre-wrap">{text}</pre>
    </details>
  )
}
type HistoryRow = { message: AgentMessageListItem; parts: AgentPart[] }

function useRemoteHistory({ connectionId, sessionId }: Target, historyRevision?: string) {
  const [past, setPast] = useState<HistoryRow[]>([])
  const [error, setError] = useState(false)
  const [request, setRequest] = useState<{ revision: string; cursor: string }>()
  const [nextCursor, setNextCursor] = useState<string>()
  const cursor = request?.revision === historyRevision ? request?.cursor : undefined
  const expanded = useRef(false)
  const cache = useRef(new Map<string, HistoryRow>())
  useEffect(() => {
    if (!historyRevision) return
    let cancelled = false
    setNextCursor(undefined)
    const next = new Map(cursor ? cache.current : undefined)
    async function row(message: AgentMessageListItem) {
      const previous = cache.current.get(message.messageId)
      if (previous?.message.revision === message.revision) return previous
      const parts = await pages((cursor) => {
        if (cancelled) throw new Error('View closed')
        return ipcApi.request('remote_desktop.parts_list', {
          connectionId,
          params: { sessionId, messageId: message.messageId, messageRevision: message.revision, cursor }
        })
      })
      return { message, parts }
    }
    async function load(revision: string) {
      setError(false)

      // Cursors belong to one revision. Revalidate the expanded range, reusing unchanged parts.
      let after = cursor
      const previous = !cursor && expanded.current ? [...cache.current.keys()] : []
      const olderCounts = new Map(previous.map((id, index) => [id, previous.length - index - 1]))
      let remaining = previous.length
      do {
        const page = await ipcApi.request('remote_desktop.messages_list', {
          connectionId,
          params: { sessionId, historyRevision: revision, cursor: after, limit: Math.min(24, remaining || 24) }
        })
        if (cancelled) return
        for (let start = 0; start < page.items.length; start += 3) {
          if (cancelled) return
          const batch = await Promise.all(page.items.slice(start, start + 3).map(row))
          for (const entry of batch) next.set(entry.message.messageId, entry)
        }
        if (cancelled) return
        if (remaining) {
          const overlap = page.items.findLast((message) => olderCounts.has(message.messageId))
          if (overlap) remaining = olderCounts.get(overlap.messageId)!
          else if (after) remaining = Math.max(0, remaining - page.items.length)
        }
        if (page.nextCursor && (after === page.nextCursor || !page.items.length))
          throw new Error('Invalid history page')
        after = page.nextCursor ?? undefined
      } while (after && remaining)
      if (cursor) expanded.current = true
      setPast([...next.values()].reverse())
      setNextCursor(after)
      cache.current = next
    }
    void load(historyRevision).catch(() => {
      if (!cancelled) setError(true)
    })
    return () => {
      cancelled = true
    }
  }, [connectionId, sessionId, historyRevision, cursor])
  const older =
    historyRevision && nextCursor ? () => setRequest({ revision: historyRevision, cursor: nextCursor }) : undefined
  return { past, error, older }
}

type ConversationProps = { host: DesktopProfile; sessionId: string }

export function RemoteConversation(props: ConversationProps) {
  return <Conversation key={props.host.connectionId + ':' + props.sessionId} {...props} />
}

function Conversation({ host, sessionId }: ConversationProps) {
  const { t } = useTranslation()
  const { connectionId } = host
  const target = { connectionId, sessionId }
  const online = connected(host)
  const [refresh, setRefresh] = useState(0)
  const [listed, setListed] = useState<AgentInteractionSummary[]>([])
  const [listError, setListError] = useState(false)
  const [projection, update] = useState<AgentProjection>()
  const [error, failed] = useState(false)
  const draft = useRemoteCommand()
  const cancellation = useRemoteCommand()
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [files, setFiles] = useState<{ filename: string; uploadId: string }[]>([])
  const id = useRef('')
  const scroll = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  useIpcOn('remote_desktop.session_updated', (event) => {
    if (event.viewId === id.current && event.sessionId === sessionId && event.connectionId === connectionId) {
      update(event.projection)
      if (event.checkpoint) setRefresh((value) => value + 1)
    }
  })
  useEffect(() => {
    if (!online) return
    failed(false)
    const view = { sessionId, connectionId, viewId: crypto.randomUUID() }
    id.current = view.viewId
    void ipcApi.request('remote_desktop.session_subscribe', view).catch(() => {
      if (id.current === view.viewId) failed(true)
    })
    return () => {
      id.current = ''
      void ipcApi.request('remote_desktop.session_unsubscribe', view).catch(() => {})
    }
  }, [connectionId, sessionId, online])
  const revision = online ? projection?.session.historyRevision : undefined
  const { past, error: historyError, older } = useRemoteHistory(target, revision)
  useEffect(() => {
    if (!online) return
    let cancelled = false
    void pages((cursor) => {
      if (cancelled) throw new Error('View closed')
      return ipcApi.request('remote_desktop.interactions_list', { connectionId, params: { sessionId, cursor } })
    })
      .then((items) => {
        if (!cancelled) {
          setListed(items)
          setListError(false)
        }
      })
      .catch(() => {
        if (!cancelled) setListError(true)
      })
    return () => {
      cancelled = true
    }
  }, [connectionId, sessionId, online, refresh, revision])
  const interactions = new Map(listed.map((item) => [item.interactionId, item]))
  for (const item of Object.values(projection?.interactions ?? {})) {
    const previous = interactions.get(item.interactionId)
    if (
      !previous ||
      BigInt(item.revision) > BigInt(previous.revision) ||
      (item.revision === previous.revision && item.status !== 'pending')
    )
      interactions.set(item.interactionId, item)
  }
  useEffect(() => {
    if (follow.current && scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight
  }, [past, projection])
  const rows = new Map(past.map((row) => [row.message.messageId, row]))
  for (const message of Object.values(projection?.messages ?? {})) {
    rows.set(message.messageId, {
      message,
      parts: message.partIds.flatMap((key) => (projection?.parts[key] ? [projection.parts[key]] : []))
    })
  }
  const active = projection?.session.activeExecutionId
  const idle = projection?.session.idleRevision
  const fail = () => toast.error(t('common.error'))
  async function command(request: Promise<CommandReceipt>) {
    setBusy(true)
    try {
      const result = await request
      if (result.status !== 'applied' && !(result.status === 'interrupted' && result.executionId)) {
        fail()
        return false
      }
      return true
    } catch {
      fail()
      return false
    } finally {
      setBusy(false)
    }
  }
  async function send() {
    if (!online || !idle || busy) return
    if (
      await command(
        draft.run(sessionId, (commandId) =>
          ipcApi.request('remote_desktop.message_send', {
            connectionId,
            params: {
              sessionId,
              text,
              expectedIdleRevision: idle,
              commandId,
              attachments: files.length ? files.map(({ uploadId }) => ({ uploadId })) : undefined
            }
          })
        )
      )
    ) {
      setText('')
      setFiles([])
      follow.current = true
    }
  }
  async function upload() {
    setBusy(true)
    try {
      const file = await ipcApi.request('remote_desktop.upload_file', { connectionId })
      if (file) {
        draft.reset()
        setFiles((prev) => [...prev, file])
      }
    } catch {
      fail()
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <ScrollArea
        className="min-h-0 flex-1"
        contentProps={{ className: 'p-5' }}
        viewportProps={{
          ref: scroll,
          onScroll: ({ currentTarget: el }) => {
            follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80
          }
        }}>
        <div className="mx-auto flex max-w-3xl flex-col gap-5">
          {older && (
            <Button
              variant="outline"
              onClick={() => {
                follow.current = false
                older()
              }}>
              {t('remoteDesktop.older')}
            </Button>
          )}
          {(error || historyError || listError) && <div role="alert">{t('common.error')}</div>}
          {[...rows.values()].map(({ message, parts }) => (
            <article
              key={message.messageId}
              className={message.role === 'user' ? 'ml-auto max-w-[85%] rounded-2xl bg-muted px-4 py-2' : 'min-w-0'}>
              {parts.map((part) => (
                <Content online={online} target={target} key={part.partId} part={part} />
              ))}
              {message.failure && (
                <p role="alert" className="text-destructive">
                  {message.failure.message}
                </p>
              )}
            </article>
          ))}
          {Object.values(projection?.executions ?? {}).map(
            (run) =>
              run.failure && (
                <p role="alert" className="text-destructive" key={run.executionId}>
                  {run.failure.message}
                </p>
              )
          )}
          <div className={online ? 'contents' : 'hidden'}>
            {[...interactions.values()]
              .filter((item) => item.status === 'pending')
              .map((item) => (
                <RemoteApproval
                  key={item.interactionId + item.revision}
                  target={target}
                  item={item}
                  onSettled={() => setRefresh((value) => value + 1)}
                />
              ))}
          </div>
        </div>
      </ScrollArea>
      <div className="mx-auto mb-4 w-[95%] max-w-3xl rounded-2xl border border-border p-3 shadow-sm">
        {files.map((file) => (
          <Button
            size="sm"
            variant="outline"
            key={file.uploadId}
            disabled={busy}
            onClick={() => {
              draft.reset()
              setFiles(files.filter((f) => f !== file))
            }}>
            {file.filename} ×
          </Button>
        ))}
        <textarea
          className="w-full resize-none bg-transparent p-2"
          aria-label={t('chat.input.send')}
          value={text}
          disabled={busy}
          onChange={(e) => {
            draft.reset()
            setText(e.target.value)
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && !active && text.trim()) {
              event.preventDefault()
              void send()
            }
          }}
        />
        <div className="flex justify-end gap-2">
          {host.uploads && (
            <Button variant="ghost" disabled={!online || busy || files.length >= 8} onClick={() => void upload()}>
              {t('remoteDesktop.attach')}
            </Button>
          )}
          {active ? (
            <Button
              disabled={!online || busy}
              onClick={() =>
                void command(
                  cancellation.run(active, (commandId) =>
                    ipcApi.request('remote_desktop.execution_cancel', {
                      connectionId,
                      params: { commandId, sessionId, expectedExecutionId: active }
                    })
                  )
                )
              }>
              {t('common.stop')}
            </Button>
          ) : (
            <Button disabled={!online || busy || !idle || (!text.trim() && !files.length)} onClick={() => void send()}>
              {t('chat.input.send')}
            </Button>
          )}
        </div>
      </div>
    </>
  )
}
