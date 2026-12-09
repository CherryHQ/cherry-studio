import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

/**
 * AC6 of the message chrome display options spec (Refs #12917): every new
 * settings string exists in all 18 locale files.
 */
const CHROME_KEYS = [
  'settings.messages.chrome.avatar.assistant',
  'settings.messages.chrome.avatar.user',
  'settings.messages.chrome.background.assistant',
  'settings.messages.chrome.background.user',
  'settings.messages.chrome.hint',
  'settings.messages.chrome.label',
  'settings.messages.chrome.provider_name',
  'settings.messages.chrome.sample_assistant',
  'settings.messages.chrome.sample_provider',
  'settings.messages.chrome.sample_user',
  'settings.messages.chrome.timestamp.assistant',
  'settings.messages.chrome.timestamp.user',
  'settings.messages.chrome.use_message_style'
]

const localesDir = join(__dirname, '..', 'locales')
const localeFiles = readdirSync(localesDir).filter((file) => file.endsWith('.json'))

describe('message chrome locale coverage', () => {
  it('covers all 18 locales', () => {
    expect(localeFiles).toHaveLength(18)
  })

  it.each(localeFiles)('%s has every message chrome string', (file) => {
    const entries = JSON.parse(readFileSync(join(localesDir, file), 'utf-8')) as Record<string, string>
    for (const key of CHROME_KEYS) {
      expect(entries[key], `${file} is missing ${key}`).toBeTruthy()
    }
  })
})
