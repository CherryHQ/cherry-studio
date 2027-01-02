import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { TiptapEditorHTMLElement } from '@tiptap/core'
import { t } from 'i18next'
import type { RefObject } from 'react'
import { describe, expect, it, vi } from 'vitest'

import { findElementByLine } from '../helpers/jumpToLine'
import type { RichEditorRef } from '../types'

vi.mock('@renderer/hooks/useCodeStyle', () => ({
  useCodeStyle: () => ({ activeCodeTheme: 'one-light' })
}))

import RichEditor from '../RichEditor'

describe('RichEditor toolbar focus', () => {
  it('resolves a YAML source-line hit to the visible property controls', async () => {
    render(<RichEditor initialContent={'---\nstatus: draft\n---\n\nBody'} autoFocus={false} ariaLabel="Body" />)
    const value = await screen.findByRole('button', { name: 'draft' })
    const { editor } = screen.getByLabelText<TiptapEditorHTMLElement>('Body')
    expect.assert(editor)
    expect(findElementByLine(editor, 2, 'status: draft')).toContainElement(value)
    expect(findElementByLine(editor, 5, 'Body')).toHaveTextContent('Body')
  })

  it('tabs through front matter before the body and reverses the same path', async () => {
    const user = userEvent.setup()
    render(<RichEditor initialContent={'---\nstatus: draft\n---\n\nBody'} autoFocus={false} ariaLabel="Body" />)
    const add = await screen.findByRole('button', { name: t('richEditor.frontMatter.addProperty') })
    const body = screen.getByLabelText('Body')

    act(() => add.focus())
    await user.tab()
    expect(body).toHaveFocus()
    await user.tab({ shift: true })
    expect(add).toHaveFocus()
  })

  it('uses one Tab stop for formatting and skips disabled commands during arrow navigation', async () => {
    const user = userEvent.setup()
    render(
      <>
        <button type="button">Before editor</button>
        <RichEditor autoFocus={false} ariaLabel="Content" enableImageInsertion={false} />
      </>
    )
    const before = screen.getByRole('button', { name: 'Before editor' })
    const toolbar = screen.getByRole('toolbar', { name: t('richEditor.toolbar.label') })
    const bold = within(toolbar).getByRole('button', { name: t('richEditor.toolbar.bold') })
    const italic = within(toolbar).getByRole('button', { name: t('richEditor.toolbar.italic') })
    const link = within(toolbar).getByRole('button', { name: t('richEditor.toolbar.link') })

    await user.click(before)
    await user.tab()
    expect(bold).toHaveFocus()
    await user.keyboard('{ArrowRight}')
    await waitFor(() => expect(italic).toHaveFocus())
    await user.keyboard('{End}')
    await waitFor(() => expect(link).toHaveFocus())
    await user.tab()
    expect(screen.getByLabelText('Content')).toHaveFocus()
    await user.tab({ shift: true })
    expect(link).toHaveFocus()
    await user.tab({ shift: true })
    expect(before).toHaveFocus()
  })

  it('keeps focus and emits markdown when bold is pressed', () => {
    const editorRef: RefObject<RichEditorRef | null> = { current: null }
    const changes: string[] = []
    const { container } = render(
      <RichEditor
        ref={editorRef}
        initialContent="hello world"
        autoFocus={false}
        ariaLabel="Content"
        onMarkdownChange={(markdown) => changes.push(markdown)}
      />
    )
    const editingSurface = container.querySelector<HTMLElement>('[contenteditable="true"]')!
    const boldButton = screen.getByRole('button', { name: t('richEditor.toolbar.bold') })

    act(() => editingSurface.focus())
    act(() => editorRef.current?.executeCommand('setTextSelection', { from: 1, to: 6 }))
    expect(editingSurface).toHaveFocus()

    // jsdom does not move focus on mousedown; browsers focus the button unless the press is prevented.
    const moveFocus = (event: MouseEvent) => {
      if (!event.defaultPrevented && event.target instanceof HTMLElement) event.target.focus()
    }
    document.addEventListener('mousedown', moveFocus)
    try {
      fireEvent.mouseDown(boldButton)
      fireEvent.click(boldButton)
    } finally {
      document.removeEventListener('mousedown', moveFocus)
    }

    expect(changes).toContain('**hello** world')
    expect(editingSurface).toHaveFocus()
  })

  it.each(['{Enter}', '{Tab}'])('preserves existing YAML when adding a duplicate property with %s', async (key) => {
    const user = userEvent.setup()
    const ref: RefObject<RichEditorRef | null> = { current: null }
    const note = '---\ntags: [planning, design] # keep\n---\n\nBody'
    render(<RichEditor ref={ref} initialContent={note} autoFocus={false} />)
    const add = () => screen.findByRole('button', { name: t('richEditor.frontMatter.addProperty') })
    await user.click(await add())
    const original = ref.current!.getMarkdown()

    await user.keyboard(' tags ' + key)
    expect(ref.current!.getMarkdown()).toBe(original)

    await user.click(await add())
    await user.keyboard('status{Enter}')
    expect(ref.current!.getMarkdown()).toContain('# keep')
    expect(ref.current!.getMarkdown()).toContain('status:')
  })

  it.each(['title: Plan\ntags: [design', '- planning\n- design'])(
    'protects non-editable front matter: %s',
    async (yaml) => {
      render(<RichEditor initialContent={'---\n' + yaml + '\n---\n\nBody'} autoFocus={false} />)
      expect(await screen.findByText(yaml, { normalizer: (text) => text })).toBeVisible()
      expect(screen.queryByRole('button', { name: t('richEditor.frontMatter.addProperty') })).toBeNull()
    }
  )

  it.each([
    ['author:\n  name: Lee\n  team: Design', '[object Object]', '{Tab}'],
    ['summary: |-\n  Plan day one\n  Review day two', /Plan day one/, '{Enter}']
  ])('leaves an unchanged YAML value intact when exiting the input: %s', async (yaml, label, key) => {
    const user = userEvent.setup()
    const ref: RefObject<RichEditorRef | null> = { current: null }
    const onChange = vi.fn()
    const note = `---\n${yaml}\nstatus: draft # keep\n---\n\nBody`
    render(<RichEditor ref={ref} initialContent={note} autoFocus={false} onMarkdownChange={onChange} />)
    const value = await screen.findByRole('button', { name: label })
    const original = ref.current!.getMarkdown()

    await user.click(value)
    expect(screen.getByRole('textbox')).toHaveFocus()
    await user.keyboard(key)

    expect(ref.current!.getMarkdown()).toBe(original)
    expect(onChange).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: 'draft' }))
    await user.keyboard('{End}ed' + key)
    expect(onChange).toHaveBeenCalledWith(expect.stringContaining('status: drafted'))
  })

  it('keeps exact integer IDs and comments when editing another YAML property', async () => {
    const user = userEvent.setup()
    const ref: RefObject<RichEditorRef | null> = { current: null }
    const metadata = 'message_id: 1234567890123456789 # source message'
    const note = `---\n${metadata}\nstatus: draft\n---\n\nBody`
    render(<RichEditor ref={ref} initialContent={note} autoFocus={false} />)

    await user.click(await screen.findByRole('button', { name: 'draft' }))
    await user.keyboard('{End}ed{Enter}')

    expect(ref.current!.getMarkdown()).toContain('status: drafted')
    expect(ref.current!.getMarkdown()).toContain(metadata)
  })

  it('persists a checkbox-only YAML front-matter edit without focusing the body', async () => {
    const user = userEvent.setup()
    let savedMarkdown = '---\npublished: false\n---\n\nBody'
    const { unmount } = render(
      <>
        <button type="button">Before editor</button>
        <RichEditor
          initialContent={savedMarkdown}
          autoFocus={false}
          ariaLabel="Body"
          onMarkdownChange={(markdown) => {
            savedMarkdown = markdown
          }}
        />
      </>
    )
    const before = screen.getByRole('button', { name: 'Before editor' })
    const checkbox = await screen.findByRole('checkbox')
    expect(checkbox).not.toBeChecked()

    await user.click(before)
    await user.tab()
    await user.keyboard('{End}')
    await user.tab()
    expect(checkbox).toHaveFocus()
    await user.keyboard(' ')

    expect(checkbox).toBeChecked()
    await waitFor(() => expect(savedMarkdown).toContain('published: true'))
    unmount()

    render(<RichEditor initialContent={savedMarkdown} autoFocus={false} ariaLabel="Body" />)
    expect(await screen.findByRole('checkbox')).toBeChecked()
  })

  it('includes the portaled front-matter panel in Find scope', async () => {
    const user = userEvent.setup()
    const { container } = render(
      <RichEditor
        initialContent={'---\nstatus: zephyr\n---\n\nBody'}
        enableContentSearch
        autoFocus={false}
        ariaLabel="Body"
      />
    )
    const valueButton = await screen.findByRole('button', { name: 'zephyr' })
    const host = container.querySelector<HTMLElement>('[data-front-matter-host]')!
    expect(host).toContainElement(valueButton)

    fireEvent.keyDown(container.querySelector('.RichEditorWrapper')!, { key: 'f', ctrlKey: true })
    const findInput = await screen.findByRole('textbox')
    await user.type(findInput, 'zephyr')

    await waitFor(() => expect(screen.getByRole('button', { name: t('common.next') })).toBeEnabled())
    expect(screen.getByRole('status')).toHaveTextContent(/^1\/1$/)
  })

  it('keeps non-leading YAML front-matter atoms inline instead of portaling to the top host', async () => {
    const { container } = render(
      <RichEditor initialContent={'First paragraph\n\nSecond paragraph'} autoFocus={false} ariaLabel="Body" />
    )
    const { editor } = screen.getByLabelText<TiptapEditorHTMLElement>('Body')
    expect.assert(editor)

    act(() => {
      editor
        .chain()
        .setTextSelection(editor.state.doc.content.size)
        .insertContent({ type: 'yamlFrontMatter', attrs: { content: 'status: inline\n---' } })
        .run()
    })

    const inlineValue = await screen.findByRole('button', { name: 'inline' })
    const host = container.querySelector<HTMLElement>('[data-front-matter-host]')!
    const proseMirror = container.querySelector<HTMLElement>('.ProseMirror')!
    expect(host).not.toContainElement(inlineValue)
    expect(proseMirror).toContainElement(inlineValue)
  })

  it('applies read-mode text selection styles to the portaled front-matter host', async () => {
    const { container } = render(
      <RichEditor
        initialContent={'---\nstatus: draft\n---\n\nBody'}
        editable={false}
        autoFocus={false}
        ariaLabel="Body"
      />
    )
    await screen.findByRole('button', { name: 'draft' })
    const host = container.querySelector<HTMLElement>('[data-front-matter-host]')!
    expect(host).toHaveAttribute('data-readonly', 'true')

    const css = Array.from(document.styleSheets)
      .flatMap((sheet) => Array.from(sheet.cssRules).map((rule) => rule.cssText))
      .join('\n')
    expect(css).toMatch(/\[data-front-matter-host\]\[data-readonly=["']true["']\][^{]*\{[^}]*user-select:\s*text/)
  })
})
