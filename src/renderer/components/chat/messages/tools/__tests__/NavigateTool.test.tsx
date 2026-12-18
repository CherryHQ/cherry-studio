import { render, screen } from '@testing-library/react'
import i18n from 'i18next'
import { beforeAll, describe, expect, it } from 'vitest'

import manifest from '../../../../../../../resources/builtin-agents/cherry-assistant/product-manifest.json'
import Link from '../../markdown/Link'
import { NavigateToolInline } from '../NavigateTool'

const id = '9cc7469d-1234-4567-89ab-cdef01234567'

beforeAll(async () => {
  await i18n.changeLanguage('en-US')
})

describe('NavigateToolInline', () => {
  it.each([
    [`/settings/scheduled-tasks/${id}`, '⏰ Scheduled Tasks'],
    [`/settings/plugins/${id}`, '🧩 Plugins'],
    ['/settings/prompts', '⚡ Prompts'],
    ['/settings/local-agents', '💻 Agents'],
    ['/settings/file-processing', '📄 Doc Parsing'],
    ['/app/local-agents?id=codex', '💻 Agents'],
    ['/settings/provider?id=p1', '🔑 Model Provider'],
    ['/settings/mcp/settings/srv-1', '⚙️ System'],
    [`/unknown/${id}`, '📍 Open']
  ])('labels %s without exposing the destination', (path, name) => {
    render(<NavigateToolInline input={{ path }} />)
    expect(screen.getByRole('button')).toHaveAccessibleName(name)
  })

  it.each(['/settings/search?q=hello%20world', '/settings/search?q=hello+world'])(
    'shows the Search label when the link text is %s',
    (href) => {
      render(<Link href={href}>{href}</Link>)
      expect(screen.getByRole('button')).toHaveAccessibleName('🔍 Search')
    }
  )

  it('shows a localized page name for every Cherry Assistant route', () => {
    const paths = manifest.routes.all.map((route) => route.replace(/\$\w*/g, id))
    render(paths.map((path) => <NavigateToolInline key={path} input={{ path }} />))

    const buttons = screen.getAllByRole('button')
    expect(buttons).toHaveLength(paths.length)
    for (const button of buttons) {
      expect(button).toHaveTextContent(/[A-Za-z]/)
      expect(button).not.toHaveTextContent(/[/$.]|📍/)
      expect(button).not.toHaveTextContent(id)
    }
  })
})
