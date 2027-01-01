import { MockUseCacheUtils } from '@test-mocks/renderer/useCache'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import i18n from '@renderer/i18n/resolver'

import { LanguageMenu } from '../LanguageMenu'

vi.unmock('@cherrystudio/ui')

const MANY = ['zh', 'en', 'yue', 'ja', 'ko', 'de', 'fr', 'es', 'pt', 'it', 'ru', 'ar']
const onChange = vi.fn()

const open = async (languages: readonly string[], value = 'zh') => {
  const { unmount } = render(
    <LanguageMenu label="First language" languages={languages} value={value} onChange={onChange} />
  )
  await userEvent.click(screen.getByLabelText(/^First language: /))
  return unmount
}
const choose = async (name: string) => {
  const close = await open(MANY)
  await userEvent.click(screen.getByRole('option', { name }))
  close()
}
const options = () => screen.getAllByRole('option').map(({ textContent }) => textContent)
const search = (text: string) => userEvent.type(screen.getByPlaceholderText('Search'), text)

beforeAll(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  )
  Element.prototype.hasPointerCapture = () => false
  Element.prototype.scrollIntoView = vi.fn()
})
beforeEach(async () => {
  onChange.mockReset()
  MockUseCacheUtils.resetMocks()
  await i18n.changeLanguage('en-US')
})

describe('LanguageMenu', () => {
  it('lists a few languages as they come, without a search field', async () => {
    await open(['zh', 'en'])
    expect(options()).toEqual(['Chinese', 'English'])
    expect(screen.queryByPlaceholderText('Search')).toBeNull()
    await userEvent.click(screen.getByRole('option', { name: 'English' }))
    expect(onChange).toHaveBeenCalledWith('en')
  })

  it('lists common languages first and the others by name, with what their speakers call them', async () => {
    await open(MANY)
    expect(options()).toEqual([
      'Chinese中文',
      'English',
      'Japanese日本語',
      'Korean한국어',
      'Arabicالعربية',
      'Cantonese粵語',
      'Frenchfrançais',
      'GermanDeutsch',
      'Italianitaliano',
      'Portugueseportuguês',
      'Russianрусский',
      'Spanishespañol'
    ])
  })

  it('lists the languages that somebody chose before the common ones, the latest first', async () => {
    await choose('Russian русский')
    await choose('English')
    await open(MANY)
    expect(options().slice(0, 6)).toEqual([
      'English',
      'Russianрусский',
      'Chinese中文',
      'Japanese日本語',
      'Korean한국어',
      'Arabicالعربية'
    ])
    expect(options()).toHaveLength(MANY.length)
  })

  it('remembers what was chosen from a short menu, and only the last five', async () => {
    MockUseCacheUtils.setPersistCacheValue('ui.interpretation.recent_languages', ['de', 'fr', 'es', 'pt', 'it'])
    const close = await open(['zh', 'en'])
    await userEvent.click(screen.getByRole('option', { name: 'English' }))
    close()
    expect(MockUseCacheUtils.getPersistCacheValue('ui.interpretation.recent_languages')).toEqual([
      'en',
      'de',
      'fr',
      'es',
      'pt'
    ])
  })

  it('keeps the current language near the top, and leaves out recent ones that are not on offer', async () => {
    MockUseCacheUtils.setPersistCacheValue('ui.interpretation.recent_languages', ['uk'])
    await open(MANY, 'es')
    expect(options().slice(0, 2)).toEqual(['Spanishespañol', 'Chinese中文'])
    expect(options()).toHaveLength(MANY.length)
  })

  it.each([
    ['its name in the app', 'germ', 'GermanDeutsch'],
    ['its own name', '日本', 'Japanese日本語'],
    ['its own name without accents', 'francais', 'Frenchfrançais'],
    ['its tag', 'yue', 'Cantonese粵語']
  ])('finds a language by %s', async (_by, text, found) => {
    await open(MANY)
    await search(text)
    expect(options()).toEqual([found])
  })

  it('finds a language by its English name in another app language', async () => {
    await i18n.changeLanguage('zh-CN')
    render(<LanguageMenu label="语言" languages={MANY} value="zh" onChange={onChange} />)
    await userEvent.click(screen.getByLabelText('语言: 中文'))
    await userEvent.type(screen.getByPlaceholderText('搜索'), 'korean')
    expect(options()).toEqual(['韩语한국어'])
  })

  it('is used with the keyboard alone', async () => {
    await open(MANY)
    await search('rus')
    await userEvent.keyboard('{Enter}')
    expect(onChange).toHaveBeenCalledWith('ru')
    expect(screen.queryByRole('option')).toBeNull()
  })

  it.each([
    ['a few', ['zh', 'en'], false],
    ['many', MANY, true]
  ])(
    'opens while a choice has to wait, but lets nobody choose among %s languages',
    async (_how, languages, searched) => {
      const menu = (busy: boolean) => (
        <LanguageMenu label="First language" languages={languages} value="zh" onChange={onChange} busy={busy} />
      )
      const { rerender } = render(menu(false))
      const button = screen.getByLabelText('First language: Chinese')
      button.focus()
      rerender(menu(true))
      expect(button).toHaveFocus()

      await userEvent.keyboard('{Enter}')
      expect(options()).toHaveLength(languages.length)
      for (const option of screen.getAllByRole('option')) expect(option).toHaveAttribute('aria-disabled', 'true')
      if (searched) await search('engl')
      else await userEvent.keyboard('{ArrowDown}')
      await userEvent.keyboard('{Enter}')
      await userEvent.click(screen.getByRole('option', { name: 'English' }), { pointerEventsCheck: 0 })
      expect(onChange).not.toHaveBeenCalled()
      expect(MockUseCacheUtils.getPersistCacheValue('ui.interpretation.recent_languages')).toEqual([])

      rerender(menu(false))
      await userEvent.click(screen.getByRole('option', { name: 'English' }))
      expect(onChange).toHaveBeenCalledExactlyOnceWith('en')
      expect(button).toHaveFocus()
    }
  )

  it('says when no language matches', async () => {
    await open(MANY)
    await search('klingon')
    expect(screen.getByText('No results')).toBeVisible()
    expect(screen.queryByRole('option')).toBeNull()
  })
})
