import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import i18n from '@renderer/i18n/resolver'

import { LanguageMenu } from '../LanguageMenu'

vi.unmock('@cherrystudio/ui')

const MANY = ['zh', 'en', 'yue', 'ja', 'ko', 'de', 'fr', 'es', 'pt', 'it', 'ru', 'ar']
const onChange = vi.fn()

const open = async (languages: readonly string[]) => {
  render(<LanguageMenu label="First language" languages={languages} value="zh" onChange={onChange} />)
  await userEvent.click(screen.getByLabelText('First language: Chinese'))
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

  it('lists many languages by name, with what their speakers call them', async () => {
    await open(MANY)
    expect(options().slice(0, 4)).toEqual(['Arabicالعربية', 'Cantonese粵語', 'Chinese中文', 'English'])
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

  it('says when no language matches', async () => {
    await open(MANY)
    await search('klingon')
    expect(screen.getByText('No results')).toBeVisible()
    expect(screen.queryByRole('option')).toBeNull()
  })
})
