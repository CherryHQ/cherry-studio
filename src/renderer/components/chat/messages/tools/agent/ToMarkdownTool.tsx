import { useTranslation } from 'react-i18next'

import { getFilePreviewFileName } from '@renderer/utils/filePreview'

import { parseCallToolResult } from '../model/normalizeToolOutput'
import { type ResolvedAgentToolPresentation, TO_MARKDOWN_RUNTIME_TOOL_NAME } from '../shared/agentToolTypes'
import { ClickableFilePath } from '../shared/ClickableFilePath'
import { SkeletonValue } from '../shared/GenericTools'
import ToolHeader from '../ToolHeader'

function readSourcePath(input: unknown): string | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined
  const value = (input as Record<string, unknown>).path
  return typeof value === 'string' && value.trim() ? value : undefined
}

/** The tool answers with a JSON receipt — the converted Markdown stays on disk, out of context. */
function parseReceipt(output: unknown): { path: string; chars: number } | null {
  const result = parseCallToolResult(output, { allowUnwrappedArray: true })
  if (!result || result.isError) return null

  const text = result.content.find((item) => item.type === 'text')?.text
  if (typeof text !== 'string') return null
  try {
    const parsed = JSON.parse(text) as { path?: unknown; chars?: unknown }
    if (typeof parsed.path !== 'string' || typeof parsed.chars !== 'number') return null
    return { path: parsed.path, chars: parsed.chars }
  } catch {
    return null
  }
}

function ToMarkdownHeader({ input }: { input?: unknown }) {
  const sourcePath = readSourcePath(input)

  return (
    <ToolHeader
      toolName={TO_MARKDOWN_RUNTIME_TOOL_NAME}
      args={input}
      hideDescription={Boolean(sourcePath)}
      params={!sourcePath ? <SkeletonValue value={undefined} width="120px" /> : undefined}
      variant="collapse-label"
      showStatus={false}
    />
  )
}

function ToMarkdownTrailing({ chars }: { chars: number }) {
  const { t } = useTranslation()

  return (
    <span className="shrink-0 whitespace-nowrap font-normal text-[13px] text-muted-foreground">
      {t('message.tools.units.char', { count: chars })}
    </span>
  )
}

function ToMarkdownBody({ receiptPath }: { receiptPath: string }) {
  const { t } = useTranslation()

  return (
    <div className="flex min-w-0 items-center gap-1.5 py-1 text-[13px] text-muted-foreground">
      <span className="shrink-0">{t('message.tools.labels.toMarkdownOutput')}</span>
      <ClickableFilePath path={receiptPath} />
    </div>
  )
}

export function ToMarkdownTool({
  input,
  output
}: {
  input?: unknown
  output?: unknown
}): ResolvedAgentToolPresentation {
  const sourcePath = readSourcePath(input)
  const receipt = parseReceipt(output)

  return {
    key: TO_MARKDOWN_RUNTIME_TOOL_NAME,
    header: <ToMarkdownHeader input={input} />,
    headerLink: sourcePath ? (
      <ClickableFilePath path={sourcePath} displayName={getFilePreviewFileName(sourcePath)} />
    ) : undefined,
    headerTrailing: receipt ? <ToMarkdownTrailing chars={receipt.chars} /> : undefined,
    renderBody: receipt ? () => <ToMarkdownBody receiptPath={receipt.path} /> : undefined
  }
}
