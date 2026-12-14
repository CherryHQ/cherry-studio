import { ListTodo } from 'lucide-react'
import { useId } from 'react'
import { useTranslation } from 'react-i18next'

import { LocalAgentPlanSchema } from '@shared/ai/localAgent'

import ChatMarkdown from '../markdown/ChatMarkdown'
import { ClickableFilePath } from '../tools/shared/ClickableFilePath'

export function AgentPlanBlock({ data }: { data: unknown }) {
  const { t } = useTranslation()
  const markdownId = useId()
  const plan = LocalAgentPlanSchema.safeParse(data)
  if (!plan.success || plan.data.removed) return null
  const markdown = plan.data.markdown?.content.trim() ? plan.data.markdown : undefined
  if (!markdown) return null
  return (
    <section aria-label={t('local_agents.plan')} className="space-y-2 py-2 text-sm">
      <div className="flex items-center justify-between gap-2 text-muted-foreground">
        <div className="flex items-center gap-2">
          <ListTodo className="size-4" />
          <span>{t('local_agents.plan')}</span>
        </div>
        {markdown.path && <ClickableFilePath path={markdown.path} />}
      </div>
      <ChatMarkdown block={{ id: markdownId, content: markdown.content, status: 'success' }} linkifyFilePaths />
    </section>
  )
}
