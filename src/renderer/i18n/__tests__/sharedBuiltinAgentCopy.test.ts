import { describe, expect, it } from 'vitest'

const catalogs = import.meta.glob<Record<string, string>>('../locales/*.json', { eager: true, import: 'default' })

/** Shown whichever built-in Agent handles the conversation, so they must not name one of them. */
const SHARED_KEYS = [
  'agent.builtin.cherry_support.diagnostics.prepared',
  'agent.builtin.cherry_support.diagnostics.review',
  'settings.about.feedback.agent.title',
  'settings.about.feedback.agent.description',
  'settings.about.feedback.agent_error'
]

describe('messages shared by Cherry Assistant and Cherry Support', () => {
  it.each(Object.entries(catalogs))('name neither Agent in %s', (_path, catalog) => {
    for (const key of SHARED_KEYS) {
      expect(catalog[key], key).toBeTruthy()
      expect(catalog[key].replaceAll('Cherry Studio', ''), key).not.toContain('Cherry')
    }
  })
})
