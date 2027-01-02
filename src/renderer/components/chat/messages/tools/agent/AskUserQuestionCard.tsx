import { CheckCircle2, ChevronLeft, ChevronRight, HelpCircle } from 'lucide-react'
import { Fragment, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Badge, Button } from '@cherrystudio/ui'
import { loggerService } from '@logger'

import { ToolRowFrame } from '../frame/ToolRowFrame'
import { getToolCallRawOutput, type ToolCallView } from '../model/toolCallView'
import {
  AskUserQuestionAnswerSchema,
  type AskUserQuestionItem,
  parseAskUserQuestionToolInput,
  parseAskUserQuestionToolOutput
} from '../shared/agentToolTypes'
import { matchAskUserQuestionAnswerOptions, parseAskUserQuestionOptionLabel } from '../shared/askUserQuestionOption'
import { AskUserQuestionRecommendedIcon } from '../shared/AskUserQuestionRecommendedIcon'
import { SkeletonValue } from '../shared/GenericTools'
import { useAskUserQuestionOptimisticInput } from './AskUserQuestionOptimisticContext'

const logger = loggerService.withContext('AskUserQuestionCard')

// ==================== Sub Components ====================

interface NavigationProps {
  isFirst: boolean
  isLast: boolean
  onPrevious: () => void
  onNext: () => void
}

function Navigation({ isFirst, isLast, onPrevious, onNext }: NavigationProps) {
  const { t } = useTranslation()
  return (
    <div className="border-default-200 flex items-center justify-between border-t pt-3">
      <Button variant="outline" disabled={isFirst} onClick={onPrevious} className="flex items-center">
        <ChevronLeft size={16} />
        {t('agent.askUserQuestion.previous')}
      </Button>
      <Button variant="outline" disabled={isLast} onClick={onNext} className="flex items-center">
        {t('agent.askUserQuestion.next')}
        <ChevronRight size={16} />
      </Button>
    </div>
  )
}

// ==================== Completed Mode Content ====================

interface CompletedContentProps {
  question: AskUserQuestionItem
  answer?: string
}

function CompletedContent({ question, answer }: CompletedContentProps) {
  const { t } = useTranslation()
  const matchedOptions = answer ? matchAskUserQuestionAnswerOptions(answer, question.options) : undefined

  return (
    <div className="space-y-2">
      <div className="flex min-w-0 items-center gap-2">
        <Badge variant={answer ? 'secondary' : 'outline'} className="m-0">
          <SkeletonValue value={question?.header} width="60px" />
        </Badge>
        <div className="text-default-700 min-w-0 flex-1 text-sm">
          <SkeletonValue value={question?.question} width="100%" />
        </div>
      </div>
      {answer && (
        <div className="flex items-center gap-2 rounded-lg border border-success-border bg-success-subtle p-2">
          <CheckCircle2 className="h-4 w-4 shrink-0 text-success" aria-hidden="true" />
          <span className="shrink-0 text-xs text-foreground">{t('agent.askUserQuestion.answered')}</span>
          <span className="min-w-0 flex-1 text-sm break-words text-success-subtle-foreground">
            {matchedOptions
              ? matchedOptions.map((option, index) => {
                  const parsed = parseAskUserQuestionOptionLabel(option.label, option.recommended)
                  return (
                    <Fragment key={`${option.id ?? option.label}-${index}`}>
                      {index > 0 && ', '}
                      {parsed.label}
                      {parsed.recommended && <AskUserQuestionRecommendedIcon />}
                    </Fragment>
                  )
                })
              : answer}
          </span>
        </div>
      )}
    </div>
  )
}

// ==================== Main Component ====================
export function AskUserQuestionCard({ view }: { view: ToolCallView }) {
  const { t } = useTranslation()
  const toolCallId = view.identity.toolCallId
  const rawOutput = getToolCallRawOutput(view)
  const optimisticInput = useAskUserQuestionOptimisticInput(toolCallId)

  // Completed runtimes can retain the original input and save answers only in output.
  const { questions, answers, interviewAction } = useMemo(() => {
    const parsedInput = parseAskUserQuestionToolInput(view.input)
    const parsedOutput = parseAskUserQuestionToolOutput(rawOutput)
    const parsedOptimisticInput = parseAskUserQuestionToolInput(optimisticInput)
    const fallbackResponseAnswers =
      !parsedOutput && rawOutput && typeof rawOutput === 'object' && !Array.isArray(rawOutput) && 'answers' in rawOutput
        ? AskUserQuestionAnswerSchema.safeParse((rawOutput as Record<string, unknown>).answers).data
        : undefined
    const questions = parsedInput?.questions ?? parsedOptimisticInput?.questions ?? parsedOutput?.questions ?? []
    const answers = {
      ...fallbackResponseAnswers,
      ...parsedOutput?.answers,
      ...parsedInput?.answers,
      ...parsedOptimisticInput?.answers
    }

    if (!questions.length) {
      logger.debug('AskUserQuestion: no questions parsed', {
        phase: view.execution.phase,
        hasArguments: !!view.input,
        hasResponse: !!rawOutput
      })
    }
    return { questions, answers, interviewAction: parsedOutput?.interviewAction }
  }, [optimisticInput, rawOutput, view.execution.phase, view.input])

  const [currentIndex, setCurrentIndex] = useState(0)
  const currentQuestion = questions[currentIndex]
  const totalQuestions = questions.length
  const isFirstQuestion = currentIndex === 0
  const isLastQuestion = currentIndex === totalQuestions - 1
  const answeredCount = Object.keys(answers).length
  // The composer owns unanswered live questions; terminal snapshots remain valid history records.
  const isTransientWithoutAnswer =
    answeredCount === 0 &&
    (view.execution.phase === 'awaiting-approval' ||
      view.execution.phase === 'running' ||
      view.execution.phase === 'streaming-input')

  if (!currentQuestion || isTransientWithoutAnswer) return null

  const trailing = interviewAction ? (
    <span>
      {interviewAction === 'discuss' ? t('agent.askUserQuestion.discuss') : t('agent.askUserQuestion.skipInterview')}
    </span>
  ) : answeredCount > 0 ? (
    <span className="rounded-full bg-muted px-1.5 py-0.5 text-xs leading-4 text-foreground-tertiary">
      {answeredCount} {t('agent.askUserQuestion.answered')}
    </span>
  ) : undefined

  return (
    <ToolRowFrame
      phase={view.execution.phase}
      variant="agent"
      chevron="none"
      isStreaming={view.execution.phase === 'streaming-input'}
      disclosureKey={toolCallId ? `agent-tool:${toolCallId}` : undefined}
      contentTestId={`collapse-content-${toolCallId || 'ask-user-question'}`}
      bodyClassName="mt-1.5 max-h-[min(32rem,60dvh)] overflow-auto rounded-xl bg-muted px-4 py-3 text-[13px] leading-5 text-muted-foreground"
      header={
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <span className="tool-icon flex h-4 w-4 shrink-0 items-center justify-center text-foreground-tertiary">
              <HelpCircle className="h-4 w-4" />
            </span>
            <span className="text-muted-foreground">{t('agent.askUserQuestion.title')}</span>
          </div>
          {trailing && <div className="shrink-0 empty:hidden">{trailing}</div>}
        </div>
      }
      renderBody={() => (
        <div className="flex flex-col gap-3">
          <CompletedContent
            question={currentQuestion}
            answer={answers[currentQuestion.id ?? currentQuestion.question]}
          />

          {totalQuestions > 1 && (
            <Navigation
              isFirst={isFirstQuestion}
              isLast={isLastQuestion}
              onPrevious={() => setCurrentIndex((prev) => Math.max(0, prev - 1))}
              onNext={() => setCurrentIndex((prev) => Math.min(totalQuestions - 1, prev + 1))}
            />
          )}
        </div>
      )}
    />
  )
}

export default AskUserQuestionCard
