import { render, screen } from '@testing-library/react'
import i18n from 'i18next'
import { beforeAll, describe, expect, it } from 'vitest'

import manifest from '../../../../../../../resources/builtin-agents/cherry-assistant/product-manifest.json'
import { NavigateToolInline } from '../NavigateTool'

const id = '9cc7469d-1234-4567-89ab-cdef01234567'

beforeAll(async () => {
  await i18n.changeLanguage('en-US')
})

describe('NavigateToolInline', () => {
  it.each([
    [`/settings/scheduled-tasks/${id}`, 'Scheduled Tasks'],
    [`/settings/plugins/${id}`, 'Plugins'],
    ['/settings/prompts', 'Prompts'],
    ['/settings/local-agents', 'Agents'],
    ['/settings/file-processing', 'Doc Parsing'],
    ['/app/local-agents?id=codex', 'Agents'],
    ['/settings/provider?id=p1', 'Model Provider'],
    ['/settings/mcp/settings/srv-1', 'System'],
    [`/unknown/${id}`, 'Open']
  ])('labels %s without exposing the destination', (path, name) => {
    render(<NavigateToolInline input={{ path }} />)
    expect(screen.getByRole('button')).toHaveAccessibleName(name)
  })

  it.each(['QA%20audit', 'QA+audit', 'QA audit', 'old&from=QA%20audit'])(
    'recognizes the destination query from=%s',
    (value) => {
      const path = '/settings/general'
      render(
        <NavigateToolInline input={{ path, query: { from: 'QA audit' } }}>{`${path}?from=${value}`}</NavigateToolInline>
      )
      expect(screen.getByRole('button')).toHaveAccessibleName('General')
    }
  )

  it('distinguishes a bare path and formatted destination from explicit different labels', () => {
    const input = { path: '/settings/general', query: { from: 'QA audit' } }
    render(
      <>
        <NavigateToolInline input={input}>/settings/general</NavigateToolInline>
        <NavigateToolInline input={input}>
          <strong>/settings/general?from=QA%20audit</strong>
        </NavigateToolInline>
        <NavigateToolInline input={input}>/settings/general?</NavigateToolInline>
        <NavigateToolInline input={input}>
          Open <strong>General QA</strong>
        </NavigateToolInline>
      </>
    )
    expect(screen.getAllByRole('button', { name: 'General' })).toHaveLength(2)
    expect(screen.getByRole('button', { name: '/settings/general?' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Open General QA' })).toBeVisible()
  })

  it('uses the last embedded value and applies explicit query overrides', () => {
    const input = { path: '/app/local-agents?id=old&id=中&flag=old', query: { flag: '' } }
    render(<NavigateToolInline input={input}>/app/local-agents?flag&amp;id=中</NavigateToolInline>)
    expect(screen.getByRole('button')).toHaveAccessibleName('Agents')
  })

  it.each(['', '/app/local-agents', '/app/local-agents?flag&id=中(a)'])(
    'uses the page title for "%s" with an embedded query',
    (text) => {
      render(
        <NavigateToolInline input={{ path: '/app/local-agents?id=%E4%B8%AD%28a%29&flag=' }}>{text}</NavigateToolInline>
      )
      expect(screen.getByRole('button')).toHaveAccessibleName('Agents')
    }
  )

  it.each([
    ['a%20b', 'a b', 'Plugins'],
    ['a%2Fb', 'a/b', '/settings/plugins/a/b?flag'],
    ['a%2Fb', 'a%2fb', 'Plugins'],
    ['%ZZ', '%25ZZ', 'Plugins'],
    ['example', 'details', '/settings/plugins/details?flag']
  ])('compares plugin path segments for %s and %s', (target, text, name) => {
    render(
      <NavigateToolInline
        input={{
          path: `/settings/plugins/${target}`,
          query: { flag: '' }
        }}>{`/settings/plugins/${text}?flag`}</NavigateToolInline>
    )
    expect(screen.getByRole('button')).toHaveAccessibleName(name)
  })

  it('shows a localized page name for every Cherry Assistant route', () => {
    const paths = manifest.routes.all.map((route) => route.replace(/\$\w*/g, id))
    render(paths.map((path) => <NavigateToolInline key={path} input={{ path }} />))

    const buttons = screen.getAllByRole('button')
    expect(buttons).toHaveLength(paths.length)
    for (const button of buttons) {
      expect(button).toHaveTextContent(/[A-Za-z]/)
      expect(button).not.toHaveTextContent(/[/$.]/)
      expect(button).not.toHaveTextContent(/^Open$/)
      expect(button).not.toHaveTextContent(id)
    }
  })

  it('renders the card variant with the success checkmark while keeping the inline variant lightweight', () => {
    render(
      <>
        <NavigateToolInline input={{ path: '/app/chat' }} output="Navigate link created: /app/chat" />
        <NavigateToolInline
          variant="card"
          input={{ path: '/app/agents' }}
          output="Navigate link created: /app/agents"
        />
      </>
    )

    const inlineButton = screen.getByRole('button', { name: 'Conversations' })
    const cardButton = screen.getByRole('button', { name: 'Agents ✓' })
    expect(inlineButton).toHaveClass('inline')
    expect(inlineButton).not.toHaveClass('bg-card')
    expect(cardButton).toHaveClass('bg-card')
  })
})
