import DOMPurify from 'dompurify'
import MarkdownIt from 'markdown-it'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import useSWR from 'swr'

import {
  type AgentMessageListItem,
  type AgentPart,
  type AgentProjection,
  type ContentRef,
  type CommandReceipt
} from '@cherrystudio/remote-protocol/agent'
import { Button, ScrollArea } from '@cherrystudio/ui'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import type { DesktopProfile } from '@shared/ipc/schemas/remoteDesktop'

import { RemoteApproval } from './RemoteApproval'
import { readText } from './remoteContent'
import { pages } from './remotePages'

const markdown = new MarkdownIt({ html: false }).disable(['image', 'link', 'autolink'])
type Target = { connectionId: string; sessionId: string }
function Content({ target, part }: { target: Target; part: AgentPart }) {
  const { t } = useTranslation()
  const ref: ContentRef | undefined = part.kind !== 'file' && 'ref' in part.content ? part.content.ref : undefined
  const { data, error } = useSWR(ref ? ['desktop-content', target, ref] : null, () => readText(target, ref!))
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
    <details className="my-2 rounded-lg bg-muted p-3">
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
  const cache = useRef(new Map<string, HistoryRow>())
  useEffect(() => {
    if (!historyRevision) return
    let cancelled = false
    const next = new Map<string, HistoryRow>()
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
      let cursor: string | undefined
      do {
        const page = await ipcApi.request('remote_desktop.messages_list', {
          connectionId,
          params: { sessionId, historyRevision: revision, cursor, limit: 24 }
        })
        for (let start = 0; start < page.items.length; start += 3) {
          if (cancelled) return
          const batch = await Promise.all(page.items.slice(start, start + 3).map(row))
          for (const entry of batch) next.set(entry.message.messageId, entry)
        }
        if (cancelled) return
        setPast([...next.values()].reverse())
        cursor = page.nextCursor ?? undefined
      } while (cursor)
      cache.current = next
    }
    void load(historyRevision).catch(() => {
      if (!cancelled) setError(true)
    })
    return () => {
      cancelled = true
    }
  }, [connectionId, sessionId, historyRevision])
  return { past, error }
}

export function RemoteConversation({ host, sessionId }: { host: DesktopProfile; sessionId: string }) {
  const { t } = useTranslation()
  const { connectionId } = host
  const target = { connectionId, sessionId }
  const [projection, update] = useState<AgentProjection>()
  const [error, failed] = useState(false)
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [files, setFiles] = useState<{ filename: string; uploadId: string }[]>([])
  const id = useRef('')
  const scroll = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  useIpcOn('remote_desktop.session_updated', (event) => {
    if (event.viewId === id.current && event.sessionId === sessionId && event.connectionId === connectionId)
      update(event.projection)
  })
  useEffect(() => {
    const view = { sessionId, connectionId, viewId: crypto.randomUUID() }
    id.current = view.viewId
    void ipcApi.request('remote_desktop.session_subscribe', view).catch(() => {
      if (id.current === view.viewId) failed(true)
    })
    return () => {
      id.current = ''
      void ipcApi.request('remote_desktop.session_unsubscribe', view).catch(() => {})
    }
  }, [connectionId, sessionId])
  const revision = projection?.session.historyRevision
  const { past, error: historyError } = useRemoteHistory(target, revision)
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
      if (result.status === 'rejected' || result.status === 'interrupted') {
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
    if (!idle || busy) return
    if (
      await command(
        ipcApi.request('remote_desktop.message_send', {
          connectionId,
          params: {
            sessionId,
            text,
            expectedIdleRevision: idle,
            commandId: crypto.randomUUID(),
            attachments: files.length ? files.map(({ uploadId }) => ({ uploadId })) : undefined
          }
        })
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
      if (file) setFiles((prev) => [...prev, file])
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
          {(error || historyError) && <div role="alert">{t('common.error')}</div>}
          {[...rows.values()].map(({ message, parts }) => (
            <article
              key={message.messageId}
              className={message.role === 'user' ? 'ml-auto max-w-[85%] rounded-2xl bg-muted px-4 py-2' : 'min-w-0'}>
              {parts.map((part) => (
                <Content target={target} key={part.partId} part={part} />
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
          {Object.values(projection?.interactions ?? {})
            .filter((item) => item.status === 'pending')
            .map((item) => (
              <RemoteApproval key={item.interactionId + item.revision} target={target} item={item} />
            ))}
        </div>
      </ScrollArea>
      <div className="mx-auto mb-4 w-[95%] max-w-3xl rounded-2xl border border-border p-3 shadow-sm">
        {files.map((file) => (
          <Button
            size="sm"
            variant="outline"
            key={file.uploadId}
            onClick={() => setFiles(files.filter((f) => f !== file))}>
            {file.filename} ×
          </Button>
        ))}
        <textarea
          className="w-full resize-none bg-transparent p-2"
          aria-label={t('chat.input.send')}
          value={text}
          disabled={busy}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && !active && text.trim()) {
              event.preventDefault()
              void send()
            }
          }}
        />
        <div className="flex justify-end gap-2">
          {host.uploads && (
            <Button variant="ghost" disabled={busy || files.length >= 8} onClick={() => void upload()}>
              {t('remoteDesktop.attach')}
            </Button>
          )}
          {active ? (
            <Button
              disabled={busy}
              onClick={() =>
                void command(
                  ipcApi.request('remote_desktop.execution_cancel', {
                    connectionId,
                    params: { commandId: crypto.randomUUID(), sessionId, expectedExecutionId: active }
                  })
                )
              }>
              {t('common.stop')}
            </Button>
          ) : (
            <Button disabled={busy || !idle || (!text.trim() && !files.length)} onClick={() => void send()}>
              {t('chat.input.send')}
            </Button>
          )}
        </div>
      </div>
    </>
  )
}
