// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

import { IssueMarkdownBody } from '../IssueMarkdownBody'

afterEach(cleanup)

it('IssueMarkdownBody preserves original URL for cross-host PR links while navigating same-host PR links in-app', () => {
  const onOpenPr = vi.fn()
  const onOpenUrl = vi.fn()

  const { rerender } = render(
    <IssueMarkdownBody
      content="[Cross-host](https://ghe.example.com/team/app/pull/42)"
      currentHost="github.com"
      onOpenPr={onOpenPr}
      onOpenUrl={onOpenUrl}
    />
  )
  fireEvent.click(screen.getByText('Cross-host'))
  expect(onOpenPr).not.toHaveBeenCalled()
  expect(onOpenUrl).toHaveBeenCalledWith('https://ghe.example.com/team/app/pull/42')

  onOpenPr.mockClear()
  onOpenUrl.mockClear()

  rerender(
    <IssueMarkdownBody
      content="[Same-host](https://github.com/CherryHQ/cherry-studio/pull/26479)"
      currentHost="github.com"
      onOpenPr={onOpenPr}
      onOpenUrl={onOpenUrl}
    />
  )
  fireEvent.click(screen.getByText('Same-host'))
  expect(onOpenUrl).not.toHaveBeenCalled()
  expect(onOpenPr).toHaveBeenCalledWith({
    host: 'github.com',
    owner: 'CherryHQ',
    repo: 'cherry-studio',
    number: 26479
  })
})
