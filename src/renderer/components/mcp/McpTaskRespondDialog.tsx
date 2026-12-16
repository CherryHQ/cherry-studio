import { ExternalLink } from 'lucide-react'
import { useRef, useState } from 'react'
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
import { ipcApi } from '@renderer/ipc'
import type { McpTaskDetail } from '@shared/types/mcpTasks'

import {
  type ElicitationParams,
  getInitialElicitationValues,
  hasMissingRequiredElicitationFields,
  McpElicitationFields
} from './McpElicitationFields'

function firstElicitParams(detail: McpTaskDetail | null): ElicitationParams {
  if (!detail?.pendingInputRequests) return {}
  for (const raw of Object.values(detail.pendingInputRequests)) {
    const req = raw as { method?: unknown; params?: ElicitationParams } | null
    if (req?.method === 'elicitation/create') return req.params ?? {}
  }
  return {}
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
  onClose: () => void
  onSubmitted?: (decision: 'accept' | 'decline' | 'cancel') => void
}

/**
 * Shared confirmation dialog for background MCP tasks paused in `input_required`,
 * supporting schema-driven form elicitation and safe external URL authorization.
 */
export function McpTaskRespondDialog({ detail, onClose, onSubmitted }: McpTaskRespondDialogProps) {
  const { t } = useTranslation()
  const params = firstElicitParams(detail)
  const schema = params.requestedSchema
  const isUrlMode = params.mode === 'url'
  const safeUrl = parseSafeExternalUrl(isUrlMode ? params.url : undefined)
  const formRef = useRef<HTMLFormElement>(null)

  const [values, setValues] = useState<Record<string, unknown>>(() => getInitialElicitationValues(schema))
  const [submitting, setSubmitting] = useState(false)
  const [errorText, setErrorText] = useState<string>()

  const submit = async (decision: 'accept' | 'decline' | 'cancel') => {
    if (decision === 'accept' && !isUrlMode && !formRef.current?.reportValidity()) return
    setSubmitting(true)
    setErrorText(undefined)
    try {
      await ipcApi.request('mcp.task.respond_input', {
        taskId: detail.id,
        decision,
        ...(decision === 'accept' && !isUrlMode ? { value: values } : {}),
        ...(detail.questionDigest ? { questionDigest: detail.questionDigest } : {})
      })
      onSubmitted?.(decision)
      onClose()
    } catch (error) {
      setErrorText(error instanceof Error ? error.message : String(error))
    } finally {
      setSubmitting(false)
    }
  }

  const title = params.message?.trim() || t('settings.mcp.tasks.respond_title')
  const description = params.message?.trim() ? undefined : t('settings.mcp.interaction.elicitation.description')
  const missingRequired = !isUrlMode && hasMissingRequiredElicitationFields(schema, values)

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-md">
        <DialogHeader className="gap-2">
          <div className="inline-flex w-fit max-w-full items-center gap-1.5 rounded-full bg-muted px-2.5 py-0.5 text-xs text-muted-foreground">
            <span className="truncate font-medium text-foreground">{detail.serverName}</span>
            {detail.toolName && (
              <>
                <span aria-hidden="true">·</span>
                <span className="truncate">{detail.toolName}</span>
              </>
            )}
          </div>
          <DialogTitle className="text-base leading-snug">{title}</DialogTitle>
          {description && <DialogDescription>{description}</DialogDescription>}
        </DialogHeader>
        <form
          ref={formRef}
          onSubmit={(event) => {
            event.preventDefault()
            void submit('accept')
          }}
          className="max-h-80 space-y-3 overflow-auto">
          {isUrlMode && params.url ? (
            <div className="space-y-2">
              <pre className="whitespace-pre-wrap break-all rounded-lg border border-border-subtle bg-muted p-2.5 text-xs">
                {params.url}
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
              idPrefix={`mcp-task-${detail.id}`}
              schema={schema}
              headerMessage={title}
              values={values}
              onValueChange={(name, next) => setValues((prev) => ({ ...prev, [name]: next }))}
            />
          )}
          {errorText && (
            <p role="alert" className="text-xs text-destructive">
              {errorText}
            </p>
          )}
        </form>
        <DialogFooter>
          <Button
            type="button"
            variant="ghost"
            disabled={submitting}
            onClick={() => void submit(isUrlMode ? 'decline' : 'cancel')}>
            {isUrlMode ? t('common.decline') : t('common.cancel')}
          </Button>
          <Button
            type="button"
            disabled={submitting || (isUrlMode && !safeUrl) || missingRequired}
            onClick={() => void submit('accept')}>
            {t('common.confirm')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
