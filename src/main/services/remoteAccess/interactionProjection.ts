import { createHash } from 'node:crypto'

import * as z from 'zod'

import {
  isAllowApprovalDecision,
  ToolApprovalOptionSchema,
  type ToolApprovalOption
} from '@cherrystudio/agent-runtime/tools'
import {
  type AgentInteraction,
  type AgentInteractionResponse,
  type AgentInteractionSummary,
  type InteractionAction,
  type InteractionActionLabelKey,
  type InteractionBlock,
  type InteractionField,
  type InteractionFieldValue,
  type InteractionForm,
  type InteractionNotice,
  questionInputSchema
} from '@cherrystudio/remote-protocol/agent'
import { RemoteRpcError } from '@cherrystudio/remote-transport'
import { previewAgentConfigChange } from '@main/ai/agents/agentConfigTool'
import type { DispatchDecision } from '@main/ai/toolApproval/ToolApprovalRegistry'
import { t } from '@main/i18n'
import type { AgentConfigChangePreview } from '@shared/ai/agentConfigToolOutput'
import {
  type ElicitationField,
  ElicitationFormSchema,
  elicitationChoices,
  elicitationValidator
} from '@shared/ai/elicitation'
import { InterviewActionSchema, type NativeQuestionReply } from '@shared/ai/nativeInteraction'
import { getPermissionRiskEffects } from '@shared/ai/permissionRisk'
import { readCherryCallMeta } from '@shared/data/types/uiParts'

import { formatRemoteExternalToolName } from './agentQueries'

type InteractionStatus = AgentInteractionSummary['status']
type Submit = Extract<AgentInteractionResponse, { kind: 'submit' }>

const question = questionInputSchema.shape.questions.element.extend({
  id: z.string().optional(),
  allowCustomAnswer: z.boolean().optional(),
  options: z.array(
    questionInputSchema.shape.questions.element.shape.options.element.extend({ id: z.string().optional() })
  )
})
const questionsSchema = z.looseObject({
  questions: z.array(question).min(1),
  responseMode: z.literal('native-request').optional(),
  interviewActions: z.array(InterviewActionSchema).optional()
})
const elicitationSchema = z.object({
  elicitation: z.object({ schema: ElicitationFormSchema, message: z.string(), agentName: z.string() })
})
const commandPolicySchema = z.object({
  cwd: z.string().optional(),
  reason: z.string(),
  rules: z.array(z.object({ evidence: z.string() }))
})
const toolMetadataSchema = z.object({
  cherry: z.object({ commandPolicy: commandPolicySchema })
})

type Question = z.infer<typeof question>

const actionLabels = {
  allow: () => t('remote.interaction.allow'),
  allow_once: () => t('remote.interaction.allow_once'),
  allow_session: () => t('remote.interaction.allow_session'),
  allow_always: () => t('remote.interaction.allow_always'),
  allow_always_target: (target) => target && t('remote.interaction.allow_always_target', { target }),
  allow_always_host: (host) => host && t('remote.interaction.allow_always_host', { host }),
  deny: () => t('remote.interaction.deny'),
  deny_always: () => t('remote.interaction.deny_always'),
  deny_always_host: (host) => host && t('remote.interaction.deny_always_host', { host }),
  cancel: () => t('remote.interaction.cancel'),
  submit: () => t('remote.interaction.submit'),
  discuss: () => t('remote.interaction.discuss'),
  'skip-interview': () => t('remote.interaction.skip-interview'),
  accept: () => t('remote.interaction.accept'),
  decline: () => t('remote.interaction.decline')
} satisfies Record<InteractionActionLabelKey, (target?: string) => string | undefined>

const riskLabels = {
  destructive: () => t('remote.interaction.risk.destructive'),
  irreversible: () => t('remote.interaction.risk.irreversible'),
  network: () => t('remote.interaction.risk.network')
}
const internalArgs = new Set([
  'localPermissionOptions',
  'availableDecisions',
  'commandPolicy',
  'cherryApprovalExecution',
  'externalTool',
  'localAcpTool',
  'risk'
])

export const inputDigest = (input: unknown): string =>
  createHash('sha256')
    .update(JSON.stringify(input ?? null))
    .digest('hex')

export function computeInteractionDigest(
  interactionId: string,
  status: InteractionStatus,
  rawInput: unknown,
  preview = status === 'pending' ? previewAgentConfigChange(interactionId) : undefined
): string {
  const digest = inputDigest(rawInput)
  return status === 'pending' && preview?.ok ? inputDigest([digest, preview]) : digest
}

function interactionKind(toolName: string | undefined): 'decision' | 'question' {
  return toolName === 'AskUserQuestion' || toolName === 'builtin_AskUserQuestion' ? 'question' : 'decision'
}

export function describeInteraction(
  identity: Pick<AgentInteraction, 'interactionId' | 'revision' | 'executionId' | 'toolCallId' | 'status'>,
  toolName: string | undefined,
  input: unknown,
  commandPolicy?: ReturnType<typeof interactionCommandPolicy>,
  providerMetadata?: unknown
) {
  const preview = identity.status === 'pending' ? previewAgentConfigChange(identity.interactionId) : undefined
  const sanitizedPreview = preview?.ok ? stripUndefined(preview) : undefined
  const form =
    identity.status === 'pending'
      ? projectInteractionForm(toolName, input, preview, commandPolicy, providerMetadata)
      : undefined
  const resolvedToolName = toolName?.slice(0, 1024).toWellFormed()
  const summary: AgentInteractionSummary = {
    ...identity,
    kind: interactionKind(toolName),
    ...(resolvedToolName !== undefined && { toolName: resolvedToolName }),
    summary: (toolName ? formatRemoteExternalToolName(toolName, input, providerMetadata) : t('remote.interaction.tool'))
      .slice(0, 2048)
      .toWellFormed(),
    hasForm: Boolean(form),
    inputDigest: computeInteractionDigest(identity.interactionId, identity.status, input, preview)
  }
  return { summary, form, configPreview: sanitizedPreview }
}

export function interactionCommandPolicy(source: unknown) {
  const { providerMetadata, callProviderMetadata, resultProviderMetadata } = recordOf(source)
  for (const candidate of [providerMetadata, callProviderMetadata, resultProviderMetadata]) {
    const policy = toolMetadataSchema.safeParse(candidate).data?.cherry.commandPolicy
    if (policy) return policy
  }
  return undefined
}

function action(
  id: 'allow' | 'deny' | 'cancel' | 'decline' | 'accept' | 'submit' | 'discuss' | 'skip-interview',
  tone: InteractionAction['tone'],
  submitMode: InteractionAction['submitMode'] = 'always',
  isDismiss?: true
): InteractionAction {
  return { id, label: actionLabels[id](), labelKey: id, tone, submitMode, ...(isDismiss ? { isDismiss } : {}) }
}

function recordOf(input: unknown): Record<string, unknown> {
  return input && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, unknown>) : {}
}

const LegacyPermissionOptionsSchema = z.object({
  localPermissionOptions: z.array(ToolApprovalOptionSchema)
})

function permissionOptions(input: unknown, providerMetadata?: unknown): ToolApprovalOption[] {
  const canonical = readCherryCallMeta({ callProviderMetadata: providerMetadata })?.approval?.options
  if (canonical?.length) return canonical
  return LegacyPermissionOptionsSchema.safeParse(input).data?.localPermissionOptions ?? []
}

function approvalBlocks(input: Record<string, unknown>): InteractionBlock[] {
  const external = recordOf(input.externalTool ?? input.localAcpTool)
  const hasDirectArgs = Object.keys(input).some((key) => !internalArgs.has(key) && input[key] !== undefined)
  const display = hasDirectArgs ? input : { ...external, ...input }
  const blocks: InteractionBlock[] = []
  const entries: [string, unknown][] = []
  for (const [key, value] of Object.entries(display)) {
    if (internalArgs.has(key) || value === undefined) continue
    if (typeof value === 'string' && ['command', 'cmd', 'code', 'plan'].includes(key)) {
      blocks.push({
        kind: 'code',
        text: value,
        ...(key === 'command' || key === 'cmd' ? { language: 'sh' } : {})
      })
    } else {
      entries.push([key, value])
    }
  }
  if (entries.length) {
    if (entries.every(([, value]) => value === null || ['string', 'number', 'boolean'].includes(typeof value))) {
      blocks.push({ kind: 'kv', entries: entries.map(([label, value]) => ({ label, value: String(value) })) })
    } else {
      const args = Object.fromEntries(entries)
      const parsed = z.json().safeParse(args)
      blocks.push(
        parsed.success
          ? { kind: 'json', value: parsed.data }
          : { kind: 'code', language: 'json', text: JSON.stringify(args, null, 2) }
      )
    }
  }
  return blocks
}

function questionIds(questions: Question[]): string[] {
  const ids = questions.map((item) => item.id ?? item.question)
  return new Set(ids).size === ids.length ? ids : questions.map((_, index) => String(index))
}

function elicitationField(id: string, field: ElicitationField, required: boolean): InteractionField {
  const base = {
    id,
    label: field.title ?? id,
    ...(field.description != null && { description: field.description }),
    required
  }
  if (field.type === 'boolean') {
    return { ...base, kind: 'boolean', ...(field.default != null && { defaultValue: field.default }) }
  }
  if (field.type === 'number' || field.type === 'integer') {
    return {
      ...base,
      kind: field.type,
      ...(field.minimum != null && { minimum: field.minimum }),
      ...(field.maximum != null && { maximum: field.maximum }),
      ...(field.default != null && { defaultValue: field.default })
    }
  }
  const options = elicitationChoices(field)
  if (field.type === 'array' || options.length) {
    return {
      ...base,
      kind: 'select',
      multiple: field.type === 'array',
      options: options.map((option) => ({
        value: option.id,
        label: option.label,
        ...('description' in option && typeof option.description === 'string' && { description: option.description })
      })),
      ...(field.default != null && { defaultValue: field.default }),
      ...(field.type === 'array' && {
        ...(field.minItems != null && { minItems: field.minItems }),
        ...(field.maxItems != null && { maxItems: field.maxItems })
      })
    }
  }
  return {
    ...base,
    kind: 'text',
    ...(field.minLength != null && { minLength: field.minLength }),
    ...(field.maxLength != null && { maxLength: field.maxLength }),
    ...(field.pattern != null && { pattern: field.pattern }),
    ...(field.format != null && { format: field.format }),
    ...(field.default != null && { defaultValue: field.default })
  }
}

function stripUndefined<T>(value: T): T {
  const clean = (entry: unknown): unknown => {
    if (Array.isArray(entry)) return entry.map(clean)
    if (!entry || typeof entry !== 'object') return entry
    return Object.fromEntries(
      Object.entries(entry).flatMap(([key, item]) => (item === undefined ? [] : [[key, clean(item)]]))
    )
  }
  return clean(value) as T
}

function configPreviewBlocks(preview: Extract<AgentConfigChangePreview, { ok: true }>): InteractionBlock[] {
  const blocks: InteractionBlock[] = []
  if (preview.resource) {
    const title =
      [preview.resource.emoji, preview.resource.name].filter(Boolean).join(' ').trim() || preview.resource.kind
    const text = [preview.resource.description, ...preview.resource.highlights].filter(Boolean).join('\n')
    blocks.push({ kind: 'text', title, text: text || preview.resource.kind })
  }
  if (preview.summary?.length) {
    blocks.push({ kind: 'text', text: preview.summary.join('\n') })
  }
  if (preview.details?.length) {
    blocks.push({
      kind: 'kv',
      entries: preview.details.map((detail) => ({ label: detail.field, value: `${detail.from} → ${detail.to}` }))
    })
  }
  return blocks.length ? blocks : [{ kind: 'json', value: z.json().parse(stripUndefined(preview)) }]
}

export function projectInteractionForm(
  toolName: string | undefined,
  rawInput: unknown,
  configPreview?: AgentConfigChangePreview,
  commandPolicy?: ReturnType<typeof interactionCommandPolicy>,
  providerMetadata?: unknown
): InteractionForm | undefined {
  if (!toolName) return undefined
  if (interactionKind(toolName) === 'question') {
    const elicitation = elicitationSchema.safeParse(rawInput).data?.elicitation
    if (elicitation) {
      const { schema, message, agentName } = elicitation
      const required = new Set(schema.required)
      return {
        version: 1,
        formType: 'elicitation',
        title: schema.title ?? message,
        subtitle: schema.title ? message : agentName,
        ...(schema.description ? { blocks: [{ kind: 'text', text: schema.description }] } : {}),
        fields: Object.entries(schema.properties).map(([id, field]) => elicitationField(id, field, required.has(id))),
        dismissActionId: 'cancel',
        actions: [
          action('cancel', 'secondary', 'always', true),
          action('decline', 'destructive'),
          action('accept', 'primary', 'validate-required')
        ]
      }
    }
    if (Object.hasOwn(recordOf(rawInput), 'elicitation')) return undefined

    const input = questionsSchema.safeParse(rawInput).data
    if (!input) return undefined
    const native = input.responseMode === 'native-request'
    const ids = questionIds(input.questions)
    const fields = input.questions.map<InteractionField>((item, index) => ({
      id: ids[index],
      label: item.question,
      kind: 'select',
      required: true,
      multiple: item.multiSelect ?? false,
      options: item.options.map((option) => ({
        value: option.id ?? option.label,
        label: option.label,
        ...(option.description !== undefined && { description: option.description })
      })),
      ...(item.allowCustomAnswer !== false && { customText: { mode: 'note' } })
    }))
    const stepper = fields.length > 1
    const subtitle = !stepper ? input.questions[0]?.header || undefined : undefined
    return {
      version: 1,
      formType: native ? 'native-question' : 'question',
      title: t('remote.interaction.question'),
      ...(subtitle && { subtitle }),
      presentation: stepper ? 'stepper' : 'sheet',
      ...(stepper && {
        steps: fields.map(({ id }, index) => ({
          id,
          ...(input.questions[index].header !== undefined && { title: input.questions[index].header }),
          fieldIds: [id]
        }))
      }),
      fields,
      dismissActionId: 'cancel',
      actions: [
        action('cancel', 'secondary', 'always', true),
        ...[...new Set(native ? input.interviewActions : [])].map((id) => action(id, 'secondary')),
        action('submit', 'primary', 'validate-required')
      ]
    }
  }

  const input = recordOf(rawInput)
  const options = permissionOptions(input, providerMetadata)
  if (Object.hasOwn(input, 'localPermissionOptions') && !options.length) return undefined
  const notices: InteractionNotice[] = []
  const policy = commandPolicy ?? commandPolicySchema.safeParse(input.commandPolicy).data
  if (policy) {
    const text = [policy.reason, policy.cwd, ...policy.rules.map((rule) => rule.evidence)].filter(Boolean).join('\n')
    notices.push({ tone: 'warning', text })
  } else if (typeof input.commandPolicy === 'string') {
    notices.push({ tone: 'warning', text: input.commandPolicy })
  }
  if (typeof input.risk === 'string' && input.risk.trim()) notices.push({ tone: 'warning', text: input.risk })
  for (const risk of getPermissionRiskEffects(toolName, input)) {
    notices.push({ tone: risk === 'network' ? 'warning' : 'danger', text: riskLabels[risk]() })
  }
  for (const option of options) {
    if (option.warning) notices.push({ tone: 'warning', text: option.warning, actionId: option.optionId })
    if (option.persistent) {
      notices.push({ tone: 'info', text: t('remote.interaction.persistent'), actionId: option.optionId })
    }
  }

  const primary =
    options.find((option) => option.decision === 'accept') ??
    options.find((option) => option.decision === 'acceptForSession') ??
    options.find((option) => isAllowApprovalDecision(option.decision))
  const dismissActionId = options.length ? options.find((option) => option.decision === 'cancel')?.optionId : 'deny'
  return {
    version: 1,
    formType: configPreview?.ok ? 'config-change' : options.length ? 'local-permission' : 'tool-approval',
    title: formatRemoteExternalToolName(toolName, rawInput, providerMetadata),
    blocks: configPreview?.ok ? configPreviewBlocks(configPreview) : approvalBlocks(input),
    ...(notices.length > 0 && { notices }),
    fields: [
      {
        id: 'reason',
        kind: 'text',
        label: t('remote.interaction.reason'),
        collapsible: true,
        multiline: true,
        maxLength: 4096
      }
    ],
    ...(dismissActionId !== undefined && { dismissActionId }),
    actions: options.length
      ? options.map((option) => {
          const label = option.label && actionLabels[option.label](option.labelTarget)
          const labelParams = option.labelTarget
            ? { [option.label?.endsWith('_host') ? 'host' : 'target']: option.labelTarget }
            : undefined
          return {
            id: option.optionId,
            label: label || option.name,
            ...(label && option.label ? { labelKey: option.label } : {}),
            ...(labelParams !== undefined && { labelParams }),
            tone:
              option === primary
                ? 'primary'
                : isAllowApprovalDecision(option.decision) || option.decision === 'cancel'
                  ? 'secondary'
                  : 'destructive',
            submitMode: 'always',
            ...(option.optionId === dismissActionId && { isDismiss: true })
          }
        })
      : [action('deny', 'destructive', 'always', true), action('allow', 'primary')]
  }
}

function denial(reason?: string): DispatchDecision {
  return { approved: false, ...(reason !== undefined && { reason, reasonSource: 'user' as const }) }
}

function invalidField(id: string): never {
  throw new RemoteRpcError('CONFLICT', 'Invalid or missing interaction field value', { fieldId: id })
}

function selection(
  field: Extract<InteractionField, { kind: 'select' }>,
  value?: InteractionFieldValue,
  required = false
) {
  const selected =
    typeof value === 'string'
      ? [value]
      : Array.isArray(value)
        ? value
        : value && typeof value === 'object'
          ? value.selected
          : []
  const text = value && typeof value === 'object' && !Array.isArray(value) ? value.text?.trim() || undefined : undefined
  if (
    typeof value === 'boolean' ||
    typeof value === 'number' ||
    (text && !field.customText) ||
    (!field.multiple && selected.length > 1) ||
    new Set(selected).size !== selected.length ||
    selected.some((item) => !field.options.some((option) => option.value === item)) ||
    (required && !selected.length && !text)
  ) {
    invalidField(field.id)
  }
  return { selected, text }
}

export function resolveInteractionSubmission(
  form: InteractionForm | undefined,
  rawInput: unknown,
  { actionId, values = {} }: Submit
): DispatchDecision {
  const chosen = form?.actions.find((action) => action.id === actionId)
  if (!form || !chosen) throw new RemoteRpcError('CONFLICT', 'Unknown interaction action')
  const { fields = [] } = form
  for (const id of Object.keys(values)) {
    if (!fields.some((field) => field.id === id)) invalidField(id)
  }

  if (form.formType === 'elicitation') {
    if (actionId !== 'accept') return { approved: false, updatedInput: { elicitationAction: actionId } }
    const elicitation = elicitationSchema.parse(rawInput).elicitation
    const validated = elicitationValidator(elicitation.schema).safeParse(values)
    if (!validated.success) invalidField(String(validated.error.issues[0].path[0] ?? ''))
    const answers = Object.fromEntries(
      Object.entries(validated.data as Record<string, unknown>).map(([id, value]) => {
        const field = elicitation.schema.properties[id]
        const choices = field ? elicitationChoices(field) : []
        const labelOf = (choiceId: string) => choices.find((choice) => choice.id === choiceId)?.label ?? choiceId
        const text = Array.isArray(value)
          ? value.map((item) => labelOf(String(item))).join(', ')
          : typeof value === 'string' && choices.length
            ? labelOf(value)
            : String(value)
        return [id, text]
      })
    )
    return {
      approved: true,
      updatedInput: { elicitationAction: 'accept', elicitationContent: validated.data, answers }
    }
  }

  if (form.formType === 'question' || form.formType === 'native-question') {
    if (chosen.isDismiss) return { approved: false }
    const input = questionsSchema.parse(rawInput)
    const selected = fields.map((field) => {
      if (field.kind !== 'select') return invalidField(field.id)
      return selection(
        field,
        Object.hasOwn(values, field.id) ? values[field.id] : undefined,
        chosen.submitMode === 'validate-required' && field.required
      )
    })
    if (actionId !== 'submit') {
      const reply: NativeQuestionReply = {
        action: InterviewActionSchema.parse(actionId),
        selections: selected.map(({ selected, text }) => ({
          selected,
          ...(!selected.length && text && { freeform: true as const })
        }))
      }
      return { approved: true, updatedInput: { ...input, ...reply } }
    }
    const answers = Object.fromEntries(
      selected.map(({ selected, text }, index) => {
        const { id, question, options } = input.questions[index]
        const labels = selected.map(
          (value) => options.find((option) => (option.id ?? option.label) === value)?.label ?? value
        )
        return [id ?? question, labels.length ? labels.join(', ') : text]
      })
    )
    const annotations = Object.fromEntries(
      selected.flatMap(({ selected, text }, index) =>
        selected.length && text ? [[input.questions[index].question, { notes: text }]] : []
      )
    )
    const reply: NativeQuestionReply | undefined =
      input.responseMode === 'native-request'
        ? {
            action: 'submit',
            selections: selected.map(({ selected, text }) => ({ selected, ...(text && { notes: text }) }))
          }
        : undefined
    return {
      approved: true,
      updatedInput: { ...input, answers, ...reply, ...(Object.keys(annotations).length && { annotations }) }
    }
  }

  const option = permissionOptions(rawInput).find(({ optionId }) => optionId === actionId)
  const approved = option
    ? isAllowApprovalDecision(option.decision)
    : form.formType === 'local-permission'
      ? !chosen.isDismiss && chosen.tone !== 'destructive'
      : actionId === 'allow'
  const reason = Object.hasOwn(values, 'reason') ? values.reason : undefined
  if (reason !== undefined && (typeof reason !== 'string' || reason.length > 4096)) invalidField('reason')
  const selectedOptionId = option?.optionId ?? (form.formType === 'local-permission' ? chosen.id : undefined)
  return {
    ...(approved ? { approved } : denial(typeof reason === 'string' ? reason.trim() || undefined : undefined)),
    ...(selectedOptionId !== undefined && { updatedInput: { localPermissionOption: selectedOptionId } })
  }
}

export function resolveLegacyInteractionResponse(
  kind: AgentInteractionSummary['kind'],
  rawInput: unknown,
  response: Exclude<AgentInteractionResponse, Submit>
): DispatchDecision {
  if (response.kind === 'deny') return denial(response.reason)
  if (kind !== 'question') {
    if (response.kind === 'approve') return { approved: true }
    throw new RemoteRpcError('CONFLICT', 'Interaction does not accept answers')
  }
  if (response.kind === 'approve') throw new RemoteRpcError('CONFLICT', 'Question requires answers')

  const input = questionInputSchema.safeParse(rawInput)
  if (
    !input.success ||
    Object.keys(response.answers).length !== input.data.questions.length ||
    input.data.questions.some(
      (question) => !Object.hasOwn(response.answers, question.question) || !response.answers[question.question].trim()
    )
  ) {
    throw new RemoteRpcError('CONFLICT', 'Every question requires an answer')
  }
  const native = questionsSchema.safeParse(rawInput).data
  const reply: NativeQuestionReply | undefined =
    native?.responseMode === 'native-request'
      ? {
          action: 'submit',
          selections: native.questions.map((question) => {
            const answer = response.answers[question.question]
            const exact = question.options.find(({ label }) => label === answer)
            if (exact) return { selected: [exact.id ?? exact.label] }
            const options = question.multiSelect
              ? answer.split(', ').map((value) => question.options.find(({ label }) => label === value))
              : []
            if (options.length && options.every((option) => option !== undefined))
              return { selected: options.map(({ id, label }) => id ?? label) }
            return { selected: [], notes: answer.trim() }
          })
        }
      : undefined
  return { approved: true, updatedInput: { ...input.data, answers: response.answers, ...reply } }
}
