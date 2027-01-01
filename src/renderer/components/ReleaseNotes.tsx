import type { Root } from 'mdast'
import type { ComponentPropsWithoutRef, FC } from 'react'
import { useId } from 'react'
import { useTranslation } from 'react-i18next'
import { visit } from 'unist-util-visit'

import { Markdown } from '@cherrystudio/ui'
import { cn } from '@renderer/utils/style'

const RELEASE_NOTE_CATEGORY_PREFIX = 'release-note-category:'

function fixPublishedSkillPlaceholder(content: string): string {
  if (!content.startsWith('Cherry Studio 2.2.8 - ')) return content

  return content.replace(
    /^(- \[Agent\] Skills that are restricted to manual selection now work when chosen from the composer skill list, not only when typed as |- \[智能体\] 仅限手动选择的技能现在可从输入框技能列表中选择使用，而不只限于输入 )\/skill:<name>([.。])$/m,
    '$1`/skill:<name>`$2'
  )
}

function remarkReleaseNoteCategories() {
  return (tree: Root) => {
    visit(tree, 'listItem', (item) => {
      const paragraph = item.children[0]
      if (paragraph?.type !== 'paragraph') return
      const text = paragraph.children[0]
      if (text?.type !== 'text') return
      const match = text.value.match(/^\[([^\]`\r\n]{1,32})\](?=\s)/)
      if (!match) return
      text.value = text.value.slice(match[0].length)
      paragraph.children.unshift({ type: 'inlineCode', value: `${RELEASE_NOTE_CATEGORY_PREFIX}${match[1].trim()}` })
    })
  }
}

const remarkPlugins = [remarkReleaseNoteCategories]

function ReleaseNoteInlineCode({ children, node, ...props }: ComponentPropsWithoutRef<'code'> & { node?: unknown }) {
  const value = typeof children === 'string' ? children : ''

  if (value.startsWith(RELEASE_NOTE_CATEGORY_PREFIX)) {
    return (
      <span className="inline-flex items-center rounded-sm border border-border-subtle bg-background-subtle px-1.5 py-0.5 align-middle text-xs leading-4 font-medium whitespace-nowrap text-foreground">
        {value.slice(RELEASE_NOTE_CATEGORY_PREFIX.length)}
      </span>
    )
  }

  return <code {...props}>{children}</code>
}

type ReleaseNotesProps = {
  content: string
  className?: string
  disallowedElements?: readonly string[]
}

export const ReleaseNotes: FC<ReleaseNotesProps> = ({ content, className, disallowedElements }) => {
  const id = useId()
  const { t } = useTranslation()
  return (
    <Markdown
      key={content}
      id={id}
      footnoteLabel={t('common.footnotes')}
      remarkPlugins={remarkPlugins}
      disallowedElements={disallowedElements}
      className={cn(
        'text-sm leading-6 text-muted-foreground [&_li]:my-0! [&_li]:py-1 [&_ol]:my-0! [&_ol]:list-outside [&_ol]:pl-5 [&_p]:m-0! [&_ul]:my-0! [&_ul]:list-outside [&_ul]:pl-5 [&>div]:space-y-3 [&>div>p]:font-medium [&>div>p]:text-foreground [&>div>p:first-child]:text-[15px] [&>div>p:not(:first-child)]:pt-2',
        className
      )}
      components={{ inlineCode: ReleaseNoteInlineCode }}>
      {fixPublishedSkillPlaceholder(content)}
    </Markdown>
  )
}
