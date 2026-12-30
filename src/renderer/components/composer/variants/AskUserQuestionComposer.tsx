import { type TFunction } from 'i18next'
import { Check, ChevronLeft, ChevronRight, CircleHelp, X } from 'lucide-react'
import { type Dispatch, type SetStateAction, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Kbd } from '@cherrystudio/ui'
import { loggerService } from '@logger'
import { parseAskUserQuestionOptionLabel } from '@renderer/components/chat/messages/tools/shared/askUserQuestionOption'
import { AskUserQuestionRecommendedIcon } from '@renderer/components/chat/messages/tools/shared/AskUserQuestionRecommendedIcon'
import type { MessageToolApprovalInput } from '@renderer/components/chat/messages/types'
import { toast } from '@renderer/services/toast'
import { isMac } from '@renderer/utils/platform'
import { cn } from '@renderer/utils/style'
import {
  elicitationChoices,
  elicitationContent,
  elicitationQuestionSlots,
  elicitationValidator
} from '@shared/ai/elicitation'
import type { NativeQuestionReply, InterviewAction } from '@shared/ai/nativeInteraction'

import type { ComposerOverride } from '../ComposerContext'
import type { AskUserQuestionComposerRequest } from './askUserQuestionComposerRequest'
import { readAskUserQuestionDraftCache, writeAskUserQuestionDraftCache } from './askUserQuestionDraftCache'
import { DecisionDock } from './shared/DecisionDock'

export type { AskUserQuestionComposerRequest } from './askUserQuestionComposerRequest'

const logger = loggerService.withContext('AskUserQuestionComposer')

type AskUserQuestionComposerProps = {
  request: AskUserQuestionComposerRequest
  onRespond: (input: MessageToolApprovalInput) => void | Promise<void>
  className?: string
  conversationShortcuts?: boolean
}

type AskUserQuestionComposerOverrideOptions = {
  request: AskUserQuestionComposerRequest
  onRespond: (input: MessageToolApprovalInput) => void | Promise<void>
}

type AnswersByIndex = Record<number, string[]>
type AskUserQuestionList = AskUserQuestionComposerRequest['input']['questions']

function hasAnswerAt(
  questions: AskUserQuestionList,
  selectedAnswers: AnswersByIndex,
  customAnswers: Record<number, string>,
  index: number
) {
  return (
    (selectedAnswers[index] ?? []).length > 0 ||
    (questions[index]?.allowCustomAnswer !== false && !!customAnswers[index]?.trim())
  )
}

function hasAnyAnswer(
  questions: AskUserQuestionList,
  selectedAnswers: AnswersByIndex,
  customAnswers: Record<number, string>
) {
  return questions.some((_, index) => hasAnswerAt(questions, selectedAnswers, customAnswers, index))
}

function buildAnswers(
  questions: AskUserQuestionList,
  selectedAnswers: AnswersByIndex,
  customAnswers: Record<number, string>
) {
  const answers: Record<string, string> = {}

  questions.forEach((question, index) => {
    const values = selectedAnswers[index] ?? []
    const notes = customAnswers[index]?.trim()

    if (values.length > 0) {
      answers[question.id ?? question.question] = values
        .map((value) => question.options.find((option) => (option.id ?? option.label) === value)?.label ?? value)
        .join(', ')
    } else if (notes) {
      // Typed text without a selection is the answer itself; next to a selection
      // it travels as an `annotations` note instead (see buildAnnotations).
      answers[question.id ?? question.question] = notes
    }
  })

  return answers
}

function buildAnnotations(
  questions: AskUserQuestionList,
  selectedAnswers: AnswersByIndex,
  customAnswers: Record<number, string>
) {
  const annotations: Record<string, { notes: string }> = {}

  questions.forEach((question, index) => {
    const notes = customAnswers[index]?.trim()
    if (!notes || (selectedAnswers[index] ?? []).length === 0) return

    // The typed text supplements a selected option, so it goes out as the
    // protocol's per-question `notes` annotation instead of replacing the answer.
    annotations[question.question] = { notes }
  })

  return Object.keys(annotations).length > 0 ? annotations : undefined
}

interface AskUserQuestionComposerDeps {
  request: AskUserQuestionComposerRequest
  onRespond: (input: MessageToolApprovalInput) => void | Promise<void>
  t: TFunction
  form: NonNullable<AskUserQuestionComposerRequest['input']['elicitation']>['schema'] | undefined
  validator: ReturnType<typeof elicitationValidator> | undefined
  questions: AskUserQuestionList
  interviewActions: InterviewAction[] | undefined
  currentIndex: number
  totalQuestions: number
  isLastQuestion: boolean
  currentQuestion: AskUserQuestionList[number] | undefined
  selectedAnswers: AnswersByIndex
  customAnswers: Record<number, string>
  isSubmitting: boolean
  needsInterviewDecision: boolean
  customActionSubmitsAll: boolean
  isActionDisabled: boolean
  setIsSubmitting: Dispatch<SetStateAction<boolean>>
  setInvalidFields: Dispatch<SetStateAction<string[]>>
  setCurrentIndex: Dispatch<SetStateAction<number>>
  setSelectedAnswers: Dispatch<SetStateAction<AnswersByIndex>>
}

function createAskUserQuestionActions(depsRef: { current: AskUserQuestionComposerDeps }) {
  const respond = async (input: MessageToolApprovalInput) => {
    const { onRespond, request, setIsSubmitting, t } = depsRef.current
    setIsSubmitting(true)
    try {
      await onRespond(input)
    } catch (error) {
      logger.error('Failed to send ask-user-question response', error as Error, {
        approvalId: request.approvalId,
        messageId: request.messageId,
        toolCallId: request.toolCallId
      })
      toast.error(t('agent.toolPermission.error.sendFailed'))
      setIsSubmitting(false)
    }
  }

  const submitAnswers = async (answersByIndex: AnswersByIndex = depsRef.current.selectedAnswers) => {
    const { customAnswers, form, isSubmitting, questions, request, setInvalidFields, validator } = depsRef.current
    if ((!form && !hasAnyAnswer(questions, answersByIndex, customAnswers)) || isSubmitting) return
    const content = form ? elicitationContent(form, answersByIndex, customAnswers) : undefined
    const validated = validator?.safeParse(content)
    if (validated && !validated.success) {
      setInvalidFields([
        ...new Set(
          validated.error.issues.map((issue) => {
            const key = String(issue.path[0] ?? '')
            return form?.properties[key]?.title ?? key
          })
        )
      ])
      return
    }
    setInvalidFields([])

    const annotations = buildAnnotations(questions, answersByIndex, customAnswers)
    const nativeReply: NativeQuestionReply | undefined =
      request.input.responseMode === 'native-request'
        ? {
            action: 'submit',
            selections: questions.map((_, index) => ({
              selected: answersByIndex[index] ?? [],
              notes: customAnswers[index]?.trim() || undefined
            }))
          }
        : undefined
    await respond({
      match: request.match,
      approved: true,
      updatedInput: {
        ...request.input,
        answers: buildAnswers(questions, answersByIndex, customAnswers),
        ...nativeReply,
        ...(form && { elicitationContent: content }),
        ...(annotations && { annotations })
      }
    })
  }

  const finishInterview = (action: InterviewAction) => {
    const { customAnswers, interviewActions, isSubmitting, questions, request, selectedAnswers } = depsRef.current
    if (isSubmitting || !interviewActions?.includes(action)) return
    const reply: NativeQuestionReply = {
      action,
      selections: questions.map((_, index) => {
        const labels = selectedAnswers[index] ?? []
        return { selected: labels, ...(!labels.length && customAnswers[index]?.trim() && { freeform: true as const }) }
      })
    }
    return respond({
      match: request.match,
      approved: true,
      updatedInput: { questions, responseMode: request.input.responseMode, interviewActions, ...reply }
    })
  }

  const handleDismiss = async () => {
    const { form, isSubmitting, request } = depsRef.current
    if (isSubmitting) return

    await respond({
      match: request.match,
      approved: false,
      ...(form && { updatedInput: { elicitationAction: 'cancel' } })
    })
  }

  const completeCurrentQuestion = (answersByIndex: AnswersByIndex) => {
    const { isLastQuestion, setCurrentIndex, totalQuestions } = depsRef.current
    if (isLastQuestion) {
      void submitAnswers(answersByIndex)
      return
    }

    setCurrentIndex((index) => Math.min(totalQuestions - 1, index + 1))
  }

  const handleSelectOption = (label: string) => {
    const {
      currentIndex,
      currentQuestion,
      form,
      isSubmitting,
      needsInterviewDecision,
      selectedAnswers,
      setInvalidFields,
      setSelectedAnswers
    } = depsRef.current
    const isMultiSelect = currentQuestion?.multiSelect
    if (!currentQuestion || isSubmitting) return

    const current = selectedAnswers[currentIndex] ?? []
    const nextForCurrent = isMultiSelect
      ? current.includes(label)
        ? current.filter((value) => value !== label)
        : [...current, label]
      : current.includes(label)
        ? []
        : [label]
    const nextSelectedAnswers = { ...selectedAnswers, [currentIndex]: nextForCurrent }

    setInvalidFields([])
    setSelectedAnswers(nextSelectedAnswers)
    if (!form && !isMultiSelect && nextForCurrent.length > 0 && !needsInterviewDecision)
      completeCurrentQuestion(nextSelectedAnswers)
  }

  const handleCustomAction = async () => {
    const { customActionSubmitsAll, isActionDisabled, isLastQuestion, selectedAnswers, setCurrentIndex } =
      depsRef.current
    if (isActionDisabled) return

    if (customActionSubmitsAll) {
      await submitAnswers(selectedAnswers)
      return
    }

    if (isLastQuestion) {
      await handleDismiss()
    } else {
      setCurrentIndex((index) => index + 1)
    }
  }

  return {
    respond,
    submitAnswers,
    finishInterview,
    handleDismiss,
    handleSelectOption,
    handleCustomAction
  }
}

export function createAskUserQuestionComposerOverride({
  request,
  onRespond
}: AskUserQuestionComposerOverrideOptions): ComposerOverride {
  return {
    id: `ask-user-question:${request.approvalId}`,
    priority: 100,
    composerWidth: true,
    render: ({ className }) => (
      <AskUserQuestionComposer request={request} onRespond={onRespond} className={className} conversationShortcuts />
    )
  }
}

export default function AskUserQuestionComposer({
  request,
  onRespond,
  className,
  conversationShortcuts
}: AskUserQuestionComposerProps) {
  const { t } = useTranslation()
  const questions = request.input.questions
  const form = request.input.elicitation?.schema
  const slots = useMemo(() => (form ? elicitationQuestionSlots(form) : []), [form])
  const interviewActions = request.input.responseMode === 'native-request' ? request.input.interviewActions : undefined
  const validator = useMemo(() => (form ? elicitationValidator(form) : undefined), [form])
  const [invalidFields, setInvalidFields] = useState<string[]>([])
  // Answers are restored from the cache so a remount (switching conversations and
  // coming back) does not discard what the user already answered but not submitted.
  const [restoredDraft] = useState(() => {
    const draft = readAskUserQuestionDraftCache(request.approvalId)
    if (!form) return draft
    const selectedAnswers: AnswersByIndex = {}
    const customAnswers: Record<number, string> = {}
    elicitationQuestionSlots(form).forEach(({ field, otherField }, index) => {
      if (field.default != null) {
        if (elicitationChoices(field).length)
          selectedAnswers[index] = Array.isArray(field.default) ? field.default : [String(field.default)]
        else customAnswers[index] = String(field.default)
      }
      if (otherField?.default != null && customAnswers[index] === undefined) {
        customAnswers[index] = String(otherField.default)
      }
    })
    return {
      ...draft,
      selectedAnswers: { ...selectedAnswers, ...draft.selectedAnswers },
      customAnswers: { ...customAnswers, ...draft.customAnswers }
    }
  })
  const [currentIndex, setCurrentIndex] = useState(() =>
    Math.min(Math.max(restoredDraft.currentIndex, 0), Math.max(questions.length - 1, 0))
  )
  const [selectedAnswers, setSelectedAnswers] = useState<AnswersByIndex>(restoredDraft.selectedAnswers)
  const [customAnswers, setCustomAnswers] = useState<Record<number, string>>(restoredDraft.customAnswers)
  const [isSubmitting, setIsSubmitting] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const [panelMaxHeight, setPanelMaxHeight] = useState<number | null>(null)

  useLayoutEffect(() => {
    const stage = rootRef.current?.closest<HTMLElement>('[data-composer-stage]')
    if (!stage) return

    const update = () => {
      const height = stage.clientHeight
      const styles = rootRef.current ? getComputedStyle(rootRef.current) : null
      const chrome = styles
        ? (Number.parseFloat(styles.paddingTop) || 0) + (Number.parseFloat(styles.paddingBottom) || 0)
        : 0
      const available = height - chrome
      setPanelMaxHeight(available > 0 ? available : null)
    }
    update()

    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', update)
      return () => window.removeEventListener('resize', update)
    }

    const observer = new ResizeObserver(update)
    observer.observe(stage)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    writeAskUserQuestionDraftCache(request.approvalId, { selectedAnswers, customAnswers, currentIndex })
  }, [currentIndex, customAnswers, request.approvalId, selectedAnswers])

  const currentQuestion = questions[currentIndex]
  const slot = slots[currentIndex]
  const field = slot?.field
  const choicesOnly =
    currentQuestion?.allowCustomAnswer === false ||
    Boolean(form && (!field || (elicitationChoices(field).length > 0 && !slot?.otherField)))
  const totalQuestions = questions.length
  const isFirstQuestion = currentIndex === 0
  const isLastQuestion = currentIndex === totalQuestions - 1
  const currentCustomAnswer = customAnswers[currentIndex] ?? ''

  const selectedForCurrent = selectedAnswers[currentIndex] ?? []
  const hasAnyAnswerValue = useMemo(
    () => hasAnyAnswer(questions, selectedAnswers, customAnswers),
    [customAnswers, questions, selectedAnswers]
  )
  const needsInterviewDecision = isLastQuestion && !!interviewActions?.length
  const customActionSubmitsAll = isLastQuestion && (form != null || hasAnyAnswerValue || needsInterviewDecision)
  const hasCurrentAnswer = hasAnswerAt(questions, selectedAnswers, customAnswers, currentIndex)
  const isPrimaryAction = hasCurrentAnswer || (isLastQuestion && (form != null || hasAnyAnswerValue))
  const isActionDisabled = isSubmitting || (needsInterviewDecision && !hasAnyAnswerValue)
  const showActionShortcut = !(needsInterviewDecision && !hasAnyAnswerValue)
  const actionLabel =
    customActionSubmitsAll || isPrimaryAction
      ? isLastQuestion
        ? t('agent.askUserQuestion.submit')
        : t('agent.askUserQuestion.next')
      : t('agent.askUserQuestion.skip')

  const [depsRef] = useState<{ current: AskUserQuestionComposerDeps }>(() => ({
    current: {
      request,
      onRespond,
      t,
      form,
      validator,
      questions,
      interviewActions,
      currentIndex,
      totalQuestions,
      isLastQuestion,
      currentQuestion,
      selectedAnswers,
      customAnswers,
      isSubmitting,
      needsInterviewDecision,
      customActionSubmitsAll,
      isActionDisabled,
      setIsSubmitting,
      setInvalidFields,
      setCurrentIndex,
      setSelectedAnswers
    }
  }))
  useLayoutEffect(() => {
    depsRef.current = {
      request,
      onRespond,
      t,
      form,
      validator,
      questions,
      interviewActions,
      currentIndex,
      totalQuestions,
      isLastQuestion,
      currentQuestion,
      selectedAnswers,
      customAnswers,
      isSubmitting,
      needsInterviewDecision,
      customActionSubmitsAll,
      isActionDisabled,
      setIsSubmitting,
      setInvalidFields,
      setCurrentIndex,
      setSelectedAnswers
    }
  }, [
    currentIndex,
    currentQuestion,
    customActionSubmitsAll,
    customAnswers,
    depsRef,
    form,
    interviewActions,
    isActionDisabled,
    isLastQuestion,
    isSubmitting,
    needsInterviewDecision,
    onRespond,
    questions,
    request,
    selectedAnswers,
    t,
    totalQuestions,
    validator
  ])
  const [actions] = useState(() => createAskUserQuestionActions(depsRef))

  if (!currentQuestion) return null

  return (
    <div
      ref={rootRef}
      data-composer-viewport-inset-target=""
      // pointer-events-auto: the composer dock stack is click-through; override
      // composers re-enable interaction on their own root.
      className={cn('pointer-events-auto relative z-2 flex min-w-0 flex-col px-4.5 pt-0 pb-4.5', className)}>
      <DecisionDock
        maxHeight={panelMaxHeight}
        conversationShortcuts={conversationShortcuts}
        onOptionShortcut={(index) => {
          const option = currentQuestion.options[index]
          if (!option || isSubmitting) return false
          actions.handleSelectOption(option.id ?? option.label)
          return true
        }}
        onEnterShortcut={() => {
          if (isActionDisabled) return false
          void actions.handleCustomAction()
          return true
        }}
        title={
          <>
            <CircleHelp size={14} aria-hidden className="shrink-0" />
            <span className="truncate">{currentQuestion.header}</span>
          </>
        }
        navigation={
          <div className="flex shrink-0 items-center gap-0.5 text-muted-foreground">
            {totalQuestions > 1 && (
              <>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className="size-7 shadow-none"
                  aria-label={t('agent.askUserQuestion.previous')}
                  disabled={isFirstQuestion || isSubmitting}
                  onClick={() => setCurrentIndex((index) => Math.max(0, index - 1))}>
                  <ChevronLeft className="size-4" />
                </Button>
                <span className="min-w-11 text-center text-xs">
                  {t('agent.askUserQuestion.progress', { current: currentIndex + 1, total: totalQuestions })}
                </span>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className="size-7 shadow-none"
                  aria-label={isLastQuestion ? t('agent.askUserQuestion.submit') : t('agent.askUserQuestion.next')}
                  disabled={(isLastQuestion && !form && !hasAnyAnswerValue) || isSubmitting}
                  onClick={
                    isLastQuestion
                      ? () => void actions.submitAnswers()
                      : () => setCurrentIndex((index) => Math.min(totalQuestions - 1, index + 1))
                  }>
                  <ChevronRight className="size-4" />
                </Button>
              </>
            )}
          </div>
        }
        close={
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            className="size-7 shadow-none"
            aria-label={t('agent.askUserQuestion.close')}
            disabled={isSubmitting}
            onClick={actions.handleDismiss}>
            <X className="size-4" />
          </Button>
        }
        input={
          choicesOnly
            ? undefined
            : {
                value: currentCustomAnswer,
                disabled: isSubmitting,
                placeholder: t('agent.askUserQuestion.customPlaceholder'),
                'aria-label': t('agent.askUserQuestion.customPlaceholder'),
                onChange: (event) => {
                  const value = event.currentTarget.value
                  setInvalidFields([])
                  setCustomAnswers((prev) => ({ ...prev, [currentIndex]: value }))
                },
                onKeyDown: (event) => {
                  if (
                    event.key !== 'Enter' ||
                    event.shiftKey ||
                    event.ctrlKey ||
                    event.metaKey ||
                    event.altKey ||
                    event.repeat ||
                    event.nativeEvent.isComposing ||
                    event.keyCode === 229 ||
                    isActionDisabled
                  )
                    return
                  event.preventDefault()
                  void actions.handleCustomAction()
                }
              }
        }
        actions={
          <div className="ml-auto flex shrink-0 items-center gap-2">
            {form && (
              <Button
                type="button"
                variant="outline"
                disabled={isSubmitting}
                onClick={() =>
                  void actions.respond({
                    match: request.match,
                    approved: false,
                    updatedInput: { elicitationAction: 'decline' }
                  })
                }>
                {t('agent.toolPermission.button.deny')}
              </Button>
            )}
            <Button
              type="button"
              variant={isPrimaryAction ? 'emphasis' : 'ghost'}
              className={cn(
                'h-8 text-sm font-medium shadow-none',
                isPrimaryAction
                  ? 'rounded-lg px-3'
                  : 'px-2.5 text-muted-foreground hover:bg-transparent hover:text-foreground'
              )}
              loading={customActionSubmitsAll && isSubmitting}
              disabled={isActionDisabled}
              onClick={actions.handleCustomAction}>
              <span>{actionLabel}</span>
              {showActionShortcut && (
                <Kbd
                  aria-hidden="true"
                  className={cn(
                    'shrink-0',
                    isPrimaryAction ? 'bg-current/10 text-current' : 'bg-muted text-muted-foreground'
                  )}>
                  Enter
                </Kbd>
              )}
            </Button>
          </div>
        }>
        {/* oxfmt-ignore */}
        <h2 className="max-h-36 min-w-0 flex-1 overflow-y-auto whitespace-pre-wrap break-words [overflow-wrap:anywhere] font-medium text-foreground text-sm leading-5">
          {currentQuestion.question}
          {form?.required?.includes(currentQuestion.id ?? '') ? ' *' : ''}
        </h2>

        {field?.description && <p className="px-1 pt-1 text-xs text-muted-foreground">{field.description}</p>}
        {invalidFields.length > 0 && (
          <p role="alert" className="px-1 pt-2 text-xs text-error">
            {t('local_agents.elicitation_invalid', { fields: invalidFields.join(', ') })}
          </p>
        )}
        {currentQuestion.options.length > 0 && (
          <div className="mt-2 flex min-w-0 flex-col gap-0.5">
            {currentQuestion.options.map((option, optionIndex) => {
              const isSelected = selectedForCurrent.includes(option.id ?? option.label)
              const rawLabel =
                field?.type === 'boolean'
                  ? t(option.id === 'true' ? 'local_agents.elicitation_yes' : 'local_agents.elicitation_no')
                  : option.label
              const { label: displayLabel, recommended: isRecommended } = parseAskUserQuestionOptionLabel(
                rawLabel,
                option.recommended
              )

              return (
                <Button
                  key={`${option.label}-${optionIndex}`}
                  type="button"
                  variant="ghost"
                  className={cn(
                    'group h-auto min-h-9 w-full max-w-full min-w-0 shrink justify-start gap-3 overflow-hidden rounded-lg px-1 py-1.5 text-left whitespace-normal shadow-none',
                    'hover:bg-muted focus-visible:bg-muted',
                    isSelected && 'bg-muted'
                  )}
                  disabled={isSubmitting}
                  aria-pressed={isSelected}
                  onClick={() => actions.handleSelectOption(option.id ?? option.label)}>
                  <span
                    aria-hidden
                    className={cn(
                      'flex size-4 shrink-0 items-center justify-center border',
                      currentQuestion.multiSelect ? 'rounded' : 'rounded-full',
                      isSelected ? 'border-foreground bg-foreground text-background' : 'border-muted-foreground'
                    )}>
                    {isSelected && <Check className="size-3" />}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block text-sm leading-5 font-medium [overflow-wrap:anywhere] break-words whitespace-pre-wrap text-foreground">
                      {displayLabel}
                      {isRecommended && <AskUserQuestionRecommendedIcon />}
                    </span>
                    {option.description && (
                      <span className="block text-xs leading-4 [overflow-wrap:anywhere] break-words whitespace-pre-wrap text-muted-foreground">
                        {option.description}
                      </span>
                    )}
                  </span>

                  {optionIndex < 9 && (
                    <Kbd aria-hidden className="shrink-0 bg-muted text-muted-foreground">
                      {isMac ? '⌥' : 'Alt+'}
                      {optionIndex + 1}
                    </Kbd>
                  )}
                </Button>
              )
            })}
          </div>
        )}

        {!!interviewActions?.length && (
          <div
            data-testid="ask-user-question-interview-actions"
            className="mt-2 flex min-w-0 flex-wrap items-center justify-end gap-2 border-t border-border-subtle pt-2">
            {interviewActions.map((action) => (
              <Button
                key={action}
                type="button"
                variant="outline"
                size="sm"
                className="max-w-full min-w-0"
                disabled={isSubmitting}
                onClick={() => void actions.finishInterview(action)}>
                {action === 'discuss' ? t('agent.askUserQuestion.discuss') : t('agent.askUserQuestion.skipInterview')}
              </Button>
            ))}
          </div>
        )}
      </DecisionDock>
    </div>
  )
}
