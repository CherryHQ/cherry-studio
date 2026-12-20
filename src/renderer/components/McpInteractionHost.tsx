import type { ReactNode } from 'react'
import { use, useCallback, useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { loggerService } from '@logger'
import {
  type ElicitationParams,
  getInitialElicitationValues,
  hasMissingRequiredElicitationFields,
  McpElicitationFields
} from '@renderer/components/mcp/McpElicitationFields'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import type { EventPayload } from '@shared/ipc/types'
import type { McpTaskDetail } from '@shared/types/mcpTasks'

import { McpComposerContext, type PromptCancelHandler } from './mcp/McpComposerContext'
import { getMcpTextInput, McpRequestSurface } from './mcp/McpRequestSurface'
import { McpTaskRespondDialog } from './mcp/McpTaskRespondDialog'

const logger = loggerService.withContext('McpInteractionHost')
type Interaction = EventPayload<'mcp.interaction.requested'>

function McpInteractionDialog({
  current,
  remove,
  inline,
  draft
}: {
  current: Interaction
  inline?: boolean
  draft?: Draft
  remove: (id: string) => void
}) {
  const { t } = useTranslation()
  const host = use(McpComposerContext)
  const params = (current.payload as { params?: ElicitationParams })?.params ?? {}
  const schema = params.requestedSchema
  const [values, setValues] = useState<Record<string, unknown>>(
    () => draft?.values ?? getInitialElicitationValues(schema)
  )
  const [validationError, setValidationError] = useState<string>()
  const [submitting, setSubmitting] = useState(false)
  const busy = useRef(false)
  const form = useRef<HTMLFormElement>(null)
  const active = useRef(true)
  useEffect(() => {
    active.current = true
    return () => {
      active.current = false
    }
  }, [])
  let url: URL | undefined
  try {
    if (params.url) {
      const parsed = new URL(params.url)
      if (['https:', 'http:'].includes(parsed.protocol) && !parsed.username && !parsed.password) url = parsed
    }
  } catch {
    /* Invalid server URLs cannot be opened. */
  }

  useIpcOn('mcp.interaction.ended', ({ requestId }) => {
    if (requestId === current.requestId) active.current = false
    remove(requestId)
  })

  const setValue = (name: string, value: unknown) => {
    setValidationError(undefined)
    const next = { ...values, [name]: value }
    if (draft) draft.values = next
    setValues(next)
  }

  const finish = async (decision: 'accept' | 'decline' | 'cancel') => {
    if (busy.current || !active.current) return
    if (decision === 'accept' && !form.current?.reportValidity()) return
    busy.current = true
    setSubmitting(true)
    try {
      if (decision === 'accept' && current.kind === 'elicitation' && params.mode !== 'url' && schema) {
        const { CfWorkerJsonSchemaValidator } = await import('@modelcontextprotocol/client/validators/cf-worker')
        const result = new CfWorkerJsonSchemaValidator().getValidator(schema)(values)
        if (!result.valid) throw new Error(result.errorMessage)
      }
      if (!active.current) return
      const response = ipcApi.request('mcp.interaction.respond', {
        requestId: current.requestId,
        decision,
        ...(decision === 'accept' ? { value: values } : {})
      })
      if (decision === 'cancel' && current.kind === 'elicitation' && current.sourceRequestId) {
        host?.cancelPrompt(current.sourceRequestId, response)
      }
      if (!(await response)) throw new Error(t('agent.toolPermission.error.sendFailed'))
      remove(current.requestId)
    } catch (error) {
      logger.error('Failed to respond to MCP interaction', error as Error)
      if (active.current) setValidationError(error instanceof Error ? error.message : String(error))
    } finally {
      busy.current = false
      if (active.current) setSubmitting(false)
    }
  }

  const isFormElicitation = current.kind === 'elicitation' && params.mode !== 'url'
  const isUrlElicitation = current.kind === 'elicitation' && params.mode === 'url'
  const title =
    current.kind === 'elicitation'
      ? (params.message?.trim() ?? t('settings.mcp.interaction.elicitation.title'))
      : current.kind === 'sampling'
        ? t('settings.mcp.interaction.sampling.title')
        : t('settings.mcp.interaction.roots.title')
  const description =
    current.kind === 'elicitation'
      ? params.message?.trim()
        ? undefined
        : t('settings.mcp.interaction.elicitation.description')
      : current.kind === 'sampling'
        ? t('settings.mcp.interaction.sampling.description')
        : t('settings.mcp.interaction.roots.description')
  const missingRequired = isFormElicitation && hasMissingRequiredElicitationFields(schema, values)

  const formId = useId()
  const input = inline && isFormElicitation ? getMcpTextInput(schema, formId, values, setValue) : undefined
  return (
    <McpRequestSurface
      inline={inline}
      input={input && { ...input.props, readOnly: submitting }}
      serverName={current.serverName}
      toolName={current.toolName}
      title={title}
      description={description}
      onClose={() => void finish('cancel')}
      actions={
        <>
          {inline && (
            <Button
              type="button"
              variant="ghost"
              disabled={submitting}
              onClick={() => void finish(isFormElicitation ? 'decline' : 'cancel')}>
              {isFormElicitation ? t('common.decline') : t('common.cancel')}
            </Button>
          )}
          <Button
            type="button"
            variant="ghost"
            disabled={submitting}
            onClick={() => void finish(isFormElicitation ? 'cancel' : 'decline')}>
            {isFormElicitation ? t('common.cancel') : t('common.decline')}
          </Button>
          <Button
            type="button"
            disabled={submitting || (isUrlElicitation && !url) || missingRequired}
            onClick={() => void finish('accept')}>
            {t('common.confirm')}
          </Button>
        </>
      }>
      <form
        id={formId}
        ref={form}
        onSubmit={(event) => {
          event.preventDefault()
          void finish('accept')
        }}
        className="max-h-96 space-y-4 overflow-auto">
        {input ? (
          <p className="text-muted-foreground text-xs">{input.description}</p>
        ) : isFormElicitation ? (
          <McpElicitationFields
            idPrefix={current.requestId}
            schema={schema}
            headerMessage={title}
            values={values}
            onValueChange={setValue}
          />
        ) : (
          <div className="space-y-2">
            <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-lg border border-border-subtle bg-muted p-3 text-xs">
              {current.kind === 'elicitation' ? params.url : JSON.stringify(current.payload, null, 2)}
            </pre>
            {current.kind === 'elicitation' && (
              <>
                <p className="break-all font-medium">{url?.host}</p>
                <p className="text-sm text-muted-foreground">{t('settings.mcp.interaction.url.instructions')}</p>
                <Button
                  type="button"
                  variant="outline"
                  disabled={!url || submitting}
                  onClick={() =>
                    url &&
                    void ipcApi
                      .request('system.shell.open_external_website', url.href)
                      .catch((error) => setValidationError(String(error)))
                  }>
                  {t('common.open')}
                </Button>
              </>
            )}
          </div>
        )}
        {validationError && (
          <p role="alert" className="text-destructive text-xs">
            {validationError}
          </p>
        )}
      </form>
    </McpRequestSurface>
  )
}

type Draft = { values?: Record<string, unknown>; taskValues?: Record<string, Record<string, unknown>> }
type Pending = { id: string; topicId: string; draft: Draft } & ({ request: Interaction } | { task: McpTaskDetail })

export function McpInteractionHost({ children }: { children?: ReactNode } = {}) {
  const [queue, setQueue] = useState<Pending[]>([])
  // Keep discarded sources until prompts/get settles so late questions cannot take over the composer.
  const prompts = useRef(new Map<string, PromptCancelHandler | null>())
  const registerPrompt = useCallback((id: string, onCancel: PromptCancelHandler) => {
    prompts.current.set(id, onCancel)
    return {
      discard() {
        prompts.current.set(id, null)
        setQueue((items) => items.filter((item) => !('request' in item && item.request.sourceRequestId === id)))
      },
      dispose() {
        prompts.current.delete(id)
      }
    }
  }, [])
  const remove = (id: string) => setQueue((items) => items.filter((item) => item.id !== id))
  useIpcOn('mcp.interaction.requested', (request) => {
    if (request.sourceRequestId && prompts.current.get(request.sourceRequestId) === null) return
    setQueue((items) =>
      items.some((item) => item.id === request.requestId)
        ? items
        : [...items, { id: request.requestId, topicId: request.topicId, request, draft: {} }]
    )
  })
  useIpcOn('mcp.interaction.ended', ({ requestId }) => remove(requestId))
  const fallback = queue.find(
    (item) => 'request' in item && (!children || !item.topicId || item.request.kind !== 'elicitation')
  )
  return (
    <McpComposerContext
      value={{
        registerPrompt,
        cancelPrompt(id, response) {
          prompts.current.get(id)?.(response)
        },
        requestTask(task) {
          const topicId = task.topicId
          if (!topicId || !task.questionDigest || task.status !== 'input_required') return
          const id = `task:${task.id}:${task.questionDigest}`
          setQueue((items) =>
            items.some((item) => item.id === id || ('request' in item && item.request.taskId === task.id))
              ? items
              : [
                  ...items.filter((item) => !('task' in item && item.task.id === task.id)),
                  { id, topicId, task, draft: {} }
                ]
          )
        },
        forTopic(topicId) {
          const pending = queue.find(
            (item) => item.topicId === topicId && ('task' in item || item.request.kind === 'elicitation')
          )
          if (!pending) return
          return {
            id: 'mcp:' + pending.id,
            priority: 80,
            render: () =>
              'task' in pending ? (
                <McpTaskRespondDialog
                  inline
                  draft={pending.draft}
                  detail={pending.task}
                  onClose={() => remove(pending.id)}
                />
              ) : (
                <McpInteractionDialog inline current={pending.request} draft={pending.draft} remove={remove} />
              )
          }
        }
      }}>
      {children}
      {fallback && 'request' in fallback && (
        <McpInteractionDialog key={fallback.id} current={fallback.request} remove={remove} />
      )}
    </McpComposerContext>
  )
}
