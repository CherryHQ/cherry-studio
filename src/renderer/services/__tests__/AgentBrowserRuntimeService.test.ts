import { MockCacheUtils } from '@test-mocks/renderer/CacheService'
import { mockPreferenceService, mockPreferenceState } from '@test-mocks/renderer/PreferenceService'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { cacheService } from '@renderer/data/CacheService'
import { streamDispatchService } from '@renderer/services/aiTransport'
import { WebviewSecurityProfile } from '@shared/utils/webviewSecurity'

import { AgentBrowserRuntimeService } from '../AgentBrowserRuntimeService'

// These cases protect retained page state and selection from unrelated open/navigation requests.
describe('conversation browser pages', () => {
  const runtime = new AgentBrowserRuntimeService('topic')
  beforeEach(() => {
    mockPreferenceService._resetMockState()
    MockCacheUtils.setInitialState({ persist: [] })
    runtime.declare('one', 'app-one')
    runtime.declare('two', 'app-two')
  })
  afterEach(() => runtime.dispose())

  it.each(['agent', 'topic'] as const)('uses the configured start page only for manual %s page creation', (scope) => {
    const browser = new AgentBrowserRuntimeService(scope)
    browser.declare('conversation', 'app-tab')
    mockPreferenceState.set('app.browser.start_page.mode', 'custom')
    mockPreferenceState.set('app.browser.start_page.custom_url', 'HTTPS://Home.test:443/start')
    try {
      const home = browser.openStartPage('conversation')
      expect(browser.get('conversation', home)?.sourceUrl).toBe('https://home.test/start')
      browser.openPage('conversation', 'https://explicit.test/')
      expect(browser.get('conversation')?.sourceUrl).toBe('https://explicit.test/')
      browser.openPage('conversation', 'about:blank')
      expect(browser.get('conversation')?.sourceUrl).toBe('about:blank')
      expect(browser.get('conversation', home)?.sourceUrl).toBe('https://home.test/start')
    } finally {
      browser.dispose()
    }
  })

  it('remembers only the selected ordinary page in last-page mode and keeps conversation scopes separate', () => {
    mockPreferenceState.set('app.browser.start_page.mode', 'last')
    MockCacheUtils.setInitialState({
      persist: [['ui.browser.last_urls', { 'topic:one': 'https://topic.test/', 'agent:one': 'https://agent.test/' }]]
    })
    const first = runtime.openStartPage('one')!
    expect(runtime.get('one')?.sourceUrl).toBe('https://topic.test/')
    const background = runtime.openPage('one', 'https://background.test/', undefined, { activate: false })!
    runtime.update('one', { url: 'https://background.test/changed' }, background)
    expect(cacheService.getPersist('ui.browser.last_urls')['topic:one']).toBe('https://topic.test/')
    runtime.update('one', { url: 'https://topic.test/path?token=secret&lang=en#section', ready: true }, first)
    expect(cacheService.getPersist('ui.browser.last_urls')).toEqual({
      'topic:one': 'https://topic.test/path?lang=en#section',
      'agent:one': 'https://agent.test/'
    })
    runtime.update('one', { url: 'file:///workspace/index.html' }, first)
    expect(cacheService.getPersist('ui.browser.last_urls')['topic:one']).toBe('https://topic.test/path?lang=en#section')
  })

  it('keeps independent state when switching pages and conversations', () => {
    const first = runtime.openPage('one', 'https://example.com/docs')!
    runtime.update('one', { title: 'Docs', ready: true }, first)
    const second = runtime.openPage('one', 'https://example.com/app')!
    runtime.update('one', { title: 'App', executing: true }, second)
    runtime.activate('one', first)
    runtime.openPage('two', 'https://other.example/')
    expect(runtime.get('one')).toMatchObject({ pageId: first, title: 'Docs', ready: true })
    expect(runtime.get('one', second)).toMatchObject({ title: 'App', executing: true })
    expect(runtime.getPages('two')).toHaveLength(1)
    runtime.activate('one', runtime.get('two')!.pageId)
    expect(runtime.get('one')?.pageId).toBe(first)
  })

  it('reuses a matching link while explicit new-page requests allow duplicates', () => {
    const first = runtime.openPage('one', 'https://example.com/')
    runtime.openPage('one', 'https://other.example/')
    expect(runtime.openPage('one', 'https://example.com/')).toBe(first)
    expect(runtime.getPages('one')).toHaveLength(2)
    runtime.openPage('one', 'https://example.com/', undefined, { reuse: false })
    expect(runtime.getPages('one')).toHaveLength(3)
  })

  it('reuses a redirected tab when clicking the original link again', () => {
    const redirected = runtime.openPage('one', 'https://developer.mozilla.org/docs/Web/JavaScript')!
    runtime.update('one', { url: 'https://developer.mozilla.org/en-US/docs/Web/JavaScript', ready: true }, redirected)
    const other = runtime.openPage('one', 'https://other.example/')!
    expect(runtime.get('one')?.pageId).toBe(other)

    expect(runtime.openPage('one', 'https://developer.mozilla.org/docs/Web/JavaScript')).toBe(redirected)
    expect(runtime.get('one')?.pageId).toBe(redirected)
    expect(runtime.getPages('one')).toHaveLength(2)

    runtime.activate('one', other)
    expect(runtime.openPage('one', 'https://developer.mozilla.org/en-US/docs/Web/JavaScript')).toBe(redirected)
    expect(runtime.get('one')?.pageId).toBe(redirected)
    expect(runtime.getPages('one')).toHaveLength(2)

    runtime.navigate('one', redirected, 'https://example.com/manual')
    runtime.update('one', { url: 'https://example.com/manual' }, redirected)
    const reopened = runtime.openPage('one', 'https://developer.mozilla.org/docs/Web/JavaScript')
    expect(reopened).not.toBe(redirected)
    expect(runtime.getPages('one')).toHaveLength(3)
  })

  it('does not reuse a tab that navigated to another page inside the webview after loading', () => {
    const tab = runtime.openPage('one', 'https://developer.mozilla.org/docs/Web/JavaScript')!
    runtime.update('one', { url: 'https://developer.mozilla.org/en-US/docs/Web/JavaScript', ready: true }, tab)

    // User follows a hyperlink inside the loaded webview to another page.
    runtime.update('one', { url: 'https://developer.mozilla.org/en-US/docs/Web/HTML' }, tab)

    const reopened = runtime.openPage('one', 'https://developer.mozilla.org/docs/Web/JavaScript')
    expect(reopened).not.toBe(tab)
    expect(runtime.get('one', tab)?.url).toBe('https://developer.mozilla.org/en-US/docs/Web/HTML')
    expect(runtime.getPages('one')).toHaveLength(2)
  })

  it('preserves entryUrl across a redirect after navigate() on a ready tab and clears it on later in-webview navigation', () => {
    const tab = runtime.openPage('one', 'https://example.com/start')!
    runtime.update('one', { url: 'https://example.com/start', ready: true }, tab)

    // Explicit navigation on an already-ready tab that redirects to a final URL.
    runtime.navigate('one', tab, 'https://developer.mozilla.org/docs/Web/JavaScript')
    runtime.update('one', { url: 'https://developer.mozilla.org/en-US/docs/Web/JavaScript' }, tab)

    expect(runtime.openPage('one', 'https://developer.mozilla.org/docs/Web/JavaScript')).toBe(tab)
    expect(runtime.getPages('one')).toHaveLength(1)

    // Subsequent in-webview navigation clears entryUrl so reopening the original URL opens a new tab.
    runtime.update('one', { url: 'https://developer.mozilla.org/en-US/docs/Web/HTML' }, tab)
    const reopened = runtime.openPage('one', 'https://developer.mozilla.org/docs/Web/JavaScript')
    expect(reopened).not.toBe(tab)
    expect(runtime.getPages('one')).toHaveLength(2)
  })

  it('does not leave pending entry navigation stuck on no-op navigate(sourceUrl) or clear it on late ready:true', () => {
    const tab = runtime.openPage('one', 'https://developer.mozilla.org/docs/Web/JavaScript')!
    runtime.update('one', { url: 'https://developer.mozilla.org/en-US/docs/Web/JavaScript', ready: true }, tab)

    // Calling navigate() with the same sourceUrl and securityProfile is a no-op in update();
    // it must not leave pendingEntryNavigations set and block clearing entryUrl on the next in-webview navigation.
    runtime.navigate('one', tab, 'https://developer.mozilla.org/docs/Web/JavaScript')
    runtime.update('one', { url: 'https://developer.mozilla.org/en-US/docs/Web/HTML' }, tab)
    const reopened = runtime.openPage('one', 'https://developer.mozilla.org/docs/Web/JavaScript')
    expect(reopened).not.toBe(tab)
    expect(runtime.getPages('one')).toHaveLength(2)

    // On an already-ready tab, a late ready:true before did-navigate must not clear pendingEntryNavigations.
    runtime.navigate('one', tab, 'https://example.com/short')
    runtime.update('one', { title: 'Previous Page', ready: true }, tab)
    runtime.update('one', { url: 'https://example.com/final' }, tab)
    expect(runtime.openPage('one', 'https://example.com/short')).toBe(tab)
  })

  it('does not restore stale entryUrl on a no-op navigate(sourceUrl) after in-webview navigation', () => {
    const tab = runtime.openPage('one', 'https://example.com/a')!
    runtime.update('one', { url: 'https://example.com/a', ready: true, loading: false }, tab)

    // In-webview navigation to B clears entryUrl while sourceUrl remains A.
    runtime.update('one', { url: 'https://example.com/b' }, tab)

    // Re-entering A in the address bar is a no-op in WebviewHost because sourceUrl is still A;
    // it must not restore entryUrl = A while the tab is still displaying B.
    runtime.navigate('one', tab, 'https://example.com/a')
    const reopened = runtime.openPage('one', 'https://example.com/a')
    expect(reopened).not.toBe(tab)
    expect(runtime.get('one', tab)?.url).toBe('https://example.com/b')
    expect(runtime.getPages('one')).toHaveLength(2)
  })

  it('clears pending entryUrl when a navigation stops loading without committing (e.g. download or HTTP 204)', () => {
    const tab = runtime.openPage('one', 'https://example.com/a')!
    runtime.update('one', { url: 'https://example.com/a', ready: true, loading: false }, tab)

    // Address-bar navigation to a download/204 URL starts and stops loading without did-navigate.
    runtime.navigate('one', tab, 'https://example.com/download.zip')
    runtime.update('one', { loading: true, failed: false }, tab)
    runtime.update('one', { loading: false }, tab)

    // Immediately reopening the download URL must not reuse the existing tab.
    expect(runtime.get('one', tab)?.entryUrl).toBeUndefined()
    const reopened = runtime.openPage('one', 'https://example.com/download.zip')
    expect(reopened).not.toBe(tab)
    expect(runtime.getPages('one')).toHaveLength(2)
  })

  it('preserves entryUrl when a navigate() target redirects back to the current URL', () => {
    const tab = runtime.openPage('one', 'https://example.com/a')!
    runtime.update('one', { url: 'https://example.com/a', ready: true, loading: false }, tab)

    // Address-bar navigation to a short URL that redirects back to the already-displayed URL A.
    runtime.navigate('one', tab, 'https://example.com/short')
    runtime.update('one', { loading: true, failed: false }, tab)
    runtime.update('one', { url: 'https://example.com/a' }, tab)
    runtime.update('one', { title: 'Page A' }, tab)
    runtime.update('one', { loading: false }, tab)

    expect(runtime.openPage('one', 'https://example.com/short')).toBe(tab)
    expect(runtime.getPages('one')).toHaveLength(1)

    // Subsequent in-webview navigation to B still clears entryUrl.
    runtime.update('one', { url: 'https://example.com/b' }, tab)
    const reopened = runtime.openPage('one', 'https://example.com/short')
    expect(reopened).not.toBe(tab)
    expect(runtime.getPages('one')).toHaveLength(2)
  })

  it('does not let a same-document history update commit an unrelated pending navigation', () => {
    const tab = runtime.openPage('one', 'https://example.com/a')!
    runtime.update('one', { url: 'https://example.com/a', ready: true, loading: false }, tab)

    // Enter a download URL while page A runs history.replaceState(state, '', location.href).
    runtime.navigate('one', tab, 'https://example.com/download.zip')
    runtime.update('one', { loading: true, failed: false }, tab)
    runtime.update('one', { url: 'https://example.com/a' }, tab, { inPage: true })
    runtime.update('one', { loading: false }, tab)

    expect(runtime.get('one', tab)?.entryUrl).toBeUndefined()
    const reopened = runtime.openPage('one', 'https://example.com/download.zip')
    expect(reopened).not.toBe(tab)
    expect(runtime.getPages('one')).toHaveLength(2)

    // Explicit same-document navigation to the requested hash target still commits the pending entry.
    runtime.navigate('one', tab, 'https://example.com/a#section')
    runtime.update('one', { url: 'https://example.com/a#section' }, tab, { inPage: true })
    runtime.update('one', { loading: false }, tab)
    expect(runtime.get('one', tab)?.entryUrl).toBe('https://example.com/a#section')
    expect(runtime.openPage('one', 'https://example.com/a#section')).toBe(tab)
  })

  it('clears pending entryUrl when a user-initiated navigation supersedes a pending navigation', () => {
    const tab = runtime.openPage('one', 'https://example.com/a')!
    runtime.update('one', { url: 'https://example.com/a', ready: true, loading: false }, tab)

    // User enters slow URL D in the address bar; before D commits, user clicks link B on page A.
    runtime.navigate('one', tab, 'https://example.com/slow-d')
    runtime.update('one', { loading: true, failed: false }, tab)
    runtime.update('one', { title: '', favicon: undefined }, tab, {
      startedNavigationUrl: 'https://example.com/slow-d'
    })
    runtime.update('one', { title: '', favicon: undefined }, tab, {
      startedNavigationUrl: 'https://example.com/b'
    })
    runtime.update('one', { url: 'https://example.com/b' }, tab)
    runtime.update('one', { loading: false }, tab)

    expect(runtime.get('one', tab)?.entryUrl).toBeUndefined()
    const reopened = runtime.openPage('one', 'https://example.com/slow-d')
    expect(reopened).not.toBe(tab)
    expect(runtime.getPages('one')).toHaveLength(2)
  })

  it('clears pending entry when re-entering the displayed URL before a pending navigation commits', () => {
    const tab = runtime.openPage('one', 'https://example.com/a')!
    runtime.update('one', { url: 'https://example.com/a', ready: true, loading: false }, tab)

    // User enters slow URL D, then re-enters displayed URL A before D commits.
    runtime.navigate('one', tab, 'https://example.com/slow-d')
    runtime.update('one', { loading: true, failed: false }, tab)
    runtime.update('one', { title: '', favicon: undefined }, tab, {
      startedNavigationUrl: 'https://example.com/slow-d'
    })
    runtime.navigate('one', tab, 'https://example.com/a')

    // D finishes and commits.
    runtime.update('one', { url: 'https://example.com/slow-d' }, tab)
    runtime.update('one', { loading: false }, tab)

    expect(runtime.get('one', tab)?.entryUrl).toBeUndefined()
    const reopened = runtime.openPage('one', 'https://example.com/a')
    expect(reopened).not.toBe(tab)
    expect(runtime.getPages('one')).toHaveLength(2)
  })

  it('updates an identified preview without replacing or selecting the document', () => {
    const document = runtime.openPage('one', 'https://example.com/docs')
    const preview = runtime.openPage('one', 'http://localhost:5173/', WebviewSecurityProfile.AgentDevPreview, {
      previewKey: 'server',
      activate: false
    })
    runtime.openPage('one', 'http://localhost:5173/login', WebviewSecurityProfile.AgentDevPreview, {
      previewKey: 'server',
      activate: false
    })
    expect(runtime.get('one')?.pageId).toBe(document)
    expect(runtime.getPages('one')).toHaveLength(2)
    expect(runtime.get('one', preview)).toMatchObject({
      sourceUrl: 'http://localhost:5173/login',
      securityProfile: WebviewSecurityProfile.AgentDevPreview
    })
  })

  it('changes authorization only for the navigated page', () => {
    const first = runtime.openPage('one', 'https://example.com/')!
    const second = runtime.openPage('one', 'https://example.com/docs')!
    runtime.navigate('one', first, 'file:///workspace/index.html')
    expect(runtime.get('one', first)?.securityProfile).toBe(WebviewSecurityProfile.AgentHtmlArtifact)
    expect(runtime.get('one', second)?.securityProfile).toBe(WebviewSecurityProfile.AgentBrowser)
    runtime.navigate('one', first, 'https://example.org/')
    expect(runtime.get('one', first)?.securityProfile).toBe(WebviewSecurityProfile.AgentBrowser)
  })

  it('closes a batch while preserving surviving state and choosing the nearest right neighbor', () => {
    const first = runtime.openPage('one', 'https://example.com/first')!
    const selected = runtime.openPage('one', 'https://example.com/selected')!
    const right = runtime.openPage('one', 'https://example.com/right')!
    const last = runtime.openPage('one', 'https://example.com/last')!
    runtime.update('one', { executing: true, ready: true, title: 'Retained' }, right)
    const retained = runtime.get('one', right)
    const other = runtime.openPage('two', 'https://other.test/')!
    runtime.activate('one', selected)
    runtime.closePages('one', [first, selected, last, other])
    expect(runtime.get('one')).toBe(retained)
    expect(runtime.get('one')).toMatchObject({ pageId: right, executing: true, ready: true, title: 'Retained' })
    expect(runtime.get('two')?.pageId).toBe(other)
    runtime.closePages('one', [right])
    expect(runtime.hasSession('one')).toBe(true)
    expect(runtime.get('one')).toBeUndefined()
    expect(runtime.getPages('one')).toEqual([])
  })

  it('chooses adjacent pages on close and keeps the last-page empty state until an explicit open', () => {
    const first = runtime.openPage('one')!
    const second = runtime.openPage('one')!
    const third = runtime.openPage('one')!
    runtime.activate('one', second)
    runtime.closePage('one', second)
    expect(runtime.get('one')?.pageId).toBe(third)
    runtime.closePage('one', third)
    expect(runtime.get('one')?.pageId).toBe(first)
    runtime.closePage('one', first)
    runtime.ensure('one')
    expect(runtime.getPages('one')).toEqual([])
    runtime.navigate('one', first, 'https://example.com/')
    expect(runtime.getPages('one')).toEqual([])
    expect(runtime.openPage('one')).toBeDefined()
  })

  it('preserves an active executing tab and reuses an existing matching tab when opening links', () => {
    const targetId = runtime.openPage('one', 'https://example.com/target')!
    const executingId = runtime.openPage('one', 'https://agent.example/form')!
    runtime.update('one', { executing: true, ready: true }, executingId)

    const otherId = runtime.openPage('one', 'https://example.com/other')!
    expect(otherId).not.toBe(executingId)
    expect(otherId).not.toBe(targetId)
    expect(runtime.get('one')?.pageId).toBe(otherId)
    expect(runtime.get('one', executingId)).toMatchObject({
      sourceUrl: 'https://agent.example/form',
      executing: true
    })
    expect(runtime.getPages('one')).toHaveLength(3)

    const reusedId = runtime.openPage('one', 'https://example.com/target')
    expect(reusedId).toBe(targetId)
    expect(runtime.get('one')?.pageId).toBe(targetId)
    expect(runtime.get('one', otherId)?.sourceUrl).toBe('https://example.com/other')
    expect(runtime.getPages('one')).toHaveLength(3)
  })

  it('releases every page only after the last application tab relinquishes the conversation', async () => {
    vi.mocked(window.api.ipcApi.request).mockResolvedValue({ ok: true, data: false })
    runtime.openPage('one')
    runtime.openPage('one')
    runtime.syncOwners(new Map([['app-two', 'one']]))
    expect(runtime.getPages('one')).toHaveLength(2)
    runtime.syncOwners(new Map())
    await vi.waitFor(() => expect(runtime.getPages('one')).toEqual([]))
    expect(runtime.openPage('one')).toBeUndefined()
  })

  it('keeps a first page in the window still routing a topic after another window retained only its turn', async () => {
    vi.mocked(window.api.ipcApi.request).mockResolvedValue({ ok: true, data: false })
    const focusedWindow = new AgentBrowserRuntimeService('topic')
    const detachedWindow = new AgentBrowserRuntimeService('topic')
    const finishTurnStart = streamDispatchService.beginTurnStart('topic-a')
    let finished = false
    try {
      focusedWindow.syncOwners(new Map([['main-tab', 'topic-a']]))
      detachedWindow.syncOwners(new Map([['detached-tab', 'topic-a']]))
      // The focused window switches to another topic while topic-a's turn is starting.
      focusedWindow.syncOwners(new Map([['main-tab', 'topic-b']]))
      expect([focusedWindow.hasOwner('topic-a'), focusedWindow.hasTabOwner('topic-a')]).toEqual([true, false])
      expect([detachedWindow.hasOwner('topic-a'), detachedWindow.hasTabOwner('topic-a')]).toEqual([true, true])

      // Main routes the first page to the route owner, so the retaining window never receives it.
      const pageId = detachedWindow.openPage('topic-a', 'https://example.com/')
      finishTurnStart(false)
      finished = true
      await vi.waitFor(() => expect(focusedWindow.hasOwner('topic-a')).toBe(false))
      expect(detachedWindow.get('topic-a', pageId)?.sourceUrl).toBe('https://example.com/')
      expect(detachedWindow.hasTabOwner('topic-a')).toBe(true)
    } finally {
      if (!finished) finishTurnStart(false)
      focusedWindow.dispose()
      detachedWindow.dispose()
    }
  })
})
