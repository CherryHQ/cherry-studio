import { Link2, Unlink } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, Input } from '@cherrystudio/ui'
import { useDataChange, useInfiniteQuery, useMutation, useQuery } from '@renderer/data/hooks/useDataApi'
import { useAgents } from '@renderer/hooks/agent/useAgent'
import { toast } from '@renderer/services/toast'

export function LinkedConversations({ onClose }: { onClose: () => void }) {
  const { t, i18n } = useTranslation()
  const { agents } = useAgents()
  const names = new Map(agents.map((agent) => [agent.id, agent.name]))
  const time = new Intl.DateTimeFormat(i18n.resolvedLanguage || i18n.language, {
    dateStyle: 'medium',
    timeStyle: 'short'
  })
  const [search, setSearch] = useState('')
  const { data: links, error, refetch } = useQuery('/pa/links')
  const {
    pages,
    hasNext,
    loadNext,
    error: listError,
    isLoading,
    refresh
  } = useInfiniteQuery('/agent-sessions', { limit: 50 })
  const { trigger, isLoading: saving } = useMutation('PUT', '/pa/links/:sessionId')
  useDataChange('/pa/links', () => void refetch())
  useDataChange('/agent-sessions', () => void refresh())
  const rows = new Map((links ?? []).map((session) => [session.id, { ...session, linked: true, details: '' }]))
  for (const session of pages.flatMap((page) => page.items)) {
    if (!session.agentId) continue
    const details = [
      names.get(session.agentId),
      session.workspace.type === 'user' ? session.workspace.name : undefined,
      time.format(new Date(session.lastActivityAt))
    ]
      .filter(Boolean)
      .join(' · ')
    rows.set(session.id, { id: session.id, name: session.name, linked: rows.get(session.id)?.linked ?? false, details })
  }
  const titleCounts = new Map<string, number>()
  for (const { name } of rows.values()) titleCounts.set(name, (titleCounts.get(name) ?? 0) + 1)
  const visible = [...rows.values()]
    .map((row) => ({
      ...row,
      label: row.linked || !row.name || (titleCounts.get(row.name) ?? 0) > 1 ? `#${row.id.slice(-8)}` : undefined
    }))
    .filter((row) =>
      [row.name, row.details, row.label].join(' ').toLocaleLowerCase().includes(search.trim().toLocaleLowerCase())
    )
  const change = async (sessionId: string, linked: boolean) => {
    try {
      await trigger({ params: { sessionId }, body: { linked } })
      await refetch()
    } catch {
      toast.error(t('personal_assistant.link.error'))
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}>
      <DialogContent className="flex max-h-[80vh] flex-col">
        <DialogHeader>
          <DialogTitle>{t('personal_assistant.link.title')}</DialogTitle>
          <DialogDescription>{t('personal_assistant.link.help')}</DialogDescription>
        </DialogHeader>
        <Input
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          placeholder={t('personal_assistant.link.search')}
          aria-label={t('personal_assistant.link.search')}
        />
        <div className="min-h-0 overflow-y-auto p-1">
          {error || listError ? (
            <div role="alert">
              {t('personal_assistant.link.error')}
              <Button
                variant="ghost"
                onClick={() => {
                  void refetch()
                  void refresh()
                }}>
                {t('common.retry')}
              </Button>
            </div>
          ) : !links || isLoading ? (
            <div role="status">{t('common.loading')}</div>
          ) : (
            <>
              {!visible.length ? (
                <p className="py-5 text-center text-sm text-muted-foreground">{t('personal_assistant.link.none')}</p>
              ) : null}
              <ul>
                {visible.map((row) => (
                  <li key={row.id} className="flex items-center justify-between gap-3 py-2">
                    <div className="min-w-0">
                      <p className="flex items-baseline gap-2 text-sm">
                        <span className="truncate">{row.name || t('personal_assistant.link.untitled')}</span>
                        {row.label ? (
                          <span className="shrink-0 font-mono text-xs text-muted-foreground">{row.label}</span>
                        ) : null}
                      </p>
                      {row.details ? (
                        <p className="mt-0.5 truncate text-xs text-muted-foreground" title={row.details}>
                          {row.details}
                        </p>
                      ) : null}
                    </div>
                    <Button
                      size="sm"
                      variant={row.linked ? 'ghost' : 'outline'}
                      disabled={saving}
                      onClick={() => void change(row.id, !row.linked)}>
                      {row.linked ? <Unlink aria-hidden /> : <Link2 aria-hidden />}
                      {t(row.linked ? 'personal_assistant.link.unlink' : 'personal_assistant.link.link')}
                    </Button>
                  </li>
                ))}
              </ul>
              {hasNext ? (
                <Button size="sm" variant="ghost" className="w-full" onClick={loadNext}>
                  {t('common.next')}
                </Button>
              ) : null}
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}
