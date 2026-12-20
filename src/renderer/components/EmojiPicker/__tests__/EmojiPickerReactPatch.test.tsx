import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import EmojiPickerReact, { Categories, EmojiStyle, SuggestionMode } from 'emoji-picker-react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { BLOCKED_EMOJI_IDS, convertEmojiRecords } from '../emojiData'

const require = createRequire(import.meta.url)
const productionEntry = join(dirname(require.resolve('emoji-picker-react')), 'emoji-picker-react.cjs.production.min.js')
const ProductionEmojiPickerReact = (require(productionEntry) as { default: typeof EmojiPickerReact }).default

vi.stubGlobal(
  'IntersectionObserver',
  class IntersectionObserver {
    constructor(private readonly callback: IntersectionObserverCallback) {}

    observe(target: Element) {
      this.callback(
        [
          {
            intersectionRatio: 1,
            isIntersecting: true,
            target
          } as IntersectionObserverEntry
        ],
        this as unknown as globalThis.IntersectionObserver
      )
    }

    disconnect() {}
    unobserve() {}
    takeRecords() {
      return []
    }
  }
)

describe('emoji-picker-react controlled props patch', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  it('shows an unclipped empty prompt when the localized catalog has no selectable matches', async () => {
    const emojiData = convertEmojiRecords([
      { annotation: 'Taiwan', emoji: '🇹🇼', group: 9, order: 1, version: 2 },
      { annotation: 'South Korea', emoji: '🇰🇷', group: 9, order: 2, version: 2 }
    ])
    render(<EmojiPickerReact emojiData={emojiData} emojiStyle={EmojiStyle.NATIVE} />)

    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Taiwan' } })

    const prompt = await screen.findByText('No results found')
    expect(prompt).toHaveRole('status')
    // The regression left the prompt in a clipped one-pixel box.
    const style = getComputedStyle(prompt)
    expect(style.clipPath || 'none').toBe('none')
    expect(style.width).not.toBe('1px')
  })

  it.each([
    { entry: 'default entry', Picker: EmojiPickerReact },
    { entry: 'production CJS', Picker: ProductionEmojiPickerReact }
  ])(
    'announces zero selectable matches in the bundled catalog and keeps focus in search ($entry)',
    async ({ Picker }) => {
      const user = userEvent.setup()
      const onEmojiClick = vi.fn()
      render(
        <Picker
          categories={[{ category: Categories.FLAGS, name: 'Flags' }]}
          emojiStyle={EmojiStyle.NATIVE}
          hiddenEmojis={BLOCKED_EMOJI_IDS}
          skinTonesDisabled
          onEmojiClick={onEmojiClick}
        />
      )

      const search = screen.getByRole('textbox')
      await user.click(search)
      fireEvent.change(search, { target: { value: 'Taiwan' } })

      expect(await screen.findByRole('status')).toHaveTextContent('No results found')
      await user.keyboard('{ArrowDown}{Enter}')
      expect(search).toHaveFocus()
      expect(onEmojiClick).not.toHaveBeenCalled()

      fireEvent.change(search, { target: { value: 'South Korea' } })
      const status = screen.getByRole('status')
      await waitFor(() => expect(status).toHaveTextContent(/^1 result found\./))
      expect(getComputedStyle(status).clipPath).toBe('inset(50%)')
    }
  )

  it('renders the controlled native emoji list instead of vendor local storage', async () => {
    localStorage.setItem('epr_suggested', JSON.stringify([{ unified: '1f916', original: '1f916', count: 1 }]))

    render(
      <EmojiPickerReact
        categories={[{ category: Categories.SUGGESTED, name: 'Recently Used' }]}
        emojiStyle={EmojiStyle.NATIVE}
        previewConfig={{ showPreview: false }}
        searchDisabled
        skinTonesDisabled
        suggestedEmojis={['🧠', '📁']}
        suggestedEmojisMode={SuggestionMode.RECENT}
      />
    )

    const suggestedCategory = await screen.findByRole('listitem', { name: 'Recently Used' })

    expect(within(suggestedCategory).getByText('🧠')).toBeInTheDocument()
    expect(within(suggestedCategory).getByText('📁')).toBeInTheDocument()
    expect(within(suggestedCategory).queryByText('🤖')).not.toBeInTheDocument()
  })

  it('uses zero-padded vendor unified IDs for BMP and keycap emojis', async () => {
    render(
      <EmojiPickerReact
        categories={[{ category: Categories.SUGGESTED, name: 'Recently Used' }]}
        emojiStyle={EmojiStyle.NATIVE}
        previewConfig={{ showPreview: false }}
        searchDisabled
        skinTonesDisabled
        suggestedEmojis={['©️', '#️⃣']}
        suggestedEmojisMode={SuggestionMode.RECENT}
      />
    )

    const suggestedCategory = await screen.findByRole('listitem', { name: 'Recently Used' })

    expect(within(suggestedCategory).getByText('©️')).toHaveAttribute('data-unified', '00a9-fe0f')
    expect(within(suggestedCategory).getByText('#️⃣')).toHaveAttribute('data-unified', '0023-fe0f-20e3')
  })

  it('updates the controlled list when Cherry recent emojis change', async () => {
    const picker = (suggestedEmojis: string[]) => (
      <EmojiPickerReact
        categories={[{ category: Categories.SUGGESTED, name: 'Recently Used' }]}
        emojiStyle={EmojiStyle.NATIVE}
        previewConfig={{ showPreview: false }}
        searchDisabled
        skinTonesDisabled
        suggestedEmojis={suggestedEmojis}
        suggestedEmojisMode={SuggestionMode.RECENT}
      />
    )
    const view = render(picker(['🧠']))
    const suggestedCategory = await screen.findByRole('listitem', { name: 'Recently Used' })

    expect(within(suggestedCategory).getByText('🧠')).toBeInTheDocument()

    view.rerender(picker(['📁', '🧠']))

    await waitFor(() => {
      expect(within(suggestedCategory).getByText('📁')).toBeInTheDocument()
    })
  })

  it('updates the controlled hidden emoji list after rerender', async () => {
    const suggestedEmojis = ['🐦‍🔥']
    const picker = (hiddenEmojis: string[]) => (
      <EmojiPickerReact
        categories={[{ category: Categories.SUGGESTED, name: 'Recently Used' }]}
        emojiStyle={EmojiStyle.NATIVE}
        hiddenEmojis={hiddenEmojis}
        previewConfig={{ showPreview: false }}
        searchDisabled
        skinTonesDisabled
        suggestedEmojis={suggestedEmojis}
        suggestedEmojisMode={SuggestionMode.RECENT}
      />
    )
    const view = render(picker([]))
    const suggestedCategory = await screen.findByRole('listitem', { name: 'Recently Used' })

    expect(within(suggestedCategory).getByText('🐦‍🔥')).toBeInTheDocument()

    view.rerender(picker(['1f426-200d-1f525']))

    await waitFor(() => {
      expect(within(suggestedCategory).queryByText('🐦‍🔥')).not.toBeInTheDocument()
    })
  })

  it('updates the controlled hidden emoji list through the production CJS entry', async () => {
    const picker = (hiddenEmojis: string[]) => (
      <ProductionEmojiPickerReact
        categories={[{ category: Categories.SMILEYS_PEOPLE, name: 'Smileys' }]}
        emojiStyle={EmojiStyle.NATIVE}
        hiddenEmojis={hiddenEmojis}
        previewConfig={{ showPreview: false }}
        searchDisabled
        skinTonesDisabled
      />
    )
    const view = render(picker([]))
    const smileysCategory = await screen.findByRole('listitem', { name: 'Smileys' })

    expect(within(smileysCategory).getByText('😀')).toBeInTheDocument()

    view.rerender(picker(['1f600']))

    await waitFor(() => {
      expect(within(smileysCategory).queryByText('😀')).not.toBeInTheDocument()
    })
  })

  it('does not write vendor local storage when controlled suggestions are selected', async () => {
    const onEmojiClick = vi.fn()

    render(
      <EmojiPickerReact
        categories={[{ category: Categories.SUGGESTED, name: 'Recently Used' }]}
        emojiStyle={EmojiStyle.NATIVE}
        previewConfig={{ showPreview: false }}
        searchDisabled
        skinTonesDisabled
        suggestedEmojis={['🧠']}
        suggestedEmojisMode={SuggestionMode.RECENT}
        onEmojiClick={onEmojiClick}
      />
    )

    const suggestedCategory = await screen.findByRole('listitem', { name: 'Recently Used' })
    fireEvent.click(within(suggestedCategory).getByText('🧠').closest('button')!)

    expect(onEmojiClick).toHaveBeenCalledTimes(1)
    expect(localStorage.getItem('epr_suggested')).toBeNull()
  })

  it('renders bundled emojis added after Emoji 13 when no version cap is set', async () => {
    render(
      <EmojiPickerReact
        categories={[{ category: Categories.SUGGESTED, name: 'Recently Used' }]}
        emojiStyle={EmojiStyle.NATIVE}
        previewConfig={{ showPreview: false }}
        searchDisabled
        skinTonesDisabled
        suggestedEmojis={['🐦‍🔥']}
        suggestedEmojisMode={SuggestionMode.RECENT}
      />
    )

    const suggestedCategory = await screen.findByRole('listitem', { name: 'Recently Used' })
    expect(within(suggestedCategory).getByText('🐦‍🔥')).toHaveAttribute('data-unified', '1f426-200d-1f525')
  })

  it('renders Emoji 17 supplied by the v1 data adapter', async () => {
    const emojiData = convertEmojiRecords([
      {
        annotation: 'distorted face',
        emoji: '🫪',
        group: 0,
        order: 1,
        tags: ['anxiety', 'surprised'],
        version: 17
      }
    ])

    render(
      <EmojiPickerReact
        categories={[{ category: Categories.SUGGESTED, name: 'Recently Used' }]}
        emojiData={emojiData}
        emojiStyle={EmojiStyle.NATIVE}
        previewConfig={{ showPreview: false }}
        searchDisabled
        skinTonesDisabled
        suggestedEmojis={['🫪']}
        suggestedEmojisMode={SuggestionMode.RECENT}
      />
    )

    const suggestedCategory = await screen.findByRole('listitem', { name: 'Recently Used' })
    expect(within(suggestedCategory).getByText('🫪')).toHaveAttribute('data-unified', '1faea')
  })
})
