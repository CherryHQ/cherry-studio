import { Terminal } from 'lucide-react'

import { useMessageDisclosure } from '../../blocks/MessageDisclosure'
import {
  AgentToolsType,
  type BashToolInput as BashToolInputType,
  type BashToolOutput as BashToolOutputType,
  type ResolvedAgentToolPresentation
} from '../shared/agentToolTypes'
import { toOutputText } from '../shared/truncateOutput'
import { LazyTerminalOutput } from './LazyTerminalOutput'
import { TerminalMetadataBadges } from './TerminalChrome'

interface BashToolProps {
  input?: BashToolInputType
  output?: BashToolOutputType
  hasError?: boolean
  terminal?: { truncated?: boolean; exitCode?: number; signal?: string }
}

function ShellPreview({ text }: { text: string }) {
  const { isExpanded } = useMessageDisclosure()
  if (isExpanded) return null
  // Bound the work before splitting a potentially very long single line.
  const tail = text.slice(-2048).trimEnd().split(/\r?\n/).slice(-6).join('\n')
  // oxlint-disable-next-line no-control-regex -- hide ANSI styling in the plain-text preview.
  const plain = tail.replace(/\u001b\[[0-9;]*m/g, '')
  return (
    <div className="flex max-h-[7.5rem] flex-col justify-end overflow-hidden">
      <pre className="m-0 shrink-0 whitespace-pre-wrap break-all font-mono text-xs leading-5 text-muted-foreground">
        {plain}
      </pre>
    </div>
  )
}

export function BashTool({ input, output, terminal }: BashToolProps): ResolvedAgentToolPresentation {
  const text =
    output && typeof output === 'object' && 'stdout' in output
      ? [output.isImage ? undefined : output.stdout, output.stderr].filter(Boolean).join('\n')
      : toOutputText(output)
  return {
    key: AgentToolsType.Bash,
    header: (
      <span className="flex min-w-0 items-baseline gap-1.5">
        <Terminal aria-hidden size={14} className="shrink-0 self-start mt-0.5" />
        <code className="min-w-0 whitespace-pre-wrap break-all font-mono text-xs text-foreground">
          {input?.command}
        </code>
      </span>
    ),
    headerTrailing:
      terminal && (terminal.exitCode !== undefined || terminal.signal || terminal.truncated) ? (
        <TerminalMetadataBadges exitCode={terminal.exitCode} signal={terminal.signal} truncated={terminal.truncated} />
      ) : null,
    preview: text ? <ShellPreview text={text} /> : undefined,
    bodyClassName: 'mt-0 rounded-none bg-transparent p-0',
    renderBody: text
      ? () => (
          <LazyTerminalOutput
            preserveReading
            content={text}
            className="rounded-none bg-transparent p-0"
            maxHeight="20rem"
          />
        )
      : undefined
  }
}
