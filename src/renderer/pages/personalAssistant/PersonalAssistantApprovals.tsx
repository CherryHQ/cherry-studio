import { Bot, ChevronDown, FileText, MessageCircleQuestionMark, ShieldCheck } from 'lucide-react'
import { type ComponentProps, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import useSWR from 'swr'
import useSWRImmutable from 'swr/immutable'
import * as z from 'zod'

import { Button, ScrollArea } from '@cherrystudio/ui'
import { projectToolCall } from '@renderer/components/chat/messages/tools/model/projectToolCall'
import { toolDisplayTitle, type ToolCallView } from '@renderer/components/chat/messages/tools/model/toolCallView'
import { ToolArgsTable } from '@renderer/components/chat/messages/tools/shared/ArgsTable'
import { AskUserQuestionForm } from '@renderer/components/composer/variants/AskUserQuestionComposer'
import { clearAskUserQuestionDraftCache } from '@renderer/components/composer/variants/askUserQuestionDraftCache'
import {
  PermissionPreview,
  PermissionRiskSummary,
  ShellCommandPreview
} from '@renderer/components/composer/variants/PermissionRequestComposer'
import { CollapsibleDecisionCard } from '@renderer/components/composer/variants/shared/DecisionDock'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { cn } from '@renderer/utils/style'
import { getAgentConfigToolKind } from '@shared/ai/agentConfigToolKind'
import { type AskUserQuestionResponse, AskUserQuestionResponseSchema } from '@shared/ai/nativeInteraction'
import { getPermissionRiskEffects } from '@shared/ai/permissionRisk'
import { parseFunctionCallToolName } from '@shared/ai/tools/mcpToolName'
import type { PersonalAssistantApproval, PersonalAssistantApprovalPreview } from '@shared/ipc/schemas/ai'

const shellScopeKeys = {
  sandbox: 'personal_assistant.approval.shell_scope.sandbox',
  host: 'personal_assistant.approval.shell_scope.host'
} as const
const effectKeys = {
  create: 'personal_assistant.approval.work_effect.create',
  'coordinate-project': 'personal_assistant.approval.work_effect.coordinate-project',
  transfer: 'personal_assistant.approval.work_effect.transfer',
  'new-worktree': 'personal_assistant.approval.work_effect.new-worktree',
  revise: 'personal_assistant.approval.work_effect.revise',
  'ordinary-conversation': 'personal_assistant.approval.work_effect.ordinary-conversation'
} as const
const workScopeKeys = {
  private: 'personal_assistant.approval.work_scope.private',
  ordinary: 'personal_assistant.approval.work_scope.ordinary',
  workspace: 'personal_assistant.approval.work_scope.workspace'
} as const

type PreviewProps = {
  preview: Exclude<PersonalAssistantApprovalPreview, { kind: 'question' }>
  source?: PersonalAssistantApproval['source']
  toolCall: ToolCallView | null
  configPreview: ComponentProps<typeof PermissionPreview>['configPreview']
  onPreviewWork: (workRef: string) => void
  inline?: boolean
}

type CompactFileTarget = {
  kind: 'write' | 'edit'
  fullPath: string
  writeContent?: string
  replaceAll: boolean
}

function formatTargetFile(fullPath: string): { name: string; dir: string } {
  const displayPath = fullPath.replace(/^\/Users\/[^/]+/, '~')
  const separator = Math.max(displayPath.lastIndexOf('/'), displayPath.lastIndexOf('\\'))
  if (separator === -1) return { name: displayPath, dir: '' }
  return {
    name: displayPath.slice(separator + 1),
    dir: displayPath.slice(0, separator) || displayPath[0]
  }
}

function readInputString(input: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = input[key]
    if (typeof value === 'string' && value.length > 0) return value
  }
  return undefined
}

function getCompactFileTarget(
  preview: Extract<PersonalAssistantApprovalPreview, { kind: 'tool' }>,
  toolCall: ToolCallView | null
): CompactFileTarget | null {
  const canonicalKind = toolCall?.canonical?.kind
  const isWrite = canonicalKind === 'write' || preview.toolName === 'write' || preview.toolName === 'Write'
  const isEdit = canonicalKind === 'edit' || preview.toolName === 'edit' || preview.toolName === 'Edit'
  if (!isWrite && !isEdit) return null

  const canonicalPath =
    toolCall?.canonical && 'filePath' in toolCall.canonical && typeof toolCall.canonical.filePath === 'string'
      ? toolCall.canonical.filePath
      : undefined
  const fullPath =
    canonicalPath && canonicalPath.length > 0
      ? canonicalPath
      : readInputString(preview.input, ['file_path', 'filePath', 'path'])
  if (!fullPath) return null

  const writeContent = isWrite
    ? toolCall?.canonical?.kind === 'write' && typeof toolCall.canonical.content === 'string'
      ? toolCall.canonical.content
      : typeof preview.input.content === 'string'
        ? preview.input.content
        : undefined
    : undefined

  const replaceAll =
    isEdit &&
    Boolean(
      (toolCall?.canonical?.kind === 'edit' && toolCall.canonical.replaceAll) ||
      preview.input.replaceAll === true ||
      preview.input.replace_all === true
    )

  return {
    kind: isWrite ? 'write' : 'edit',
    fullPath,
    writeContent,
    replaceAll
  }
}

function CompactFileApprovalPreview({
  target,
  toolCall,
  configPreview
}: {
  target: CompactFileTarget
  toolCall: ToolCallView | null
  configPreview: ComponentProps<typeof PermissionPreview>['configPreview']
}) {
  const { t } = useTranslation()
  const [contentOpen, setContentOpen] = useState(false)
  const { name, dir } = formatTargetFile(target.fullPath)
  const hasDrawer =
    target.kind === 'write' ? target.writeContent !== undefined && target.writeContent.length > 0 : Boolean(toolCall)

  return (
    <div className="overflow-hidden rounded-xl border border-border bg-card">
      <div className="flex items-start justify-between gap-2 px-2.5 py-2" title={target.fullPath}>
        <div className="flex min-w-0 items-start gap-2">
          <FileText aria-hidden className="size-4 shrink-0 text-muted-foreground" />
          <div className="min-w-0 space-y-0.5">
            <div className="truncate text-xs leading-4 font-medium text-foreground">{name}</div>
            {dir || target.replaceAll ? (
              <div className="flex min-w-0 items-center gap-1.5">
                {dir ? (
                  <div className="min-w-0 truncate font-mono text-xs leading-4 text-muted-foreground">{dir}</div>
                ) : null}
                {target.replaceAll ? (
                  <span className="shrink-0 rounded bg-muted px-1 font-mono text-xs leading-4 text-muted-foreground">
                    replace_all
                  </span>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>
        {hasDrawer ? (
          <button
            type="button"
            aria-expanded={contentOpen}
            onClick={() => setContentOpen((value) => !value)}
            className="-mt-0.5 -mr-1 inline-flex h-5 shrink-0 items-center gap-1 rounded-md px-1.5 text-xs leading-4 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground">
            <span>
              {t(contentOpen ? 'personal_assistant.approval.hide_content' : 'personal_assistant.approval.view_content')}
            </span>
            <ChevronDown aria-hidden className={cn('size-3.5 transition-transform', contentOpen && 'rotate-180')} />
          </button>
        ) : null}
      </div>
      {hasDrawer && contentOpen ? (
        <div className="border-t border-border-subtle bg-muted/30">
          {target.kind === 'write' ? (
            <ScrollArea className="max-h-44" viewportProps={{ className: 'overscroll-contain' }}>
              <pre className="m-0 px-2.5 py-2 font-mono text-xs leading-5 whitespace-pre-wrap break-all">
                {target.writeContent}
              </pre>
            </ScrollArea>
          ) : toolCall ? (
            <PermissionPreview toolCall={toolCall} configPreview={configPreview} />
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

function ApprovalSourceMeta({
  source,
  toolTitle,
  toolName
}: {
  source?: PersonalAssistantApproval['source']
  toolTitle?: string
  toolName?: string
}) {
  const { t } = useTranslation()
  const distinctTitle = toolTitle && toolTitle !== toolName ? toolTitle : undefined
  if (!source && !toolName) return null
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-muted-foreground">
      {source ? (
        <>
          <span>{t('agent.toolPermission.source')}</span>
          <Bot aria-hidden className="size-3.5 shrink-0" />
          <span className="text-foreground">{source.agentName}</span>
          <span aria-hidden="true">·</span>
          <span className="min-w-0 break-words">{source.workTitle}</span>
        </>
      ) : null}
      {source && (distinctTitle || toolName) ? <span aria-hidden="true">·</span> : null}
      {distinctTitle ? (
        <span className={source ? 'min-w-0 break-words' : 'font-medium text-foreground'}>{distinctTitle}</span>
      ) : null}
      {toolName ? (
        <code className="break-all rounded-md bg-muted px-1.5 py-0.5 font-mono text-xs text-muted-foreground">
          {toolName}
        </code>
      ) : null}
    </div>
  )
}

function Preview({ preview, source, toolCall, configPreview, onPreviewWork, inline = false }: PreviewProps) {
  const { t } = useTranslation()
  const visibleSource = inline ? undefined : source
  if (preview.kind === 'preview-unavailable')
    return (
      <>
        <ApprovalSourceMeta source={visibleSource} />
        <p>{t('personal_assistant.approval.preview_unavailable')}</p>
      </>
    )
  if (preview.kind === 'shell')
    return (
      <>
        <ApprovalSourceMeta source={visibleSource} />
        {preview.timeoutSeconds !== undefined && (
          <p>
            {t(shellScopeKeys[preview.scope], {
              shell: preview.shell,
              timeout: preview.timeoutSeconds
            })}
          </p>
        )}
        <ShellCommandPreview command={preview.command} cwd={preview.cwd} />
        <PermissionRiskSummary effects={preview.risks} />
      </>
    )
  if (preview.kind === 'tool') {
    const toolTitle = toolCall ? toolDisplayTitle(toolCall.identity, t) : undefined
    const compactFile = getCompactFileTarget(preview, toolCall)
    if (compactFile) {
      return (
        <>
          {!inline ? <ApprovalSourceMeta source={source} toolTitle={toolTitle} toolName={preview.toolName} /> : null}
          <CompactFileApprovalPreview target={compactFile} toolCall={toolCall} configPreview={configPreview} />
        </>
      )
    }
    const readRange =
      toolCall?.canonical?.kind === 'read' &&
      (toolCall.canonical.offset !== undefined || toolCall.canonical.limit !== undefined)
        ? {
            ...(toolCall.canonical.offset !== undefined && { offset: toolCall.canonical.offset }),
            ...(toolCall.canonical.limit !== undefined && { limit: toolCall.canonical.limit })
          }
        : undefined
    return (
      <>
        <ApprovalSourceMeta
          source={visibleSource}
          toolTitle={inline ? undefined : toolTitle}
          toolName={preview.toolName}
        />
        <PermissionRiskSummary
          effects={getPermissionRiskEffects(toolCall ? toolCall.identity.displayName : preview.toolName, preview.input)}
        />
        <div className="mt-2 overflow-hidden rounded-lg bg-muted/40">
          {toolCall ? (
            <PermissionPreview toolCall={toolCall} configPreview={configPreview} />
          ) : (
            <ToolArgsTable args={preview.input} title={t('message.tools.sections.input')} />
          )}
          {readRange ? (
            <div className="border-t border-border-subtle px-3 py-2">
              <ToolArgsTable args={readRange} />
            </div>
          ) : null}
        </div>
      </>
    )
  }
  const { workRef } = preview
  return (
    <>
      <ApprovalSourceMeta source={visibleSource} />
      <p className="break-words">
        {t(effectKeys[preview.effect], {
          name: preview.workTitle,
          agent: preview.agentLabel ? `${preview.agentName} #${preview.agentLabel}` : preview.agentName,
          revision: preview.revision
        })}
      </p>
      {preview.effect === 'coordinate-project' && preview.revision !== undefined ? (
        <p className="text-xs text-muted-foreground">
          {t('personal_assistant.work.revision', { revision: preview.revision })}
        </p>
      ) : null}
      <p className="text-xs text-muted-foreground">{t(workScopeKeys[preview.scope])}</p>
      {preview.conversationName || preview.conversationLabel ? (
        <p className="flex flex-wrap items-baseline gap-x-2 break-all">
          <span>{preview.conversationName || t('personal_assistant.approval.conversation_untitled')}</span>
          {preview.conversationLabel ? (
            <span className="font-mono text-xs text-muted-foreground">#{preview.conversationLabel}</span>
          ) : null}
        </p>
      ) : null}
      {workRef ? (
        <Button variant="link" size="sm" className="px-0" onClick={() => onPreviewWork(workRef)}>
          {t('personal_assistant.work.details')}
          <span className="font-mono text-muted-foreground">#{workRef.slice(-8)}</span>
        </Button>
      ) : null}
      {preview.workingDirectory ? <p className="font-mono text-xs break-all">{preview.workingDirectory}</p> : null}
      {preview.instructions.length ? (
        <div className="border-l-2 pl-3">
          {preview.instructions.map((text, index) => (
            <p className="whitespace-pre-wrap [overflow-wrap:anywhere]" dir="auto" key={index}>
              {text}
            </p>
          ))}
        </div>
      ) : null}
      {preview.attachments.length ? (
        <ul aria-label={t('personal_assistant.attachments')} className="list-inside list-disc">
          {preview.attachments.map(({ name, position }, index) => (
            <li className="break-all" key={index}>
              {position ? <span className="font-mono text-xs text-muted-foreground">#{position} </span> : null}
              <span>{name}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </>
  )
}

function usePermissionDecision(
  approvalId: string,
  preview: Exclude<PersonalAssistantApprovalPreview, { kind: 'question' }>,
  respond: (approved: boolean) => Promise<boolean>
) {
  const [pending, setPending] = useState(false)
  const decide = async (approved: boolean) => {
    setPending(true)
    if (!(await respond(approved))) setPending(false)
  }
  const canonical = preview.kind === 'tool' ? z.json().safeParse(preview.canonicalTool) : undefined
  const toolCall =
    preview.kind === 'tool' && canonical?.success
      ? projectToolCall({
          type: 'dynamic-tool',
          toolName: preview.toolName,
          toolCallId: approvalId,
          input: preview.input,
          state: 'input-available',
          providerExecuted: true,
          callProviderMetadata: { cherry: { canonicalTool: canonical.data } }
        })
      : null
  const name = preview.kind === 'tool' ? parseFunctionCallToolName(preview.toolName) : undefined
  const configKind = name && getAgentConfigToolKind(name.serverPart, name.toolPart)
  const { data: configPreview, error: configPreviewError } = useSWRImmutable(
    configKind ? ['ai.agent.preview_config_change', approvalId] : null,
    ([, id]) => ipcApi.request('ai.agent.preview_config_change', { approvalId: id })
  )
  const cannotApprove = pending || Boolean(configKind && (!toolCall || configPreviewError || !configPreview?.ok))
  return {
    pending,
    decide,
    toolCall,
    configPreview: configKind ? { data: configPreview, failed: Boolean(configPreviewError) } : null,
    cannotApprove
  }
}

function PermissionDecision({
  approvalId,
  preview,
  source,
  respond,
  onPreviewWork
}: Pick<PreviewProps, 'preview' | 'source' | 'onPreviewWork'> & {
  approvalId: string
  respond: (approved: boolean) => Promise<boolean>
}) {
  const { t } = useTranslation()
  const { pending, decide, toolCall, configPreview, cannotApprove } = usePermissionDecision(
    approvalId,
    preview,
    respond
  )
  return (
    <>
      <ScrollArea
        className="max-h-72"
        viewportProps={{ className: 'overscroll-contain' }}
        contentProps={{ className: 'space-y-2 p-[3px]' }}>
        <Preview
          preview={preview}
          source={source}
          toolCall={toolCall}
          configPreview={configPreview}
          onPreviewWork={onPreviewWork}
        />
      </ScrollArea>
      <div className="mt-3 flex justify-end gap-2">
        <Button type="button" variant="outline" disabled={pending} onClick={() => void decide(false)}>
          {t('agent.toolPermission.button.deny')}
        </Button>
        {preview.kind !== 'preview-unavailable' ? (
          <Button type="button" variant="emphasis" disabled={cannotApprove} onClick={() => void decide(true)}>
            {t('personal_assistant.approval.accept')}
          </Button>
        ) : null}
      </div>
    </>
  )
}

export function InlineProcessApprovalStep({
  approval,
  position,
  respond,
  onPreviewWork
}: {
  approval: PersonalAssistantApproval
  position?: string
  respond: (approved: boolean) => Promise<boolean>
  onPreviewWork?: (workRef: string) => void
}) {
  const { approvalId, preview, source } = approval
  if (preview.kind === 'question') return null
  return (
    <InlineProcessPermissionStep
      approvalId={approvalId}
      preview={preview}
      source={source}
      position={position}
      respond={respond}
      onPreviewWork={onPreviewWork}
    />
  )
}

function InlineProcessPermissionStep({
  approvalId,
  preview,
  source,
  position,
  respond,
  onPreviewWork
}: {
  approvalId: string
  preview: Exclude<PersonalAssistantApprovalPreview, { kind: 'question' }>
  source?: PersonalAssistantApproval['source']
  position?: string
  respond: (approved: boolean) => Promise<boolean>
  onPreviewWork?: (workRef: string) => void
}) {
  const { t } = useTranslation()
  const { pending, decide, toolCall, configPreview, cannotApprove } = usePermissionDecision(
    approvalId,
    preview,
    respond
  )
  const actionLabel =
    preview.kind === 'tool'
      ? toolCall
        ? toolDisplayTitle(toolCall.identity, t)
        : preview.toolName
      : preview.kind === 'shell'
        ? preview.shell
        : undefined
  const baseTitle = t('personal_assistant.approval.title')
  const actionHeading = actionLabel ? `${baseTitle} · ${actionLabel}` : baseTitle

  return (
    <section
      data-ui="personal-assistant.approval"
      data-inline-approval=""
      aria-label={baseTitle}
      className="flex items-start gap-2.5 pt-1 text-[13px]">
      <span className="mt-0.5 flex size-3.5 shrink-0 items-center justify-center">
        <span className="size-2 rounded-full bg-warning" />
      </span>
      <div className="min-w-0 flex-1 space-y-2.5">
        <div className="flex items-center justify-between gap-2 leading-5">
          <span className="font-medium text-foreground">{actionHeading}</span>
          {position ? (
            <span className="shrink-0 whitespace-nowrap text-xs text-muted-foreground tabular-nums" dir="ltr">
              {position}
            </span>
          ) : null}
        </div>
        <div className="space-y-2">
          <Preview
            preview={preview}
            source={source}
            toolCall={toolCall}
            configPreview={configPreview}
            onPreviewWork={onPreviewWork ?? (() => {})}
            inline
          />
        </div>
        <div className="flex items-center justify-end gap-2">
          <Button type="button" variant="outline" size="sm" disabled={pending} onClick={() => void decide(false)}>
            {t('agent.toolPermission.button.deny')}
          </Button>
          {preview.kind !== 'preview-unavailable' ? (
            <Button
              type="button"
              variant="emphasis"
              size="sm"
              disabled={cannotApprove}
              onClick={() => void decide(true)}>
              {t('personal_assistant.approval.accept')}
            </Button>
          ) : null}
        </div>
      </div>
    </section>
  )
}

export function ApprovalCard({
  approval,
  position,
  respond,
  onPreviewWork
}: Pick<PreviewProps, 'onPreviewWork'> & {
  approval: PersonalAssistantApproval
  position?: string
  respond: (approved: boolean, updatedInput?: AskUserQuestionResponse) => Promise<boolean>
}) {
  const { t } = useTranslation()
  const { approvalId, preview, source } = approval
  const [expanded, setExpanded] = useState(true)
  const panelId = useId()
  const question = preview.kind === 'question'
  const title = question ? t('agent.askUserQuestion.title') : t('personal_assistant.approval.title')
  const Icon = question ? MessageCircleQuestionMark : ShieldCheck
  const card = (
    <CollapsibleDecisionCard
      title={title}
      icon={<Icon aria-hidden className="size-4" />}
      badge={
        position ? (
          <span className="shrink-0 whitespace-nowrap px-1 text-xs text-muted-foreground tabular-nums" dir="ltr">
            {position}
          </span>
        ) : null
      }
      expanded={expanded}
      onExpandedChange={setExpanded}
      panelId={panelId}
      bodyClassName={question ? 'px-1 py-1' : undefined}>
      {question ? (
        <>
          {source ? (
            <div className="px-2 pt-1">
              <ApprovalSourceMeta source={source} />
            </div>
          ) : null}
          <AskUserQuestionForm
            embedded
            request={{ approvalId, input: { questions: preview.questions } }}
            onRespond={async ({ approved, updatedInput }) => {
              const delivered = await respond(
                approved,
                approved ? AskUserQuestionResponseSchema.parse(updatedInput) : undefined
              )
              if (delivered) clearAskUserQuestionDraftCache(approvalId)
              return delivered
            }}
          />
        </>
      ) : (
        <PermissionDecision
          approvalId={approvalId}
          preview={preview}
          source={source}
          onPreviewWork={onPreviewWork}
          respond={respond}
        />
      )}
    </CollapsibleDecisionCard>
  )
  return question ? (
    <section data-ui="personal-assistant.question" className="min-w-0 shrink-0" aria-label={title}>
      {card}
    </section>
  ) : (
    <section data-ui="personal-assistant.approval" className="min-w-0 shrink-0" aria-label={title}>
      {card}
    </section>
  )
}

export function usePersonalAssistantApprovals(coordinatorWorkspaceId?: string) {
  const { t } = useTranslation()
  const { data, error, mutate } = useSWR(
    coordinatorWorkspaceId === undefined
      ? 'ai.personal_assistant.approvals.list'
      : ['ai.personal_assistant.approvals.list', coordinatorWorkspaceId],
    () =>
      ipcApi.request(
        'ai.personal_assistant.approvals.list',
        coordinatorWorkspaceId === undefined ? undefined : { coordinatorWorkspaceId }
      ),
    { dedupingInterval: 0, keepPreviousData: false }
  )
  useIpcOn('ai.personal_assistant.approvals.changed', () => void mutate())
  const respond = async (approvalId: string, approved: boolean, updatedInput?: AskUserQuestionResponse) => {
    try {
      const result = await ipcApi.request('ai.personal_assistant.approvals.respond', {
        approvalId,
        approved,
        ...(updatedInput && { updatedInput }),
        ...(coordinatorWorkspaceId !== undefined && { coordinatorWorkspaceId })
      })
      if (!result.ok || (approved && result.approved === false)) {
        toast.error(t('personal_assistant.approval.unavailable'))
        return false
      }
      return true
    } catch {
      toast.error(t('agent.toolPermission.error.sendFailed'))
      return false
    } finally {
      void mutate()
    }
  }
  return { pending: error ? undefined : data, error, retry: mutate, respond }
}
