import { ArrowRight, CheckCircle2, GitBranch, GitPullRequest, RefreshCw } from 'lucide-react'
import { type FormEvent, useState } from 'react'

import { PageError } from '@cherrystudio/plugin-sdk/page'
import {
  Badge,
  Button,
  Checkbox,
  ColFlex,
  EmptyState,
  Input,
  Label,
  RowFlex,
  ScrollArea,
  Textarea
} from '@cherrystudio/ui'

import type { CreateModel } from '../server/pageContract'
import { useGitHubPage, usePageInvalidation } from './pageApi'

export function CreatePullRequest({
  model,
  onRefresh,
  loading
}: {
  model: CreateModel
  onRefresh: () => Promise<void>
  loading: boolean
}) {
  const {
    propose,
    translation: { t },
    windowApi: { notify }
  } = useGitHubPage()
  const [pending, setPending] = useState(false)
  const [done, setDone] = useState(false)
  const [title, setTitle] = useState('')
  const [body, setBody] = useState('')
  const [draft, setDraft] = useState(model.prDefaultDraft)
  const onRefreshClick = usePageInvalidation(() => {
    if (!done && !pending) void onRefresh()
  })

  const busy = pending || loading
  const repository = model.owner + '/' + model.repo

  if (done)
    return (
      <EmptyState
        compact
        className="h-full"
        icon={CheckCircle2}
        title={t('toast.action_success')}
        description={repository}
      />
    )
  if (model.existing || !model.ready) {
    return (
      <EmptyState
        compact
        className="h-full"
        icon={model.existing ? GitPullRequest : GitBranch}
        title={repository}
        description={
          model.existing ? t('dialog.create_pr.exists', { number: model.existing }) : t('dialog.create_pr.sync')
        }
        actionLabel={loading ? t('common.loading') : t('common.refresh')}
        onAction={() => {
          if (!loading) void onRefreshClick()
        }}
      />
    )
  }

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (busy || !title.trim()) return
    setPending(true)
    try {
      await propose({ title: title.trim(), body, draft })
      setDone(true)
    } catch (error) {
      if (!(error instanceof PageError && error.reason === 'cancelled')) {
        notify({ level: 'error', title: t('toast.action_failed') })
      }
    } finally {
      setPending(false)
    }
  }

  return (
    <ScrollArea className="h-full">
      <form className="mx-auto flex max-w-lg flex-col gap-4 p-4" onSubmit={submit}>
        <ColFlex className="gap-2">
          <RowFlex className="items-center gap-2 text-sm font-semibold">
            <GitPullRequest className="size-4 shrink-0" />
            <span className="min-w-0 flex-1 truncate" title={repository}>
              {repository}
            </span>
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              aria-label={t('common.refresh')}
              disabled={busy}
              onClick={onRefreshClick}>
              <RefreshCw className="size-3.5" />
            </Button>
          </RowFlex>
          <RowFlex className="min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
            <Badge variant="secondary" className="min-w-0 font-mono">
              <GitBranch />
              <span className="truncate" title={model.branch ?? undefined}>
                {model.branch}
              </span>
            </Badge>
            <ArrowRight className="size-3.5 shrink-0" />
            <Badge variant="secondary" className="min-w-0 font-mono">
              <span className="truncate" title={model.targetBranch ?? undefined}>
                {model.targetBranch}
              </span>
            </Badge>
          </RowFlex>
        </ColFlex>
        <ColFlex className="gap-1.5">
          <Label htmlFor="github-pr-title">{t('dialog.pr_title_label')}</Label>
          <Input
            id="github-pr-title"
            name="title"
            required
            maxLength={256}
            disabled={busy}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder={t('dialog.pr_title_placeholder')}
          />
        </ColFlex>
        <ColFlex className="gap-1.5">
          <Label htmlFor="github-pr-body">{t('dialog.pr_body_label')}</Label>
          <Textarea.Input
            id="github-pr-body"
            name="body"
            rows={5}
            maxLength={6000}
            disabled={busy}
            value={body}
            onChange={(e) => setBody(e.target.value)}
            placeholder={t('dialog.pr_body_placeholder')}
          />
        </ColFlex>
        <Label className="flex items-center gap-2 font-normal">
          <Checkbox
            name="draft"
            checked={draft}
            onCheckedChange={(value) => setDraft(value === true)}
            disabled={busy}
          />
          {t('dialog.pr_draft_label')}
        </Label>
        <Button type="submit" disabled={busy || !title.trim()}>
          <GitPullRequest className="size-4" />
          {t('dialog.create_pr.submit')}
        </Button>
      </form>
    </ScrollArea>
  )
}
