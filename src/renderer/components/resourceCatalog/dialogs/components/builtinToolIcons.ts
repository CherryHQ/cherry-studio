import {
  Bell,
  BookOpenText,
  Brain,
  CalendarClock,
  CircleStop,
  Code,
  Database,
  FileEdit,
  FileOutput,
  FileSearch,
  FileText,
  FileType,
  FolderSearch,
  Globe,
  Image as ImageIcon,
  LayoutDashboard,
  List,
  ListChecks,
  MousePointer2,
  Save,
  ScanText,
  Search,
  Send,
  Settings2,
  Signal,
  Sparkles,
  SquareTerminal,
  Terminal,
  Workflow,
  Wrench,
  XSquare,
  type LucideIcon
} from 'lucide-react'

import type { ClaudeToolCategory } from '@shared/ai/claudecode/toolRegistry'
import { parseFunctionCallToolName } from '@shared/ai/tools/mcpToolName'

const ICON_BY_ID: Record<string, LucideIcon> = {
  mcp__browser: Globe,
  mcp__computer: MousePointer2,
  mcp__files__to_markdown: FileType,
  'mcp__gen-ui__render_ui': LayoutDashboard,
  'mcp__image-generation__generate_image': ImageIcon,
  mcp__knowledge__kb_manage: Database,
  mcp__knowledge__kb_search: BookOpenText,
  mcp__schedules__cron: CalendarClock,
  mcp__schedules__notify: Bell,
  'mcp__web-search__web_fetch': Globe,
  'mcp__web-search__web_search': Search,
  mcp__workspace__config: Settings2,
  mcp__workspace__memory: Brain
}

const ICON_BY_NAME: Record<string, LucideIcon> = {
  bash: Terminal,
  codemode: Code,
  config: Settings2,
  cron: CalendarClock,
  edit: FileEdit,
  generate_image: ImageIcon,
  glob: FolderSearch,
  grep: FileSearch,
  kb_manage: Database,
  kb_search: BookOpenText,
  memory: Brain,
  notify: Bell,
  powershell: Terminal,
  read: FileText,
  render_ui: LayoutDashboard,
  shell_task_list: ListChecks,
  shell_task_read: FileOutput,
  shell_task_stop: CircleStop,
  terminal_close: XSquare,
  terminal_list: List,
  terminal_open: SquareTerminal,
  terminal_read: ScanText,
  terminal_send: Send,
  terminal_signal: Signal,
  to_markdown: FileType,
  tool_search: Search,
  web_fetch: Globe,
  web_search: Search,
  workflow: Workflow,
  write: Save
}

const ICON_BY_CATEGORY: Record<ClaudeToolCategory, LucideIcon> = {
  file: FileText,
  shell: Terminal,
  search: Search,
  context: Sparkles,
  orchestration: Workflow,
  media: ImageIcon
}

/** Icon for an Agent built-in tool id or grouped plugin toggle. */
export function getBuiltinToolIcon(id: string, category?: ClaudeToolCategory): LucideIcon {
  const key = id.toLowerCase()
  const direct = ICON_BY_ID[key] ?? ICON_BY_NAME[key]
  if (direct) return direct

  const parsed = parseFunctionCallToolName(id)
  const parsedIcon = parsed ? ICON_BY_NAME[parsed.toolPart.toLowerCase()] : undefined
  if (parsedIcon) return parsedIcon

  return (category && ICON_BY_CATEGORY[category]) || Wrench
}
