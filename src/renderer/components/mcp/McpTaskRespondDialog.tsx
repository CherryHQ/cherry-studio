import { ExternalLink } from 'lucide-react'
import { useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { dataApiService } from '@data/DataApiService'
import { ipcApi } from '@renderer/ipc'
import type { McpTaskDetail } from '@shared/types/mcpTasks'

import {
  type ElicitationParams,
  getInitialElicitationValues,
  hasMissingRequiredElicitationFields,
  McpElicitationFields
} from './McpElicitationFields'
import { findInvalidFormControl, getMcpTextInput, McpRequestSurface, useMcpRequestCollapse } from './McpRequestSurface'

interface ElicitationEntry {
  key: string
  params: ElicitationParams
}

function listElicitEntries(detail: McpTaskDetail | null): ElicitationEntry[] {
  if (!detail?.pendingInputRequests) return [{ key: 'default', params: {} }]
  const entries: ElicitationEntry[] = []
  for (const [key, raw] of Object.entries(detail.pendingInputRequests)) {
    const req = raw as { method?: unknown; params?: ElicitationParams } | null
    if (req?.method === 'elicitation/create') {
      entries.push({ key, params: req.params ?? {} })
    }
  }
  return entries.length > 0 ? entries : [{ key: 'default', params: {} }]
}

function parseSafeExternalUrl(rawUrl: string | undefined): URL | undefined {
  if (!rawUrl) return undefined
  try {
    const parsed = new URL(rawUrl)
    if (['https:', 'http:'].includes(parsed.protocol) && !parsed.username && !parsed.password) {
      return parsed
    }
  } catch {
    /* Invalid server URLs cannot be opened. */
  }
  return undefined
}

export interface McpTaskRespondDialogProps {
  detail: McpTaskDetail
  inline?: boolean
  draft?: { taskValues?: Record<string, Record<string, unknown>> }
  onClose: () => void
  onSubmitted?: (decision: 'accept' | 'decline' | 'cancel') => void
}

/**
 * Shared confirmation dialog for background MCP tasks paused in `input_required`,
 * supporting independent per-key schema-driven form elicitation and external URL authorization.
 */
export function McpTaskRespondDialog({ detail, onClose, onSubmitted, inline, draft }: McpTaskRespondDialogProps) {
  const { t } = useTranslation()
  const entries = listElicitEntries(detail)
  const formRef = useRef<HTMLFormElement>(null)

  const [valuesByKey, setValuesByKey] = useState<Record<string, Record<string, unknown>>>(
    () =>
      draft?.taskValues ??
      Object.fromEntries(entries.map((entry) => [entry.key, getInitialElicitationValues(entry.params.requestedSchema)]))
  )
  const { collapsed, setCollapsed, revealAndFocus } = useMcpRequestCollapse()
  const busy = useRef(false)
  const active = useRef(true)
  useEffect(() => {
    active.current = true
    return () => {
      active.current = false
    }
  }, [])
  useEffect(() => {
    if (draft) draft.taskValues = valuesByKey
  }, [draft, valuesByKey])
  const [submitting, setSubmitting] = useState(false)
  const [errorText, setErrorText] = useState<string>()

  const primary = entries[0]
  const allUrlMode = entries.every((entry) => entry.params.mode === 'url')
  const anyUnparseableUrl = entries.some(
    (entry) => entry.params.mode === 'url' && !parseSafeExternalUrl(entry.params.url)
  )
  const missingRequired = entries.some(
    (entry) =>
      entry.params.mode !== 'url' &&
      hasMissingRequiredElicitationFields(entry.params.requestedSchema, valuesByKey[entry.key] ?? {})
  )

  const submit = async (decision: 'accept' | 'decline' | 'cancel') => {
    if (decision === 'accept' && !allUrlMode) {
      const invalid = findInvalidFormControl(formRef.current)
      if (invalid) {
        setErrorText(invalid.validationMessage)
        revealAndFocus(invalid)
        return
      }
    }
    if (busy.current) return
    busy.current = true
    setSubmitting(true)
    setErrorText(undefined)
    try {
      if (inline) {
        const fresh = await dataApiService.get(`/mcp-tasks/${detail.id}`)
        if (!active.current) return
        const keys = new Set(listElicitEntries(fresh ?? null).map((entry) => entry.key))
        if (
          !fresh ||
          fresh.id !== detail.id ||
          fresh.topicId !== detail.topicId ||
          fresh.serverId !== detail.serverId ||
          (fresh.expiresAt != null && fresh.expiresAt <= Date.now()) ||
          fresh.status !== 'input_required' ||
          !detail.questionDigest ||
          fresh.questionDigest !== detail.questionDigest ||
          keys.size !== entries.length ||
          entries.some((entry) => !keys.has(entry.key))
        ) {
          onClose()
          return
        }
      }
      const responses = Object.fromEntries(
        entries.map((entry) => [
          entry.key,
          {
            decision,
            ...(decision === 'accept' && entry.params.mode !== 'url' ? { value: valuesByKey[entry.key] ?? {} } : {})
          }
        ])
      )
      const accepted = await ipcApi.request('mcp.task.respond_input', {
        taskId: detail.id,
        decision,
        ...(entries.length === 1 && decision === 'accept' && primary.params.mode !== 'url'
          ? { value: valuesByKey[primary.key] ?? {} }
          : {}),
        responses,
        ...(detail.questionDigest ? { questionDigest: detail.questionDigest } : {})
      })
      if (!accepted) throw new Error(t('agent.toolPermission.error.sendFailed'))
      onSubmitted?.(decision)
      onClose()
    } catch (error) {
      setCollapsed(false)
      setErrorText(error instanceof Error ? error.message : String(error))
    } finally {
      busy.current = false
      setSubmitting(false)
    }
  }

  const title =
    entries.length === 1
      ? primary.params.message?.trim() || t('settings.mcp.tasks.respond_title')
      : t('settings.mcp.tasks.respond_title')
  const description =
    entries.length === 1 && primary.params.message?.trim()
      ? undefined
      : t('settings.mcp.interaction.elicitation.description')

  const setEntryValue = (key: string, name: string, value: unknown) => {
    setErrorText(undefined)
    setValuesByKey((prev) => ({ ...prev, [key]: { ...prev[key], [name]: value } }))
  }

  const formId = useId()
  const input =
    inline && entries.length === 1 && primary.params.mode !== 'url'
      ? getMcpTextInput(primary.params.requestedSchema, formId, valuesByKey[primary.key] ?? {}, (name, next) =>
          setEntryValue(primary.key, name, next)
        )
      : undefined
  return (
    <McpRequestSurface
      inline={inline}
      collapsed={collapsed}
      onCollapsedChange={setCollapsed}
      input={input && { ...input.props, readOnly: submitting }}
      serverName={detail.serverName}
      toolName={detail.toolName}
      title={title}
      description={description}
      onClose={onClose}
      actions={
        <>
          {inline && (
            <Button
              type="button"
              variant="ghost"
              disabled={submitting}
              onClick={() => void submit(allUrlMode ? 'cancel' : 'decline')}>
              {!allUrlMode ? t('common.decline') : t('common.cancel')}
            </Button>
          )}
          <Button
            type="button"
            variant="ghost"
            disabled={submitting}
            onClick={() => void submit(allUrlMode ? 'decline' : 'cancel')}>
            {allUrlMode ? t('common.decline') : t('common.cancel')}
          </Button>
          <Button
            type="button"
            disabled={submitting || anyUnparseableUrl || missingRequired}
            onClick={() => void submit('accept')}>
            {t('common.confirm')}
          </Button>
        </>
      }>
      <form
        noValidate
        id={formId}
        ref={formRef}
        onSubmit={(event) => {
          event.preventDefault()
          void submit('accept')
        }}
        className="max-h-80 space-y-4 overflow-auto">
        {entries.map((entry, idx) => {
          const entryTitle = entry.params.message?.trim() || title
          const isUrl = entry.params.mode === 'url'
          const safeUrl = parseSafeExternalUrl(isUrl ? entry.params.url : undefined)
          const entryValues = valuesByKey[entry.key] ?? {}
          return (
            <div
              key={entry.key}
              className={entries.length > 1 && idx > 0 ? 'space-y-2 border-t border-border-subtle pt-3' : 'space-y-2'}>
              {entries.length > 1 && (
                <p className="text-xs font-medium text-foreground">{entry.params.message?.trim() || entry.key}</p>
              )}
              {input ? (
                <p className="text-muted-foreground text-xs">{input.description}</p>
              ) : isUrl && entry.params.url ? (
                <div className="space-y-2">
                  <pre className="whitespace-pre-wrap break-all rounded-lg border border-border-subtle bg-muted p-2.5 text-xs">
                    {entry.params.url}
                  </pre>
                  {safeUrl && <p className="break-all text-xs font-medium">{safeUrl.host}</p>}
                  <p className="text-xs text-muted-foreground">{t('settings.mcp.interaction.url.instructions')}</p>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={!safeUrl || submitting}
                    onClick={() =>
                      safeUrl &&
                      void ipcApi
                        .request('system.shell.open_external_website', safeUrl.href)
                        .catch((error) => setErrorText(error instanceof Error ? error.message : String(error)))
                    }>
                    <ExternalLink aria-hidden="true" className="mr-1.5 size-3.5" />
                    {t('common.open')}
                  </Button>
                </div>
              ) : (
                <McpElicitationFields
                  idPrefix={`mcp-task-${detail.id}-${entry.key}`}
                  schema={entry.params.requestedSchema}
                  headerMessage={entryTitle}
                  values={entryValues}
                  onValueChange={(name, next) => setEntryValue(entry.key, name, next)}
                />
              )}
            </div>
          )
        })}
        {errorText && (
          <p role="alert" className="text-xs text-destructive">
            {errorText}
          </p>
        )}
      </form>
    </McpRequestSurface>
  )
}
