import { CallToolResultSchema } from '@modelcontextprotocol/core'
import { useTranslation } from 'react-i18next'

import type { ResolvedAgentToolPresentation } from '../shared/agentToolTypes'
import { ToolArgsTable } from '../shared/ArgsTable'
import { ToolResultLinkList } from '../shared/ToolResultLinkList'
import { getToolResultLinks, type ToolResultLinkData } from '../shared/toolResultLinks'
import ToolHeader from '../ToolHeader'

interface UnknownToolProps {
  toolName: string
  input?: unknown
  output?: unknown
}

function extractStructuredLinks(output: unknown): ToolResultLinkData[] {
  if (Array.isArray(output)) return output.flatMap(extractStructuredLinks)
  if (!output || typeof output !== 'object') return []
  const links =
    'url' in output && typeof output.url === 'string'
      ? (getToolResultLinks({ type: 'text', text: output.url }) ?? [])
      : []
  const name = 'title' in output && typeof output.title === 'string' ? output.title.trim() || undefined : undefined
  return [...links.map((link) => ({ ...link, name })), ...Object.values(output).flatMap(extractStructuredLinks)]
}

const getToolDisplayName = (name: string) => {
  if (name.startsWith('mcp__')) {
    const parts = name.substring(5).split('__')
    if (parts.length >= 2) {
      return `${parts[0]}:${parts.slice(1).join(':')}`
    }
  }
  return name
}

const normalizeArgs = (value: unknown): Record<string, unknown> | unknown[] | null => {
  if (value === undefined || value === null) return null
  if (typeof value === 'object') return value as Record<string, unknown> | unknown[]
  return { value }
}

/**
 * Extract text preview and inline images from an MCP CallToolResult.
 */
function extractMcpContent(
  output: unknown
): { text: string | null; images: Array<{ data: string; mimeType: string }>; links: ToolResultLinkData[] } | null {
  if (!output || typeof output !== 'object' || !('content' in output)) return null
  const result = CallToolResultSchema.safeParse(output)
  if (!result.success) return null

  const textParts: string[] = []
  const images: Array<{ data: string; mimeType: string }> = []
  const links: ToolResultLinkData[] = []
  for (const item of result.data.content) {
    if (item.type === 'text' && item.text) {
      const textLinks = getToolResultLinks(item)
      if (textLinks) {
        for (const link of textLinks) links.push(link)
      } else textParts.push(item.text)
    } else if (item.type === 'image' && item.data) {
      images.push({ data: item.data, mimeType: item.mimeType ?? 'image/png' })
    } else if (item.type === 'resource_link') {
      const resourceLinks = getToolResultLinks(item)
      if (resourceLinks) links.push(...resourceLinks)
      else textParts.push(item.uri)
    }
  }
  return { text: textParts.length > 0 ? textParts.join('\n\n') : null, images, links }
}

function UnknownToolHeader({ toolName }: { toolName: string }) {
  const { t } = useTranslation()
  const isMcpTool = toolName.startsWith('mcp__')
  const displayName = getToolDisplayName(toolName)
  const description = isMcpTool ? t('message.tools.labels.mcpServerTool') : t('message.tools.labels.tool')
  const displayLabel = isMcpTool ? `${description} ${displayName}` : undefined

  return (
    <ToolHeader
      label={displayLabel}
      toolName={displayName}
      params={isMcpTool ? undefined : description}
      variant="collapse-label"
      showStatus={false}
    />
  )
}

function UnknownToolBody({ input, output }: { input?: unknown; output?: unknown }) {
  const { t } = useTranslation()
  const normalizedInput = normalizeArgs(input)
  const mcpContent = extractMcpContent(output)
  const mcpImages = mcpContent?.images ?? []
  const resultLinks =
    mcpContent?.links ??
    (typeof output === 'string' || Array.isArray(output)
      ? getToolResultLinks({ type: 'text', text: typeof output === 'string' ? output : JSON.stringify(output) })
      : null)
  const links = resultLinks ?? extractStructuredLinks(output)
  const normalizedOutput = mcpContent
    ? mcpContent.text !== null
      ? { value: mcpContent.text }
      : null
    : resultLinks
      ? null
      : normalizeArgs(output)

  return (
    <div className="space-y-1">
      {normalizedInput && <ToolArgsTable args={normalizedInput} title={t('message.tools.sections.input')} />}
      {normalizedOutput && <ToolArgsTable args={normalizedOutput} title={t('message.tools.sections.output')} />}
      {links && <ToolResultLinkList links={links} />}
      {mcpImages.map((img, idx) => (
        <img
          key={idx}
          src={`data:${img.mimeType};base64,${img.data}`}
          alt={t('message.tools.sections.output')}
          className="mt-2 max-w-[300px] rounded"
        />
      ))}
      {!normalizedInput && !normalizedOutput && mcpImages.length === 0 && !links?.length && (
        <div className="text-foreground-500 p-3 text-xs">{t('message.tools.noData')}</div>
      )}
    </div>
  )
}

/** Fallback presenter for unknown tool types using shared ArgsTable. */
export function UnknownToolRenderer({ toolName, input, output }: UnknownToolProps): ResolvedAgentToolPresentation {
  return {
    key: 'unknown-tool',
    header: <UnknownToolHeader toolName={toolName} />,
    renderBody: () => <UnknownToolBody input={input} output={output} />
  }
}
