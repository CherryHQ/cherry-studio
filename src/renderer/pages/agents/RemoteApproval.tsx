import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import useSWR from 'swr'

import {
  type AgentInteractionResponse,
  type AgentInteractionSummary,
  type InteractionFieldValue,
  interactionFormSchema,
  questionInputSchema
} from '@cherrystudio/remote-protocol/agent'
import { Button, ScrollArea } from '@cherrystudio/ui'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'

import { readText } from './remoteContent'
import { useRemoteCommand } from './useRemoteCommand'

export function RemoteApproval({
  target,
  onSettled,
  item
}: {
  target: { connectionId: string; sessionId: string }
  onSettled?: () => void
  item: AgentInteractionSummary
}) {
  const { t } = useTranslation()
  const { connectionId, sessionId } = target
  const { interactionId } = item
  const approval = useRemoteCommand()
  const [busy, setBusy] = useState(false)
  const { data, error } = useSWR(['desktop-interaction', target, interactionId, item.revision], async () => {
    const { interaction } = await ipcApi.request('remote_desktop.interaction_get', {
      connectionId,
      params: { sessionId, interactionId }
    })
    const input = 'ref' in interaction.input ? await readText(target, interaction.input.ref) : interaction.input.text
    const form =
      interaction.form && !('version' in interaction.form)
        ? interactionFormSchema.parse(JSON.parse(await readText(target, interaction.form.ref)))
        : interaction.form
    const questions =
      !form && interaction.kind === 'question' ? questionInputSchema.parse(JSON.parse(input)).questions : undefined
    return { input, form, questions, interaction }
  })
  if (!data) return <p>{t(error ? 'common.error' : 'common.loading')}</p>
  const { form, input, questions, interaction } = data
  if (interaction.status !== 'pending') return null
  async function respond(response: AgentInteractionResponse) {
    setBusy(true)
    try {
      const receipt = await approval.run(JSON.stringify(response), (commandId) =>
        ipcApi.request('remote_desktop.interaction_respond', {
          connectionId,
          params: {
            sessionId,
            interactionId,
            commandId,
            expectedRevision: interaction.revision,
            expectedExecutionId: interaction.executionId,
            inputDigest: interaction.inputDigest,
            response
          }
        })
      )
      if (receipt.status !== 'applied') throw new Error('Conflict')
    } catch {
      toast.error(t('common.error'))
      setBusy(false)
    } finally {
      onSettled?.()
    }
  }
  return (
    <form
      onChange={approval.reset}
      className="flex flex-col gap-3 rounded-xl border border-border p-4"
      onSubmit={(event) => {
        event.preventDefault()
        const fields = new FormData(event.currentTarget)
        const actionId = (event.nativeEvent as SubmitEvent).submitter?.getAttribute('value')
        if (form && actionId) {
          const values: Record<string, InteractionFieldValue> = Object.create(null)
          for (const [index, field] of (form.fields ?? []).entries()) {
            const key = 'field-' + index
            const value = String(fields.get(key) ?? '')
            if (field.kind === 'boolean') values[field.id] = fields.has(key)
            else if (field.kind === 'select') {
              const selected = fields.getAll(key).map(String).filter(Boolean)
              const text = String(fields.get('note-' + index) ?? '').trim()
              if (text) values[field.id] = { selected, text }
              else if (field.multiple) values[field.id] = selected
              else if (value) values[field.id] = value
            } else if (value)
              values[field.id] = field.kind === 'number' || field.kind === 'integer' ? Number(value) : value
          }
          void respond({ kind: 'submit', actionId, values })
        } else if (questions)
          void respond({
            kind: 'answer',
            answers: Object.fromEntries(questions.map((q) => [q.question, String(fields.get(q.question))]))
          })
      }}>
      <strong>{form?.title || item.summary}</strong>
      {form?.subtitle}
      {form?.notices?.map((notice, i) => (
        <p key={i}>{notice.text}</p>
      ))}
      {form?.blocks?.map((block, i) => (
        <pre className="whitespace-pre-wrap" key={i}>
          {block.title}{' '}
          {block.kind === 'json'
            ? JSON.stringify(block.value, null, 2)
            : block.kind === 'kv'
              ? block.entries.map((e) => e.label + ' ' + e.value).join('\n')
              : block.text}
        </pre>
      ))}
      <ScrollArea className="max-h-56">
        <pre className="whitespace-pre-wrap">{input}</pre>
      </ScrollArea>
      {form?.fields?.map((field, index) => (
        <div className="flex flex-col gap-1" key={field.id}>
          <label className="flex flex-col gap-1">
            {field.label} {field.description}
            {field.kind === 'select' ? (
              <select
                name={'field-' + index}
                multiple={field.multiple}
                defaultValue={field.defaultValue ?? (field.multiple ? [] : '')}
                required={field.required && !field.customText}>
                {!field.multiple && <option value="">{t('common.select')}</option>}
                {field.options.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label} {o.description}
                  </option>
                ))}
              </select>
            ) : field.kind === 'boolean' ? (
              <input name={'field-' + index} type="checkbox" defaultChecked={field.defaultValue} />
            ) : field.kind === 'text' ? (
              <textarea name={'field-' + index} required={field.required} defaultValue={field.defaultValue} />
            ) : (
              <input
                name={'field-' + index}
                type="number"
                min={field.minimum}
                max={field.maximum}
                step={field.kind === 'integer' ? 1 : 'any'}
                defaultValue={field.defaultValue}
                required={field.required}
              />
            )}
          </label>
          {field.kind === 'select' && field.customText && (
            <textarea
              name={'note-' + index}
              aria-label={field.label + ' ' + t('agent.askUserQuestion.customPlaceholder')}
              placeholder={t('agent.askUserQuestion.customPlaceholder')}
            />
          )}
        </div>
      ))}
      {questions?.map((q) => (
        <label key={q.question}>
          {q.question}
          <input required name={q.question} />
        </label>
      ))}
      <div className="flex flex-wrap gap-2">
        {form ? (
          form.actions.map((action) => (
            <Button
              key={action.id}
              type="submit"
              value={action.id}
              formNoValidate={action.submitMode === 'always'}
              disabled={busy}
              variant={action.tone === 'destructive' ? 'destructive' : 'outline'}>
              {action.label}
            </Button>
          ))
        ) : (
          <>
            {questions ? (
              <Button type="submit" disabled={busy}>
                {t('common.confirm')}
              </Button>
            ) : (
              <Button type="button" disabled={busy} onClick={() => void respond({ kind: 'approve' })}>
                {t('deviceConnections.claims.approve')}
              </Button>
            )}
            <Button type="button" disabled={busy} variant="outline" onClick={() => void respond({ kind: 'deny' })}>
              {t('agent.toolPermission.button.deny')}
            </Button>
          </>
        )}
      </div>
    </form>
  )
}
