import { act, fireEvent, render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { ComposerSerializedDraft } from '@renderer/components/composer/tokens'
import { cacheService } from '@renderer/data/CacheService'
import { popup } from '@renderer/services/popup'

import { type ComposerPrefill, requestComposerPrefill, useComposerPrefill } from '../useComposerPrefill'

const TOPIC_ID = 'topic-a'

function Composer({
  initialText = '',
  initialTokens = [],
  topicId = TOPIC_ID,
  editing = false
}: {
  initialText?: string
  initialTokens?: ComposerSerializedDraft['tokens']
  topicId?: string
  editing?: boolean
}) {
  const [draft, setDraft] = useState<ComposerSerializedDraft>({ text: initialText, tokens: initialTokens })
  const [focused, setFocused] = useState(false)
  const actionsRef = useRef({
    getDraft: () => draft,
    focus: () => setFocused(true)
  })
  actionsRef.current.getDraft = () => draft
  useComposerPrefill(actionsRef, {
    topicId,
    enabled: !editing,
    revision: draft,
    replaceDraft: (next) => {
      // oxlint-disable-next-line @eslint-react/dom-no-flush-sync -- the editor renders a chip at once, and the new draft with it.
      if (next.tokens.length) flushSync(() => setDraft(next))
      else setDraft(next)
    }
  })
  return (
    <>
      <textarea aria-label="Draft" value={draft.text} readOnly />
      <output data-testid="focused">{String(focused)}</output>
      <output data-testid="chips">{draft.tokens.map(({ id }) => id).join()}</output>
    </>
  )
}

const prefill = (topicId: string, request: string | ComposerPrefill) =>
  act(async () => {
    requestComposerPrefill(topicId, request)
  })

describe('useComposerPrefill', () => {
  beforeEach(() => {
    vi.mocked(popup.confirm).mockClear()
    vi.mocked(popup.confirm).mockResolvedValue(true)
    cacheService.setPersist('ui.composer.prefill_confirm_hidden', false)
  })

  // Holds the dialog open so the test can render its content, tick the box, then answer.
  const holdDialog = () => {
    let answer: (confirmed: boolean) => void = () => {}
    let content: ReactNode = null
    vi.mocked(popup.confirm).mockImplementation(
      (props) =>
        new Promise<boolean>((resolve) => {
          content = props.content
          answer = resolve
        })
    )
    return {
      tickAndAnswer: async (confirmed: boolean) => {
        const view = render(<>{content}</>)
        fireEvent.click(screen.getByRole('checkbox'))
        view.unmount()
        await act(async () => answer(confirmed))
      }
    }
  }

  it('ignores a pending replacement after switching conversations', async () => {
    const { tickAndAnswer } = holdDialog()
    const view = render(<Composer initialText="my text" />)
    await prefill(TOPIC_ID, 'replacement')
    view.rerender(<Composer topicId="topic-b" />)
    await tickAndAnswer(true)

    expect(screen.getByRole('textbox', { name: 'Draft' })).toHaveValue('my text')
    expect(screen.getByTestId('focused')).toHaveTextContent('false')
  })

  it('fills an empty draft and focuses the composer without asking', async () => {
    render(<Composer />)

    await prefill(TOPIC_ID, 'Create a scheduled task for me:')

    expect(screen.getByRole('textbox', { name: 'Draft' })).toHaveValue('Create a scheduled task for me:')
    expect(screen.getByTestId('focused')).toHaveTextContent('true')
    expect(popup.confirm).not.toHaveBeenCalled()
  })

  it('replaces a non-empty draft only after the user confirms', async () => {
    render(<Composer initialText="half-written question" />)

    await prefill(TOPIC_ID, 'Remember my habits:')

    expect(popup.confirm).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('textbox', { name: 'Draft' })).toHaveValue('Remember my habits:')
    expect(cacheService.getPersist('ui.composer.prefill_confirm_hidden')).toBe(false)
  })

  it('keeps a non-empty draft when the user declines', async () => {
    vi.mocked(popup.confirm).mockResolvedValue(false)
    render(<Composer initialText="half-written question" />)

    await prefill(TOPIC_ID, 'Remember my habits:')

    expect(screen.getByRole('textbox', { name: 'Draft' })).toHaveValue('half-written question')
  })

  it('treats a whitespace-only draft as empty', async () => {
    render(<Composer initialText={'  \n '} />)

    await prefill(TOPIC_ID, 'Find skills for me')

    expect(popup.confirm).not.toHaveBeenCalled()
    expect(screen.getByRole('textbox', { name: 'Draft' })).toHaveValue('Find skills for me')
  })

  // A conversation opened to receive the text mounts its composer after the request.
  it('fills a composer that mounts after the request', async () => {
    await prefill('topic-new', 'Create a scheduled task for me:')

    render(<Composer topicId="topic-new" />)

    expect(await screen.findByDisplayValue('Create a scheduled task for me:')).toBeInTheDocument()
  })

  it('keeps the edit draft and defers prefill until editing ends', async () => {
    const view = render(<Composer editing initialText="Edited message" />)

    await prefill(TOPIC_ID, 'Try another task')
    expect(screen.getByRole('textbox', { name: 'Draft' })).toHaveValue('Edited message')

    view.rerender(<Composer key="main" />)
    expect(await screen.findByDisplayValue('Try another task')).toBeInTheDocument()
  })

  it('ignores text addressed to another conversation in the same window', async () => {
    render(<Composer initialText="" />)

    await prefill('topic-b', 'Not for this composer')

    expect(screen.getByRole('textbox', { name: 'Draft' })).toHaveValue('')
  })

  it('stops asking after the user confirms with "don\'t ask again" ticked', async () => {
    const dialog = holdDialog()
    render(<Composer initialText="draft" />)

    await prefill(TOPIC_ID, 'First suggestion')
    await dialog.tickAndAnswer(true)
    expect(screen.getByRole('textbox', { name: 'Draft' })).toHaveValue('First suggestion')

    await prefill(TOPIC_ID, 'Second suggestion')

    expect(popup.confirm).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('textbox', { name: 'Draft' })).toHaveValue('Second suggestion')
  })

  it('keeps asking when the user cancels with "don\'t ask again" ticked', async () => {
    const dialog = holdDialog()
    render(<Composer initialText="draft" />)

    await prefill(TOPIC_ID, 'A suggestion')
    await dialog.tickAndAnswer(false)
    await prefill(TOPIC_ID, 'Another suggestion')

    expect(popup.confirm).toHaveBeenCalledTimes(2)
    expect(screen.getByRole('textbox', { name: 'Draft' })).toHaveValue('draft')
  })

  describe('texts that the caller left itself', () => {
    const skillChip = { id: 'skill:tidy', kind: 'skill' as const, label: 'Tidy', index: 0, textOffset: 0 }
    const fileChip = { id: 'file:invoice', kind: 'file' as const, label: 'invoice.pdf', index: 1, textOffset: 0 }
    const request = { text: 'Rename my photos', ownTexts: ['Tidy my folder', 'Rename my photos'] }
    const draft = () => screen.getByRole('textbox', { name: 'Draft' })

    it('replaces an untouched one without asking, brings its chips along and takes the focus', async () => {
      render(<Composer initialText="Tidy my folder" initialTokens={[{ ...skillChip, id: 'skill:old' }]} />)

      await prefill(TOPIC_ID, { ...request, tokens: [skillChip] })

      expect(popup.confirm).not.toHaveBeenCalled()
      expect(draft()).toHaveValue('Rename my photos')
      expect(screen.getByTestId('chips')).toHaveTextContent('skill:tidy')
      expect(screen.getByTestId('focused')).toHaveTextContent('true')
    })

    it.each([
      ['edited', 'Tidy my folder, please', [skillChip]],
      ['with a file the user added', 'Tidy my folder', [skillChip, fileChip]]
    ])('asks before it replaces one that was %s', async (_case, text, tokens) => {
      vi.mocked(popup.confirm).mockResolvedValue(false)
      render(<Composer initialText={text} initialTokens={tokens} />)

      await prefill(TOPIC_ID, request)

      expect(popup.confirm).toHaveBeenCalledTimes(1)
      expect(draft()).toHaveValue(text)
    })

    it('clears only its own text when asked to leave the rest alone', async () => {
      const view = render(<Composer initialText="My own question" />)
      await prefill(TOPIC_ID, { ...request, text: '', onlyOwn: true })
      expect(draft()).toHaveValue('My own question')

      view.rerender(<Composer key="untouched" initialText="Tidy my folder" initialTokens={[skillChip]} />)
      await prefill(TOPIC_ID, { ...request, text: '', onlyOwn: true })
      expect(draft()).toHaveValue('')
      expect(popup.confirm).not.toHaveBeenCalled()
    })

    it('leaves the focus where it is on request', async () => {
      render(<Composer />)
      await prefill(TOPIC_ID, { ...request, focus: false })
      expect(draft()).toHaveValue('Rename my photos')
      expect(screen.getByTestId('focused')).toHaveTextContent('false')
    })
  })
})
