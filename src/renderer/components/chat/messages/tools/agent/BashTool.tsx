import { useMessageDisclosure } from '../../blocks/MessageDisclosure'
import {
  AgentToolsType,
  type BashToolInput as BashToolInputType,
  type BashToolOutput as BashToolOutputType,
  type ResolvedAgentToolPresentation
} from '../shared/agentToolTypes'
import { toOutputText } from '../shared/truncateOutput'
import ToolHeader from '../ToolHeader'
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
  const command = input?.command?.trim()
  const isLongCommand = Boolean(command && (command.includes('\n') || command.length > 60))
  const text =
    output && typeof output === 'object' && 'stdout' in output
      ? [output.isImage ? undefined : output.stdout, output.stderr].filter(Boolean).join('\n')
      : toOutputText(output)
  const hasBody = Boolean(text || isLongCommand)
  return {
    key: AgentToolsType.Bash,
    header: <ToolHeader toolName={AgentToolsType.Bash} args={input} variant="collapse-label" showStatus={false} />,
    headerTrailing:
      terminal && (terminal.exitCode !== undefined || terminal.signal || terminal.truncated) ? (
        <TerminalMetadataBadges exitCode={terminal.exitCode} signal={terminal.signal} truncated={terminal.truncated} />
      ) : null,
    preview: text ? <ShellPreview text={text} /> : undefined,
    renderBody: hasBody
      ? () =>
          isLongCommand && command ? (
            <div className="flex flex-col gap-2">
              <code className="block whitespace-pre-wrap break-all border-b border-border/50 pb-2 font-mono text-xs text-foreground">
                {command}
              </code>
              {text && (
                <LazyTerminalOutput
                  preserveReading
                  content={text}
                  className="rounded-none bg-transparent p-0"
                  maxHeight="20rem"
                />
              )}
            </div>
          ) : (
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
