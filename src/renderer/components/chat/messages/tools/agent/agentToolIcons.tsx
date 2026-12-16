import {
  Bot,
  Clock,
  FileText,
  FolderSearch,
  Globe,
  ListTodo,
  type LucideIcon,
  Pause,
  Play,
  Send,
  Square,
  Terminal,
  Users,
  Wrench
} from 'lucide-react'

import type { SubagentControlAction, ToolCategory } from '@cherrystudio/agent-runtime/tools'

export function genericCategoryIcon(category?: ToolCategory) {
  switch (category) {
    case 'file':
      return FileText
    case 'shell':
      return Terminal
    case 'search':
      return FolderSearch
    case 'web':
      return Globe
    case 'plan':
      return ListTodo
    case 'subagent':
      return Bot
    default:
      return Wrench
  }
}

export function getSubagentControlActionIcon(action: SubagentControlAction): LucideIcon {
  switch (action) {
    case 'message':
      return Send
    case 'wait':
      return Clock
    case 'resume':
      return Play
    case 'interrupt':
      return Pause
    case 'stop':
      return Square
    case 'list':
      return Users
  }
}

export function getSubagentControlActionLabelKey(action: SubagentControlAction): string {
  switch (action) {
    case 'message':
      return 'message.tools.subagentControl.message'
    case 'wait':
      return 'message.tools.subagentControl.wait'
    case 'resume':
      return 'message.tools.subagentControl.resume'
    case 'interrupt':
      return 'message.tools.subagentControl.interrupt'
    case 'stop':
      return 'message.tools.subagentControl.stop'
    case 'list':
      return 'message.tools.subagentControl.list'
  }
}
