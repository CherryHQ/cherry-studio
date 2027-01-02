import { renderHook, waitFor } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import i18n, { initI18n } from '@renderer/i18n/resolver'

import { byTopic, editedText } from '../minutesText'
import { useMinutesLanguage, wordsFor } from '../useMinutesLanguage'

const names = (speakerId: string) => ({ one: 'Speaker 1', twelve: 'Speaker 12' })[speakerId] ?? '?'

describe('editedText', () => {
  it('keeps the longest name that was there, and never a part of another', () => {
    const before = [{ speakerId: 'twelve' }, ' asks ', { speakerId: 'one' }]
    expect(editedText('Speaker 1 answers Speaker 12', before, names)).toEqual([
      { speakerId: 'one' },
      ' answers ',
      { speakerId: 'twelve' }
    ])
    expect(editedText('Speaker 12 answers', [{ speakerId: 'one' }], names)).toEqual(['Speaker 12 answers'])
  })

  it('takes a name that someone wrote as plain text', () => {
    expect(editedText('Speaker 1 answers', ['They answer'], names)).toEqual(['Speaker 1 answers'])
  })
})

describe('byTopic', () => {
  it('puts points without a topic first, or they would seem to belong to the last one', () => {
    const point = (id: string, topic?: string) => ({ id, text: [id], sources: [], ...(topic && { topic: [topic] }) })
    expect(byTopic([point('a', 'Lockers'), point('b'), point('c', 'Lockers')], names)).toEqual([
      { topic: '', points: [point('b')] },
      { topic: 'Lockers', points: [point('a', 'Lockers'), point('c', 'Lockers')] }
    ])
  })
})

describe('wordsFor', () => {
  it.each([
    ['zh', 'zh-CN'],
    ['zh-Hant', 'zh-TW'],
    ['en-GB', 'en-US'],
    ['pt-BR', 'pt-PT'],
    ['fi', 'en-US']
  ])('finds headings for %s', (spoken, words) => expect(wordsFor(spoken)).toBe(words))
})

describe('useMinutesLanguage', () => {
  it('has no words for anybody before they are loaded, or a heading would be in another language', async () => {
    await initI18n()
    await i18n.changeLanguage('en-US')
    const seen = new Set<string>()
    const { result } = renderHook(() => {
      const both = [useMinutesLanguage('fr-FR'), useMinutesLanguage('fr-FR')]
      for (const t of both) if (t) seen.add(t('interpretation.minutes.section.tasks'))
      return both
    })
    await waitFor(() => expect(result.current.every(Boolean)).toBe(true))
    expect([...seen]).toEqual(['Tâches'])
  })
})
