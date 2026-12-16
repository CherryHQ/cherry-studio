import { useEffect, useId, useReducer, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import useSWR from 'swr'

import { Button, Input, Label, Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@cherrystudio/ui'
import { ipcApi } from '@renderer/ipc'
import type { CredentialSummary } from '@shared/types/credential'

import { FeishuRegistrationPanel } from './FeishuRegistrationPanel'

type ApplicationDraft = {
  domain: 'feishu' | 'lark'
  appId: string
  appSecret: string
  encryptKey: string
  verificationToken: string
}

type EditorState = { status: 'closed' } | { status: 'editing' | 'saving' | 'failed'; draft: ApplicationDraft }
type EditorAction =
  | { type: 'open'; domain: ApplicationDraft['domain'] }
  | { type: 'change'; patch: Partial<ApplicationDraft> }
  | { type: 'close' | 'save' | 'fail' }

function editorReducer(state: EditorState, action: EditorAction): EditorState {
  switch (action.type) {
    case 'open':
      return {
        status: 'editing',
        draft: { domain: action.domain, appId: '', appSecret: '', encryptKey: '', verificationToken: '' }
      }
    case 'close':
      return { status: 'closed' }
    case 'change':
      return state.status === 'closed' ? state : { status: 'editing', draft: { ...state.draft, ...action.patch } }
    case 'save':
      return state.status === 'closed' ? state : { status: 'saving', draft: state.draft }
    case 'fail':
      return state.status === 'closed' ? state : { status: 'failed', draft: state.draft }
  }
}

export function FeishuApplicationPicker({
  value,
  onChange,
  registrationDomain = 'feishu',
  purpose = 'channel',
  onRegistered,
  onEditingChange
}: {
  registrationDomain?: 'feishu' | 'lark'
  purpose?: 'channel' | 'knowledge'
  onRegistered?: (app: CredentialSummary, registrationSessionId: string) => Promise<void> | void
  onEditingChange?: (editing: boolean) => void
  value: string | null
  onChange: (id: string | null) => void
}) {
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  const { t } = useTranslation()
  const id = useId()
  const { data, error, isLoading, mutate } = useSWR('credential.feishu.applications', () =>
    ipcApi.request('credential.list', { connector: 'feishu', kind: 'application' })
  )
  const [editor, dispatch] = useReducer(editorReducer, { status: 'closed' })
  const adding = editor.status !== 'closed'
  const saving = editor.status === 'saving'
  const applications =
    data?.filter(
      (entry): entry is Extract<CredentialSummary, { kind: 'application' }> =>
        entry.status === 'available' &&
        entry.kind === 'application' &&
        (purpose === 'channel' || entry.domain === 'feishu')
    ) ?? []

  const selectedApplication = applications.find((app) => app.id === value)

  async function save() {
    if (editor.status !== 'editing' && editor.status !== 'failed') return
    const { domain, ...fields } = editor.draft
    dispatch({ type: 'save' })
    try {
      const app = await ipcApi.request('credential.feishu.create_application', {
        label: fields.appId.trim(),
        domain,
        appId: fields.appId.trim(),
        appSecret: fields.appSecret.trim(),
        ...(fields.encryptKey.trim() && { encryptKey: fields.encryptKey.trim() }),
        ...(fields.verificationToken.trim() && { verificationToken: fields.verificationToken.trim() })
      })
      void mutate()
      if (!mounted.current) return
      onChange(app.id)
      dispatch({ type: 'close' })
      onEditingChange?.(false)
    } catch {
      if (mounted.current) dispatch({ type: 'fail' })
    }
  }

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <Label hidden={adding} htmlFor={id}>
        {t('credentials.feishu.application')}
      </Label>
      <div hidden={adding} className="min-w-0 space-y-2">
        <Select
          value={value ?? '__none'}
          onValueChange={(next) => {
            if (next) onChange(next === '__none' ? null : next)
          }}
          disabled={isLoading || saving}>
          <SelectTrigger id={id} className="w-full min-w-0 [&_[data-slot=select-value]]:min-w-0">
            <SelectValue>
              <span className="truncate">
                {selectedApplication?.label ||
                  selectedApplication?.appId ||
                  t(value ? 'common.error' : 'credentials.feishu.choose')}
              </span>
            </SelectValue>
          </SelectTrigger>
          <SelectContent
            align="start"
            className="w-(--radix-select-trigger-width) max-w-(--radix-select-content-available-width)">
            <SelectItem value="__none">{t('credentials.feishu.choose')}</SelectItem>
            {applications.map((app) => (
              <SelectItem key={app.id} value={app.id} textValue={app.label || app.appId}>
                <span className="min-w-0 whitespace-normal wrap-anywhere">
                  <span className="block">{app.label || app.appId}</span>
                  {app.label && app.label !== app.appId ? (
                    <span className="block text-xs text-muted-foreground">{app.appId}</span>
                  ) : null}
                </span>
              </SelectItem>
            ))}
            {value && !applications.some((app) => app.id === value) && (
              <SelectItem value={value} disabled>
                {t('common.error')}
              </SelectItem>
            )}
          </SelectContent>
        </Select>
      </div>
      {error && (
        <div role="alert" className="text-sm text-destructive">
          {t('common.error')}
          <Button type="button" variant="link" onClick={() => void mutate()}>
            {t('common.retry')}
          </Button>
        </div>
      )}
      {!adding && (purpose === 'knowledge' || !value) && (
        <FeishuRegistrationPanel
          domain={registrationDomain}
          purpose={purpose}
          applicationCredentialId={purpose === 'knowledge' ? (value ?? undefined) : undefined}
          onRegistered={(app, sessionId) => {
            void mutate()
            if (onRegistered) return onRegistered(app, sessionId)
            onChange(app.id)
          }}
        />
      )}
      <Button
        type="button"
        variant="link"
        className="h-auto self-start px-0 text-sm text-muted-foreground"
        onClick={() => {
          dispatch(adding ? { type: 'close' } : { type: 'open', domain: registrationDomain })
          onEditingChange?.(!adding)
        }}
        disabled={saving}>
        {t(adding ? 'common.back' : 'credentials.feishu.manual')}
      </Button>
      {editor.status !== 'closed' && (
        <div className="flex flex-col gap-3">
          {purpose === 'channel' ? (
            <>
              <Label htmlFor={`${id}-domain`}>{t('agent.channels.feishu.domain')}</Label>
              <Select
                value={editor.draft.domain}
                onValueChange={(next) => dispatch({ type: 'change', patch: { domain: next as 'feishu' | 'lark' } })}
                disabled={saving}>
                <SelectTrigger id={`${id}-domain`}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="feishu">{t('agent.channels.feishu.domainFeishu')}</SelectItem>
                  <SelectItem value="lark">{t('agent.channels.feishu.domainLark')}</SelectItem>
                </SelectContent>
              </Select>
            </>
          ) : null}
          {(purpose === 'knowledge'
            ? (['appId', 'appSecret'] as const)
            : (['appId', 'appSecret', 'encryptKey', 'verificationToken'] as const)
          ).map((key) => (
            <div key={key} className="flex flex-col gap-1">
              <Label htmlFor={`${id}-${key}`}>
                {t(
                  {
                    appId: 'agent.channels.feishu.appId',
                    appSecret: 'agent.channels.feishu.appSecret',
                    encryptKey: 'agent.channels.feishu.encryptKey',
                    verificationToken: 'agent.channels.feishu.verificationToken'
                  }[key]
                )}
              </Label>
              <Input
                id={`${id}-${key}`}
                type={key === 'appId' ? 'text' : 'password'}
                value={editor.draft[key]}
                disabled={saving}
                onChange={(event) => dispatch({ type: 'change', patch: { [key]: event.target.value } })}
                autoComplete="off"
              />
            </div>
          ))}
          {editor.status === 'failed' && (
            <p role="alert" className="text-sm text-destructive">
              {t('common.save_failed')}
            </p>
          )}
          <Button
            type="button"
            onClick={() => void save()}
            disabled={saving || !editor.draft.appId.trim() || !editor.draft.appSecret.trim()}>
            {t('common.save')}
          </Button>
        </div>
      )}
    </div>
  )
}
