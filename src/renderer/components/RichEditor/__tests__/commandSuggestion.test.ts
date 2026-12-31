import { describe, expect, it } from 'vitest'

import i18n from '@renderer/i18n/resolver'

import { commandSuggestion, createCommandSuggestion } from '../command'

describe('commandSuggestion render', () => {
  it('omits the image command when images are disabled', async () => {
    const suggestion = createCommandSuggestion({ enableImageInsertion: false })
    const items = (await suggestion.items?.({ query: 'image' } as never)) ?? []

    expect(items.some((item) => item.id === 'image')).toBe(false)
  })

  it('hides configured commands without changing the shared command registry', async () => {
    const suggestion = createCommandSuggestion({ disabledCommands: ['inlineMath'] })
    const configuredItems = (await suggestion.items?.({ query: 'equation' } as never)) ?? []
    const defaultItems = (await commandSuggestion.items?.({ query: 'equation' } as never)) ?? []

    expect(configuredItems.some((item) => item.id === 'inlineMath')).toBe(false)
    expect(configuredItems.some((item) => item.id === 'blockMath')).toBe(true)
    expect(defaultItems.some((item) => item.id === 'inlineMath')).toBe(true)
  })

  it('matches commands by their localized title, keeps a locale-independent order, and still matches English', async () => {
    const previousLanguage = i18n.language
    await i18n.changeLanguage('zh-CN')
    try {
      const localizedItems = (await commandSuggestion.items?.({ query: '标题' } as never)) ?? []
      const englishItems = (await commandSuggestion.items?.({ query: 'heading' } as never)) ?? []

      expect(localizedItems.map((item) => item.id)).toEqual(['heading1', 'heading2', 'heading3'])
      expect(englishItems.map((item) => item.id)).toEqual(expect.arrayContaining(['heading1', 'heading2', 'heading3']))
    } finally {
      await i18n.changeLanguage(previousLanguage)
    }
  })

  it.each([
    ['italik', 'italic'],
    ['İtalik', 'italic'],
    ['İTALİK', 'italic'],
    ['italic', 'italic'],
    ['ITALIC', 'italic'],
    ['inline code', 'inlineCode'],
    ['ALINTI', 'blockquote']
  ])('matches %s to %s in Turkish', async (query, commandId) => {
    const previousLanguage = i18n.language
    await i18n.changeLanguage('tr-TR')
    try {
      const items = (await commandSuggestion.items?.({ query } as never)) ?? []

      expect(items.map((item) => item.id)).toContain(commandId)
    } finally {
      await i18n.changeLanguage(previousLanguage)
    }
  })

  it('ranks a Turkish title match before a description match', async () => {
    const previousLanguage = i18n.language
    await i18n.changeLanguage('tr-TR')
    try {
      const items = (await commandSuggestion.items?.({ query: 'İŞ' } as never)) ?? []
      const ids = items.map((item) => item.id)

      expect(ids[0]).toBe('bulletList')
      expect(ids).toContain('bold')
    } finally {
      await i18n.changeLanguage(previousLanguage)
    }
  })

  it.each([
    ['İtalik', 'italic'],
    ['Satır İçi Kod', 'inlineCode']
  ])('ranks %s first after default lowercasing in Turkish', async (title, commandId) => {
    const previousLanguage = i18n.language
    await i18n.changeLanguage('tr-TR')
    try {
      const items = (await commandSuggestion.items?.({ query: title.toLowerCase() } as never)) ?? []
      const ids = items.map((item) => item.id)

      expect(ids[0]).toBe(commandId)
    } finally {
      await i18n.changeLanguage(previousLanguage)
    }
  })

  it('matches İTALİK after default lowercasing introduces two combining dots', async () => {
    const previousLanguage = i18n.language
    await i18n.changeLanguage('tr-TR')
    try {
      const items = (await commandSuggestion.items?.({ query: 'İTALİK'.toLowerCase() } as never)) ?? []

      expect(items.map((item) => item.id)).toContain('italic')
    } finally {
      await i18n.changeLanguage(previousLanguage)
    }
  })

  it('ranks a Turkish title match before a description match after default lowercasing of İŞ', async () => {
    const previousLanguage = i18n.language
    await i18n.changeLanguage('tr-TR')
    try {
      const items = (await commandSuggestion.items?.({ query: 'İŞ'.toLowerCase() } as never)) ?? []
      const ids = items.map((item) => item.id)

      expect(ids[0]).toBe('bulletList')
      expect(ids).toContain('bold')
    } finally {
      await i18n.changeLanguage(previousLanguage)
    }
  })

  it('distinguishes i with a combining dot from plain i in English', async () => {
    const previousLanguage = i18n.language
    await i18n.changeLanguage('en-US')
    try {
      const dottedItems = (await commandSuggestion.items?.({ query: 'i\u0307talic' } as never)) ?? []
      const plainItems = (await commandSuggestion.items?.({ query: 'italic' } as never)) ?? []

      expect(dottedItems.map((item) => item.id)).toEqual([])
      expect(plainItems.map((item) => item.id)).toContain('italic')
    } finally {
      await i18n.changeLanguage(previousLanguage)
    }
  })

  it('uses English command text after switching from Turkish to English', async () => {
    const previousLanguage = i18n.language
    await i18n.changeLanguage('tr-TR')
    try {
      const beforeSwitch = (await commandSuggestion.items?.({ query: 'italik' } as never)) ?? []
      await i18n.changeLanguage('en-US')
      const turkishItems = (await commandSuggestion.items?.({ query: 'italik' } as never)) ?? []
      const englishItems = (await commandSuggestion.items?.({ query: 'italic' } as never)) ?? []

      expect(beforeSwitch.map((item) => item.id)).toContain('italic')
      expect(turkishItems).toEqual([])
      expect(englishItems.map((item) => item.id)).toContain('italic')
    } finally {
      await i18n.changeLanguage(previousLanguage)
    }
  })
})
