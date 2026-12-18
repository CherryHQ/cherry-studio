// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'
import { PopupHost } from '@renderer/components/PopupHost'
import i18n from '@renderer/i18n/resolver'
import { POPUP_EXIT_MS, popupService } from '@renderer/services/popup'

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal<typeof CherryStudioUi>())
vi.mock('@renderer/services/popup', async (importOriginal) => await importOriginal())

import { boundConversationArchivePopup, type BoundConversationArchiveChoice } from '../BoundConversationDelete'

beforeEach(async () => {
  await i18n.changeLanguage('en-US')
})

afterEach(() => {
  cleanup()
  vi.useFakeTimers()
  for (const entry of [...popupService.getSnapshot()]) popupService.settle(entry.instanceId, null)
  vi.advanceTimersByTime(POPUP_EXIT_MS)
  vi.useRealTimers()
})

describe('archiving a bound conversation', () => {
  function open(taskNames: readonly string[] = ['Daily digest'], conversationName = 'Inbox') {
    render(<PopupHost />)
    let result!: Promise<BoundConversationArchiveChoice>
    act(() => {
      result = boundConversationArchivePopup.show({ conversationName, taskNames })
    })
    return result
  }

  it('names the conversation and the task, and resolves null on cancel', async () => {
    const user = userEvent.setup()
    const result = open()

    // jsdom pads the bold conversation name with spaces when it computes the dialog's name.
    const dialog = await screen.findByRole('dialog', { name: /^Archive\s+Inbox\s*\?$/ })
    expect(dialog).toHaveTextContent(/This conversation is bound to scheduled task Daily digest/)
    expect(screen.getByRole('checkbox', { name: 'Also delete this scheduled task' })).not.toBeChecked()

    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    await expect(result).resolves.toBeNull()
  })

  it('allows a long unbroken task name to wrap within the archive dialog', async () => {
    const taskName = 'DailyDigest'.repeat(16)
    void open([taskName])

    const name = await screen.findByText(taskName)
    // jsdom cannot measure layout, so check the wrapping rule that prevents the name from overflowing.
    expect(name.closest('p')).toHaveClass('wrap-anywhere')
  })

  describe.each([
    {
      language: 'en-US',
      conjunction: ' and ',
      single:
        'This conversation is bound to scheduled task %s. If you keep the task, its next run starts a new conversation.',
      multiple:
        'This conversation is bound to scheduled tasks %s. Each task you keep starts a new conversation on its next run.'
    },
    {
      language: 'zh-CN',
      conjunction: '和',
      single: '这个对话绑定了定时任务%s。保留任务的话，它下次运行时会新建一个对话。',
      multiple: '这个对话绑定了定时任务%s。保留的任务下次运行时会各自新建一个对话。'
    }
  ])('literal task names in $language', ({ language, conjunction, single, multiple }) => {
    const review = 'A & B < review >'
    const analyst = 'Analyst </name> team'

    it.each([{ names: [review] }, { names: [analyst] }, { names: [review, analyst] }, { names: [analyst, review] }])(
      'renders $names once, with the complete retention prompt',
      async ({ names }) => {
        await i18n.changeLanguage(language)
        void open(names)

        const dialog = await screen.findByRole('dialog')
        const description = dialog.querySelector('p')!
        const template = names.length === 1 ? single : multiple
        expect(description.textContent).toBe(template.replace('%s', names.join(conjunction)))
        expect(Array.from(description.querySelectorAll('strong'), (node) => node.textContent)).toEqual(names)
      }
    )
  })

  it('preserves literal tags in the conversation title', async () => {
    const name = 'Chat </name> < review >'
    void open(['Daily digest'], name)

    expect((await screen.findByRole('heading')).textContent).toBe(`Archive ${name}?`)
  })

  it('keeps the task unless the user checks the option', async () => {
    const user = userEvent.setup()
    const result = open()

    await user.click(await screen.findByRole('button', { name: 'Archive' }))
    await expect(result).resolves.toEqual({ deleteTask: false })
  })

  it('deletes the task when the user checks the option and says it cannot be restored', async () => {
    const user = userEvent.setup()
    const result = open()

    await user.click(await screen.findByRole('checkbox', { name: 'Also delete this scheduled task' }))
    expect(screen.getByText(/Restoring the conversation won't bring them back/)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Archive' }))
    await expect(result).resolves.toEqual({ deleteTask: true })
  })

  // Catches a conversation bound by several tasks naming only one, or offering to delete only one.
  it('names every bound task and offers to delete them all', async () => {
    const user = userEvent.setup()
    const result = open(['Daily digest', 'Inbox check'])

    const dialog = await screen.findByRole('dialog', { name: /^Archive\s+Inbox\s*\?$/ })
    expect(dialog).toHaveTextContent(/bound to scheduled tasks Daily digest and Inbox check/)
    // Each name is bold on its own, so the joining "and" does not read as part of one task's name.
    expect(screen.getByText('Daily digest').tagName).toBe('STRONG')
    expect(screen.getByText('Inbox check').tagName).toBe('STRONG')
    await user.click(screen.getByRole('checkbox', { name: 'Also delete these scheduled tasks' }))
    expect(screen.getByText(/The tasks and their run history will be deleted/)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Archive' }))
    await expect(result).resolves.toEqual({ deleteTask: true })
  })
})
