import { ArrowRight, ChevronLeft, ChevronRight, Pencil, X } from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Checkbox, Textarea } from '@cherrystudio/ui'
import { loggerService } from '@logger'
import type { MessageToolApprovalInput } from '@renderer/components/chat/messages/types'
import { toast } from '@renderer/services/toast'
import { cn } from '@renderer/utils/style'
import { elicitationChoices, elicitationContent, elicitationValidator } from '@shared/ai/elicitation'
import type { NativeQuestionReply, InterviewAction } from '@shared/ai/nativeInteraction'

import type { ComposerOverride } from '../ComposerContext'
import type { AskUserQuestionComposerRequest } from './askUserQuestionComposerRequest'
import { readAskUserQuestionDraftCache, writeAskUserQuestionDraftCache } from './askUserQuestionDraftCache'

export type { AskUserQuestionComposerRequest } from './askUserQuestionComposerRequest'

const logger = loggerService.withContext('AskUserQuestionComposer')

type AskUserQuestionComposerProps = {
  request: AskUserQuestionComposerRequest
  onRespond: (input: MessageToolApprovalInput) => void | Promise<void>
  className?: string
}

type QuestionResponse = Omit<MessageToolApprovalInput, 'match'>

type AskUserQuestionFormProps = {
  request: Pick<AskUserQuestionComposerRequest, 'approvalId' | 'input'> &
    Partial<Pick<AskUserQuestionComposerRequest, 'messageId' | 'toolCallId'>>
  /** Return false for a handled rejection that leaves the question open. */
  onRespond: (input: QuestionResponse) => void | Promise<void | boolean>
  className?: string
  embedded?: boolean
}

type AnswersByIndex = Record<number, string[]>

export function createAskUserQuestionComposerOverride({
  request,
  onRespond
}: Omit<AskUserQuestionComposerProps, 'className'>): ComposerOverride {
  return {
    id: `ask-user-question:${request.approvalId}`,
    priority: 100,
    render: ({ className }) => <AskUserQuestionComposer request={request} onRespond={onRespond} className={className} />
  }
}

export default function AskUserQuestionComposer({ request, onRespond, className }: AskUserQuestionComposerProps) {
  return (
    <AskUserQuestionForm
      request={request}
      onRespond={(decision) => onRespond({ match: request.match, ...decision })}
      className={className}
    />
  )
}

export function AskUserQuestionForm({ request, onRespond, className, embedded }: AskUserQuestionFormProps) {
  const { t } = useTranslation()
  const questions = request.input.questions
  const form = request.input.elicitation?.schema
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
    Object.values(form.properties).forEach((field, index) => {
      if (field.default == null) return
      if (elicitationChoices(field).length)
        selectedAnswers[index] = Array.isArray(field.default) ? field.default : [String(field.default)]
      else customAnswers[index] = String(field.default)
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
    if (embedded) return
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
  }, [embedded])

  useEffect(() => {
    writeAskUserQuestionDraftCache(request.approvalId, { selectedAnswers, customAnswers, currentIndex })
  }, [currentIndex, customAnswers, request.approvalId, selectedAnswers])

  const currentQuestion = questions[currentIndex]
  const field = form ? Object.values(form.properties)[currentIndex] : undefined
  const choicesOnly =
    currentQuestion?.allowCustomAnswer === false || Boolean(form && (!field || elicitationChoices(field).length > 0))
  const totalQuestions = questions.length
  const isFirstQuestion = currentIndex === 0
  const isLastQuestion = currentIndex === totalQuestions - 1
  const currentCustomAnswer = customAnswers[currentIndex] ?? ''

  const hasAnswerAt = useCallback(
    (index: number, answersByIndex: AnswersByIndex = selectedAnswers) =>
      (answersByIndex[index] ?? []).length > 0 ||
      (questions[index]?.allowCustomAnswer !== false && !!customAnswers[index]?.trim()),
    [customAnswers, questions, selectedAnswers]
  )

  const hasAnyAnswer = useCallback(
    (answersByIndex: AnswersByIndex = selectedAnswers) =>
      questions.some((_, index) => hasAnswerAt(index, answersByIndex)),
    [hasAnswerAt, questions, selectedAnswers]
  )

  const selectedForCurrent = selectedAnswers[currentIndex] ?? []
  const hasAnyAnswerValue = useMemo(() => hasAnyAnswer(), [hasAnyAnswer])
  const needsInterviewDecision = isLastQuestion && !!interviewActions?.length
  const customActionSubmitsAll = isLastQuestion && (form != null || hasAnyAnswerValue || needsInterviewDecision)
  const hasCurrentAnswer = hasAnswerAt(currentIndex)
  const isPrimaryAction = form != null || hasCurrentAnswer || (isLastQuestion && hasAnyAnswerValue)

  const buildAnswers = useCallback(
    (answersByIndex: AnswersByIndex = selectedAnswers) => {
      const answers: Record<string, string> = {}

      questions.forEach((question, index) => {
        const values = answersByIndex[index] ?? []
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
    },
    [customAnswers, questions, selectedAnswers]
  )

  const buildAnnotations = useCallback(
    (answersByIndex: AnswersByIndex = selectedAnswers) => {
      const annotations: Record<string, { notes: string }> = {}

      questions.forEach((question, index) => {
        const notes = customAnswers[index]?.trim()
        if (!notes || (answersByIndex[index] ?? []).length === 0) return

        // The typed text supplements a selected option, so it goes out as the
        // protocol's per-question `notes` annotation instead of replacing the answer.
        annotations[question.question] = { notes }
      })

      return Object.keys(annotations).length > 0 ? annotations : undefined
    },
    [customAnswers, questions, selectedAnswers]
  )

  const respond = useCallback(
    async (input: QuestionResponse) => {
      setIsSubmitting(true)
      try {
        if ((await onRespond(input)) === false) setIsSubmitting(false)
      } catch (error) {
        logger.error('Failed to send ask-user-question response', error as Error, {
          approvalId: request.approvalId,
          messageId: request.messageId,
          toolCallId: request.toolCallId
        })
        toast.error(t('agent.toolPermission.error.sendFailed'))
        setIsSubmitting(false)
      }
    },
    [onRespond, request.approvalId, request.messageId, request.toolCallId, t]
  )

  const submitAnswers = useCallback(
    async (answersByIndex: AnswersByIndex = selectedAnswers) => {
      if ((!form && !hasAnyAnswer(answersByIndex)) || isSubmitting) return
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

      const annotations = buildAnnotations(answersByIndex)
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
        approved: true,
        updatedInput: {
          ...request.input,
          answers: buildAnswers(answersByIndex),
          ...nativeReply,
          ...(form && { elicitationContent: content }),
          ...(annotations && { annotations })
        }
      })
    },
    [
      form,
      customAnswers,
      validator,
      buildAnnotations,
      buildAnswers,
      questions,
      hasAnyAnswer,
      isSubmitting,
      request.input,
      respond,
      selectedAnswers
    ]
  )

  function finishInterview(action: InterviewAction) {
    if (isSubmitting || !interviewActions?.includes(action)) return
    const reply: NativeQuestionReply = {
      action,
      selections: questions.map((_, index) => {
        const labels = selectedAnswers[index] ?? []
        return { selected: labels, ...(!labels.length && customAnswers[index]?.trim() && { freeform: true as const }) }
      })
    }
    return respond({
      approved: true,
      updatedInput: { questions, responseMode: request.input.responseMode, interviewActions, ...reply }
    })
  }

  const handleDismiss = useCallback(async () => {
    if (isSubmitting) return

    await respond({
      approved: false,
      ...(form && { updatedInput: { elicitationAction: 'cancel' } })
    })
  }, [form, isSubmitting, respond])

  const completeCurrentQuestion = useCallback(
    (answersByIndex: AnswersByIndex) => {
      if (isLastQuestion) {
        void submitAnswers(answersByIndex)
        return
      }

      setCurrentIndex((index) => Math.min(totalQuestions - 1, index + 1))
    },
    [isLastQuestion, submitAnswers, totalQuestions]
  )

  const handleSelectOption = useCallback(
    (label: string) => {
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
    },
    [
      form,
      completeCurrentQuestion,
      currentIndex,
      currentQuestion,
      isSubmitting,
      selectedAnswers,
      needsInterviewDecision
    ]
  )

  const handleCustomAction = useCallback(async () => {
    if (isSubmitting) return

    if (customActionSubmitsAll) {
      await submitAnswers(selectedAnswers)
      return
    }

    if (isLastQuestion) {
      await handleDismiss()
    } else {
      setCurrentIndex((index) => index + 1)
    }
  }, [customActionSubmitsAll, handleDismiss, isLastQuestion, isSubmitting, selectedAnswers, submitAnswers])

  if (!currentQuestion) return null

  return (
    <div
      ref={rootRef}
      data-composer-viewport-inset-target={embedded ? undefined : ''}
      // pointer-events-auto: the composer dock stack is click-through; override
      // composers re-enable interaction on their own root.
      className={cn(
        'flex min-w-0 flex-col',
        !embedded && 'pointer-events-auto relative z-2 px-4.5 pt-0 pb-4.5',
        className
      )}>
      <div
        className={cn(
          'flex min-h-0 min-w-0 flex-col',
          !embedded &&
            'overflow-x-hidden overflow-y-auto overscroll-contain rounded-[17px] border-[0.5px] border-border p-2.5 backdrop-blur'
        )}
        style={
          embedded
            ? undefined
            : {
                backgroundColor: 'color-mix(in srgb, var(--background) 88%, transparent)',
                maxHeight: panelMaxHeight ?? undefined
              }
        }>
        {request.input.elicitation && (
          <div className="min-w-0 px-1 pb-2 text-sm">
            <div className="text-xs text-muted-foreground">{request.input.elicitation.agentName}</div>
            <div className="whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
              {request.input.elicitation.message}
            </div>
          </div>
        )}
        <div className={cn('flex shrink-0 items-center justify-between gap-3 px-1', embedded && 'flex-wrap')}>
          <h2
            className={cn(
              'max-h-36 min-w-0 flex-1 overflow-y-auto whitespace-pre-wrap break-words [overflow-wrap:anywhere] font-semibold text-foreground text-sm leading-5',
              embedded && 'basis-44'
            )}>
            {currentQuestion.question}
            {form?.required?.includes(currentQuestion.id ?? '') ? ' *' : ''}
          </h2>

          <div className="flex shrink-0 items-center gap-0.5 text-muted-foreground">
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
                  ? () => void submitAnswers()
                  : () => setCurrentIndex((index) => Math.min(totalQuestions - 1, index + 1))
              }>
              <ChevronRight className="size-4" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="size-7 shadow-none"
              aria-label={t('agent.askUserQuestion.close')}
              disabled={isSubmitting}
              onClick={handleDismiss}>
              <X className="size-4" />
            </Button>
          </div>
        </div>

        {field?.description && <p className="px-1 pt-1 text-xs text-muted-foreground">{field.description}</p>}
        {invalidFields.length > 0 && (
          <p role="alert" className="px-1 pt-2 text-xs text-error">
            {t('local_agents.elicitation_invalid', { fields: invalidFields.join(', ') })}
          </p>
        )}
        {currentQuestion.options.length > 0 && (
          <div className="mt-2 flex min-h-24 flex-auto flex-col gap-1.5 overflow-y-auto">
            {currentQuestion.options.map((option, optionIndex) => {
              const isSelected = selectedForCurrent.includes(option.id ?? option.label)

              return (
                <Button
                  key={`${option.label}-${optionIndex}`}
                  type="button"
                  variant="ghost"
                  className={cn(
                    'group h-auto min-h-11 w-full min-w-0 max-w-full shrink justify-start gap-3 overflow-hidden whitespace-normal rounded-[12px] px-3 py-2 text-left shadow-none',
                    'hover:bg-muted focus-visible:bg-muted',
                    isSelected && 'bg-muted'
                  )}
                  disabled={isSubmitting}
                  aria-pressed={isSelected}
                  onClick={() => handleSelectOption(option.id ?? option.label)}>
                  <span
                    className={cn(
                      'flex size-8 shrink-0 items-center justify-center rounded-full font-semibold text-sm transition-colors',
                      isSelected
                        ? 'bg-foreground text-background'
                        : 'bg-muted text-muted-foreground group-hover:bg-foreground group-hover:text-background'
                    )}>
                    {optionIndex + 1}
                  </span>

                  <span className="min-w-0 flex-1">
                    <span className="block whitespace-pre-wrap break-words [overflow-wrap:anywhere] font-semibold text-foreground text-sm leading-5">
                      {field?.type === 'boolean'
                        ? t(option.id === 'true' ? 'local_agents.elicitation_yes' : 'local_agents.elicitation_no')
                        : option.label}
                    </span>
                    {option.description && (
                      <span className="block whitespace-pre-wrap break-words [overflow-wrap:anywhere] font-medium text-muted-foreground text-xs leading-4">
                        {option.description}
                      </span>
                    )}
                  </span>

                  {currentQuestion.multiSelect ? (
                    <Checkbox
                      checked={isSelected}
                      size="sm"
                      aria-hidden="true"
                      tabIndex={-1}
                      className="pointer-events-none"
                    />
                  ) : (
                    <ArrowRight
                      className={cn(
                        'size-4 shrink-0 text-muted-foreground transition-opacity',
                        isSelected ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'
                      )}
                    />
                  )}
                </Button>
              )
            })}
          </div>
        )}

        <div className="mt-2 flex min-w-0 shrink-0 items-end gap-2 border-border-subtle border-t pt-2">
          {!choicesOnly && (
            <div className="flex min-w-0 flex-1 items-start gap-2 rounded-[12px] bg-muted/70 px-3 py-2">
              <Pencil className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
              <Textarea.Input
                value={currentCustomAnswer}
                disabled={isSubmitting}
                rows={1}
                placeholder={t('agent.askUserQuestion.customPlaceholder')}
                aria-label={t('agent.askUserQuestion.customPlaceholder')}
                className="max-h-32 min-h-5 resize-none border-transparent bg-transparent p-0 text-sm leading-5 shadow-none focus-visible:border-transparent focus-visible:outline-none"
                onValueChange={(value) => {
                  setInvalidFields([])
                  setCustomAnswers((prev) => ({ ...prev, [currentIndex]: value }))
                }}
                onKeyDown={(event) => {
                  if (form || event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return
                  event.preventDefault()
                  void handleCustomAction()
                }}
              />
            </div>
          )}
          <div className="ml-auto flex shrink-0 items-center gap-2">
            {form && (
              <Button
                type="button"
                variant="outline"
                disabled={isSubmitting}
                onClick={() =>
                  void respond({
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
                'h-9 font-semibold text-sm shadow-none',
                isPrimaryAction
                  ? 'rounded-[12px] px-3.5'
                  : 'px-2.5 text-muted-foreground hover:bg-transparent hover:text-foreground'
              )}
              loading={customActionSubmitsAll && isSubmitting}
              disabled={isSubmitting || (needsInterviewDecision && !hasAnyAnswerValue)}
              onClick={handleCustomAction}>
              {customActionSubmitsAll || isPrimaryAction
                ? isLastQuestion
                  ? t('agent.askUserQuestion.submit')
                  : t('agent.askUserQuestion.next')
                : t('agent.askUserQuestion.skip')}
            </Button>
          </div>
        </div>
        {!!interviewActions?.length && (
          <div
            data-testid="ask-user-question-interview-actions"
            className="mt-2 flex min-w-0 flex-wrap items-center justify-end gap-2 border-border-subtle border-t pt-2">
            {interviewActions.map((action) => (
              <Button
                key={action}
                type="button"
                variant="outline"
                size="sm"
                className="min-w-0 max-w-full"
                disabled={isSubmitting}
                onClick={() => void finishInterview(action)}>
                {action === 'discuss' ? t('agent.askUserQuestion.discuss') : t('agent.askUserQuestion.skipInterview')}
              </Button>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
