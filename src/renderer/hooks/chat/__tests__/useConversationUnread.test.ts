import { expect, it, vi } from 'vitest'

vi.unmock('@data/CacheService')

it('persists distinct manual marks across restart and clears only the requested conversations', async ({
  onTestFinished
}) => {
  const original = localStorage.getItem('cs_cache_persist')
  onTestFinished(() => {
    if (original === null) localStorage.removeItem('cs_cache_persist')
    else localStorage.setItem('cs_cache_persist', original)
  })
  const { cacheService, CacheService } = await import('@data/CacheService')
  const { markConversationUnread, clearConversationUnread, clearConversationsUnread } =
    await import('../useConversationUnread')
  const key = 'ui.chat.unread_topic_ids'
  const changed = vi.fn()
  const unsubscribe = cacheService.subscribe(key, changed)
  markConversationUnread('topic', 'a')
  markConversationUnread('topic', 'a')
  expect(changed).toHaveBeenCalledTimes(1)
  unsubscribe()
  markConversationUnread('session', 'a')
  markConversationUnread('topic', 'b')
  markConversationUnread('topic', 'c')
  markConversationUnread('topic', 'd')
  clearConversationUnread('topic', 'a')
  clearConversationsUnread('topic', ['b', 'd'])
  expect(cacheService.getPersist(key)).toEqual(['c'])
  window.dispatchEvent(new Event('beforeunload'))
  cacheService.cleanup()
  const restarted = new CacheService()
  expect(restarted.getPersist(key)).toEqual(['c'])
  expect(restarted.getPersist('ui.agent.unread_session_ids')).toEqual(['a'])
})
