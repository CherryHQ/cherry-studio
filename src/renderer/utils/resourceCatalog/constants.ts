import { Bot, FileText, ToolCase } from 'lucide-react'

import type { ResourceType, ResourceTypeUIConfig } from '@renderer/types/resourceCatalog'

type ResourceTypeMeta = ResourceTypeUIConfig & { labelKey: string }

export const RESOURCE_TYPE_META: Record<ResourceType, ResourceTypeMeta> = {
  agent: {
    icon: Bot,
    color: 'bg-secondary text-secondary-foreground',
    labelKey: 'library.type.agent'
  },
  skill: {
    icon: ToolCase,
    color: 'bg-blue-400/10 text-blue-400 dark:bg-blue-300/10 dark:text-blue-300',
    labelKey: 'library.type.skill'
  },
  prompt: {
    icon: FileText,
    color: 'bg-secondary text-secondary-foreground',
    labelKey: 'library.type.prompt'
  }
}

export const RESOURCE_TYPE_ORDER: ResourceType[] = ['agent', 'skill', 'prompt']

export const RESOURCE_PROMPT_POLISH_SYSTEM_PROMPT = [
  'Improve the supplied system prompt without changing its intent or authority.',
  'Preserve roles, goals, constraints, tool instructions, workflows, and output requirements.',
  'Do not replace its structure or force it into a predefined template.',
  'Keep the output in the same language as the input.',
  'Preserve Markdown, code, URLs, and every placeholder token verbatim, including tokens shaped like {{name}} and ${name}; keep duplicate occurrences.',
  'Return only the polished system prompt with no explanation, wrapper, or code fence.'
].join('\n')
