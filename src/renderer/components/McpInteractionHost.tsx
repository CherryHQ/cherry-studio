import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@cherrystudio/ui'
import { loggerService } from '@logger'
import {
  type ElicitationParams,
  getInitialElicitationValues,
  hasMissingRequiredElicitationFields,
  McpElicitationFields
} from '@renderer/components/mcp/McpElicitationFields'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import type { EventPayload } from '@shared/ipc/types'

const logger = loggerService.withContext('McpInteractionHost')
type Interaction = EventPayload<'mcp.interaction.requested'>

function McpInteractionDialog({ current, remove }: { current: Interaction; remove: (id: string) => void }) {
  const { t } = useTranslation()
  const params = (current.payload as { params?: ElicitationParams })?.params ?? {}
  const schema = params.requestedSchema
  const [values, setValues] = useState<Record<string, unknown>>(() => getInitialElicitationValues(schema))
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
    setValues((prev) => ({ ...prev, [name]: value }))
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
      await ipcApi.request('mcp.interaction.respond', { requestId: current.requestId, decision, value: values })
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

  return (
    <Dialog open onOpenChange={(open) => !open && void finish('cancel')}>
      <DialogContent showCloseButton={false} className="max-w-md">
        <DialogHeader className="gap-2">
          <div className="inline-flex w-fit max-w-full items-center gap-1.5 rounded-full bg-muted px-2.5 py-0.5 text-xs text-muted-foreground">
            <span className="truncate font-medium text-foreground">{current.serverName}</span>
            {current.toolName && (
              <>
                <span aria-hidden="true">·</span>
                <span className="truncate">{current.toolName}</span>
              </>
            )}
          </div>
          <DialogTitle className="text-base leading-snug">{title}</DialogTitle>
          {description && <DialogDescription>{description}</DialogDescription>}
        </DialogHeader>
        <form
          ref={form}
          onSubmit={(event) => {
            event.preventDefault()
            void finish('accept')
          }}
          className="max-h-96 space-y-4 overflow-auto">
          {isFormElicitation ? (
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
        <DialogFooter>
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
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export function McpInteractionHost(): React.ReactElement | null {
  const [queue, setQueue] = useState<Interaction[]>([])
  const remove = (id: string) => setQueue((items) => items.filter((item) => item.requestId !== id))
  useIpcOn('mcp.interaction.requested', (interaction) =>
    setQueue((items) =>
      items.some((item) => item.requestId === interaction.requestId) ? items : [...items, interaction]
    )
  )
  useIpcOn('mcp.interaction.ended', ({ requestId }) => remove(requestId))
  return queue[0] ? <McpInteractionDialog key={queue[0].requestId} current={queue[0]} remove={remove} /> : null
}
