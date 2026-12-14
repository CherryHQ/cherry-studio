import { Spinner } from '@cherrystudio/ui'
import i18n from '@renderer/i18n/resolver'
import { kbSearchInputSchema, type KbSearchOutputItem, kbSearchOutputSchema } from '@shared/ai/builtinTools'

import { ToolRowFrame } from '../frame/ToolRowFrame'
import { getToolCallRawOutput, isToolCallError, type ToolCallView } from '../model/toolCallView'
import { useToolCallPreview } from '../useToolCallPreview'

function MessageKnowledgeSearchToolLabel({ view }: { view: ToolCallView }) {
  const inputParse = kbSearchInputSchema.safeParse(view.input)
  const outputParse = kbSearchOutputSchema.safeParse(getToolCallRawOutput(view))
  const query = inputParse.success ? inputParse.data.query : ''
  const resultCount = outputParse.success ? outputParse.data.length : 0

  if (isToolCallError(view)) {
    return (
      <span className="flex min-w-0 flex-1 items-center justify-between gap-3 py-0.5 text-[13px] text-muted-foreground leading-5">
        <span className="min-w-0 truncate">{query}</span>
        <span className="shrink-0 text-danger">{i18n.t('message.tools.error')}</span>
      </span>
    )
  }

  return view.execution.phase !== 'done' ? (
    <Spinner
      text={
        <span className="flex min-w-0 items-center gap-1 py-0.5 text-[13px] leading-5">
          {i18n.t('message.searching')}
          <span className="min-w-0 truncate">{query}</span>
        </span>
      }
    />
  ) : (
    <span className="flex items-center gap-1.5 py-0.5 text-[13px] leading-5 text-muted-foreground transition-colors duration-150 group-hover/tool:text-foreground">
      {i18n.t('message.websearch.fetch_complete', { count: resultCount })}
    </span>
  )
}

export function MessageKnowledgeSearchToolTitle({ view: originalView }: { view: ToolCallView }) {
  const { view } = useToolCallPreview(originalView)
  const outputParse = kbSearchOutputSchema.safeParse(getToolCallRawOutput(view))
  const hasResults = view.execution.phase === 'done' && outputParse.success && outputParse.data.length > 0
  const label = <MessageKnowledgeSearchToolLabel view={view} />

  if (!hasResults) return label

  return (
    <div className="group/tool my-px first:mt-0 first:pt-0">
      <ToolRowFrame
        phase={view.execution.phase}
        variant="light"
        chevron="none"
        className="message-tools-container border-none"
        contentTestId={`collapse-content-${view.id}`}
        header={label}
        renderBody={() => <MessageKnowledgeSearchToolBody view={view} />}
      />
    </div>
  )
}

export function MessageKnowledgeSearchToolBody({ view }: { view: ToolCallView }) {
  const outputParse = kbSearchOutputSchema.safeParse(getToolCallRawOutput(view))
  if (view.execution.phase !== 'done' || !outputParse.success) return null

  return (
    <ul className="flex flex-col gap-1 p-0 text-[13px] leading-5 [&>li]:m-0 [&>li]:min-w-0 [&>li]:p-0">
      {outputParse.data.map((result: KbSearchOutputItem) => (
        <li key={result.id} className="flex min-w-0 gap-2">
          <span className="shrink-0 text-foreground-tertiary">{result.id}</span>
          <span className="min-w-0 truncate">{result.content}</span>
        </li>
      ))}
    </ul>
  )
}
