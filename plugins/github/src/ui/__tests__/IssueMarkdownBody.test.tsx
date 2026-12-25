// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { IssueMarkdownBody } from '../IssueMarkdownBody'
import { toggleMarkdownTaskAtOffset } from '../prReviewLogic'

describe('IssueMarkdownBody real Markdown pipeline', () => {
  afterEach(() => {
    cleanup()
  })

  it('maps clicks on +, -, ordered, and blockquoted GFM tasks to exact source offsets while skipping fenced code and raw HTML', () => {
    const content = [
      '~~~md',
      '- [ ] Fake task in tilde fence',
      '~~~',
      '',
      '+ [ ] Plus task',
      '',
      '1. [x] Ordered done task',
      '',
      '> - [ ] Quoted task',
      '',
      '<ul><li><input type="checkbox"> Raw HTML checkbox</li></ul>',
      '',
      '- [ ] Final task\r'
    ].join('\n')

    const onOpenUrl = vi.fn()
    const onToggleTask = vi.fn()

    render(<IssueMarkdownBody content={content} onOpenUrl={onOpenUrl} onToggleTask={onToggleTask} />)

    const checkboxes = screen.getAllByRole('checkbox')
    const enabledCheckboxes = checkboxes.filter(
      (el) => !el.hasAttribute('disabled') && el.getAttribute('aria-disabled') !== 'true'
    )
    expect(enabledCheckboxes).toHaveLength(4)

    // Raw HTML checkboxes, if retained by sanitizer, must stay non-interactive
    const disabledCheckboxes = checkboxes.filter(
      (el) => el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true'
    )
    for (const rawBox of disabledCheckboxes) {
      fireEvent.click(rawBox)
    }
    expect(onToggleTask).not.toHaveBeenCalled()

    // Toggle `+ [ ] Plus task` -> true
    fireEvent.click(enabledCheckboxes[0])
    expect(onToggleTask).toHaveBeenLastCalledWith(content.indexOf('+ [ ]') + 3, true)
    expect(toggleMarkdownTaskAtOffset(content, onToggleTask.mock.calls.at(-1)![0] as number, true)).toContain(
      '+ [x] Plus task'
    )

    // Toggle `1. [x] Ordered done task` -> false
    fireEvent.click(enabledCheckboxes[1])
    expect(onToggleTask).toHaveBeenLastCalledWith(content.indexOf('1. [x]') + 4, false)
    expect(toggleMarkdownTaskAtOffset(content, onToggleTask.mock.calls.at(-1)![0] as number, false)).toContain(
      '1. [ ] Ordered done task'
    )

    // Toggle `> - [ ] Quoted task` -> true
    fireEvent.click(enabledCheckboxes[2])
    expect(onToggleTask).toHaveBeenLastCalledWith(content.indexOf('- [ ] Quoted task') + 3, true)
    expect(toggleMarkdownTaskAtOffset(content, onToggleTask.mock.calls.at(-1)![0] as number, true)).toContain(
      '> - [x] Quoted task'
    )

    // Toggle `- [ ] Final task` -> true
    fireEvent.click(enabledCheckboxes[3])
    expect(onToggleTask).toHaveBeenLastCalledWith(content.indexOf('- [ ] Final task') + 3, true)
    expect(toggleMarkdownTaskAtOffset(content, onToggleTask.mock.calls.at(-1)![0] as number, true)).toContain(
      '- [x] Final task'
    )
  })

  it('renders checkboxes disabled when onToggleTask is omitted', () => {
    render(<IssueMarkdownBody content="- [ ] Read only task" onOpenUrl={vi.fn()} />)
    const box = screen.getByRole('checkbox')
    expect(box.hasAttribute('disabled') || box.getAttribute('aria-disabled') === 'true').toBe(true)
  })
})
