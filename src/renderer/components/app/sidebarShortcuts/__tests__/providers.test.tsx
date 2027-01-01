import { MockDataApiUtils } from '@test-mocks/renderer/DataApiService'
import { mockPreferenceService } from '@test-mocks/renderer/PreferenceService'
import { render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { SidebarIcon } from '@renderer/components/app/sidebarIcons'
import { dataApiService } from '@renderer/data/DataApiService'
import { preferenceService } from '@renderer/data/PreferenceService'
import { uiPluginRegistry } from '@renderer/services/plugins/uiPluginRegistry'
import { appLaunchpadPageSlot, defineUiPlugin } from '@renderer/utils/pluginUi'
// @vitest-environment jsdom
import type { SidebarShortcutTarget } from '@shared/data/preference/preferenceTypes'
import { CodeCli } from '@shared/types/codeCli'

import { createSidebarShortcutTarget } from '../../../../utils/sidebar'
import { CORE_SIDEBAR_SHORTCUT_PROVIDERS } from '../providers'
import type { SidebarActivationGateway } from '../types'

const mocks = { dataGet: vi.mocked(dataApiService.get), preferenceGet: vi.mocked(preferenceService.get) }
vi.mock('@renderer/i18n/resolver', () => ({
  default: { t: (key: string) => key, on: vi.fn(), off: vi.fn() }
}))
function provider(id: string) {
  const result = CORE_SIDEBAR_SHORTCUT_PROVIDERS.find((candidate) => candidate.id === id)
  if (!result) throw new Error(`Missing provider ${id}`)
  return result
}

describe('core sidebar shortcut providers', () => {
  const openWorkspace = vi.fn()
  const gateway: SidebarActivationGateway = { openWorkspace }

  beforeEach(() => {
    MockDataApiUtils.resetMocks()
    mockPreferenceService._resetMockState()
    vi.clearAllMocks()
    mocks.preferenceGet.mockResolvedValue('openai')
    mocks.dataGet.mockResolvedValue({ topic: null, session: null })
  })

  it.each([
    ['core.app', 'files', 'workspace', '/app/files'],
    ['core.app', 'api_gateway', 'workspace', '/app/api-gateway'],
    ['core.app', 'phone_remote', 'workspace', '/app/phone-remote'],
    ['core.app', 'archive', 'workspace', '/app/archive'],
    ['core.app', 'code_tools', 'workspace', '/app/local-agents'],
    ['core.mini-app', 'mini app/one', 'workspace', '/app/mini-app/mini%20app%2Fone'],
    ['core.agent', 'agent/one', 'workspace', '/app/agents?agentId=agent%2Fone'],
    ['core.assistant', 'assistant/one', 'workspace', '/app/chat?assistantId=assistant%2Fone'],
    ['core.knowledge-base', 'base/one', 'workspace', '/app/knowledge?baseId=base%2Fone'],
    ['core.topic', 'topic/one', 'workspace', '/app/chat?topicId=topic%2Fone'],
    ['core.agent-session', 'session/one', 'workspace', '/app/agents?sessionId=session%2Fone'],
    ['core.code-cli', CodeCli.OPENAI_CODEX, 'workspace', '/settings/local-agents?tool=openai-codex'],
    [
      'core.file-entry',
      '018f47d2-e657-7b4c-a7c1-8b52cbb9d114',
      'workspace',
      '/app/files?entryId=018f47d2-e657-7b4c-a7c1-8b52cbb9d114'
    ]
  ])('reveals %s resources through the activation gateway', async (providerId, resourceId, _kind, expectedUrl) => {
    const target = createSidebarShortcutTarget(providerId, resourceId)

    await provider(providerId).activate(target, gateway)

    expect(openWorkspace).toHaveBeenCalledWith(expect.objectContaining({ url: expectedUrl }))
  })

  it('keeps the active gateway glyph unclipped at the requested sidebar size', () => {
    const { container } = render(<SidebarIcon icon="api_gateway" active size={16} />)
    const icon = container.querySelector('svg')!
    expect(icon).toHaveAttribute('width', '16')
    expect(icon).toHaveAttribute('height', '16')
    expect(icon).toHaveAttribute('viewBox', '0 0 640 640')
  })

  it('resolves the Mobile shortcut label and active route', async () => {
    const app = provider('core.app')
    const target = createSidebarShortcutTarget('core.app', 'phone_remote')
    expect(app.validate(target)).toBe(true)
    const resolved = await app.resolveMany([target])
    expect([...resolved.values()][0]?.label).toBe('deviceConnections.title')
    expect(app.isActive?.(target, { url: '/app/phone-remote' })).toBe(true)
  })

  it('fills the active Mobile glyph without closing its open screen outline', () => {
    const { container } = render(<SidebarIcon icon="phone_remote" active size={16} />)
    const icon = container.querySelector('svg')!
    expect(icon).toHaveAttribute('stroke', 'none')
    expect(icon).toHaveAttribute('fill-rule', 'evenodd')
  })

  it('resolves the gateway shortcut label and active route', async () => {
    const app = provider('core.app')
    const target = createSidebarShortcutTarget('core.app', 'api_gateway')
    expect(app.validate(target)).toBe(true)
    const resolved = await app.resolveMany([target])
    expect([...resolved.values()][0]?.label).toBe('code.api_gateway.title')
    expect(app.isActive?.(target, { url: '/app/api-gateway' })).toBe(true)
  })

  it('highlights Archive only on its app route and uses the settings label', async () => {
    const app = provider('core.app')
    const target = createSidebarShortcutTarget('core.app', 'archive')
    const resolved = await app.resolveMany([target])
    expect([...resolved.values()][0]?.label).toBe('settings.data.trash.title')
    expect(app.isActive?.(target, { url: '/app/archive' })).toBe(true)
    expect(app.isActive?.(target, { url: '/settings/archive' })).toBe(false)
  })

  it('uses a filled Archive glyph with transparent cutouts when active', () => {
    const { container } = render(<SidebarIcon icon="archive" active size={16} />)
    const icon = container.querySelector('svg')
    expect(icon).toHaveAttribute('stroke', 'none')
    expect(icon).toHaveAttribute('fill-rule', 'evenodd')
  })

  it('rejects legacy usage shortcuts now that usage lives in settings', async () => {
    const app = provider('core.app')
    const target = createSidebarShortcutTarget('core.app', 'usage')
    expect(app.validate(target)).toBe(false)
    const resolved = await app.resolveMany([target])
    expect(resolved.size).toBe(0)
    expect(app.isActive?.(target, { url: '/app/usage' })).toBe(false)
  })

  it('resolves the marketplace shortcut as Extensions with an unplug icon and /app/marketplace* tab reuse', async () => {
    const app = provider('core.app')
    const target = createSidebarShortcutTarget('core.app', 'marketplace')
    expect(app.validate(target)).toBe(true)

    const resolved = await app.resolveMany([target])
    const resource = [...resolved.values()][0]
    expect(resource?.label).toBe('extensions.title')
    expect(app.isActive?.(target, { url: '/app/marketplace' })).toBe(true)
    expect(app.isActive?.(target, { url: '/app/marketplace/plugins' })).toBe(true)
    expect(app.isActive?.(target, { url: '/app/chat' })).toBe(false)

    await app.activate(target, gateway)
    const call = openWorkspace.mock.calls.at(-1)?.[0]
    expect(call).toEqual(
      expect.objectContaining({
        url: '/app/marketplace',
        title: 'extensions.title'
      })
    )
    expect(call.matchesTab('/app/marketplace')).toBe(true)
    expect(call.matchesTab('/app/marketplace/mcp')).toBe(true)
    expect(call.matchesTab('/app/chat')).toBe(false)

    openWorkspace.mockClear()
    await app.activate(createSidebarShortcutTarget('core.app', 'files'), gateway)
    const filesCall = openWorkspace.mock.calls.at(-1)?.[0]
    expect(filesCall.matchesTab('/app/files')).toBe(false)

    const outline = render(<SidebarIcon icon="marketplace" size={16} />)
    expect(outline.container.querySelector('svg.lucide-unplug')).toBeInTheDocument()

    const active = render(<SidebarIcon icon="marketplace" active size={16} />)
    const activeSvg = active.container.querySelector('svg')!
    expect(activeSvg).toHaveAttribute('fill', 'currentColor')
    expect(activeSvg).toHaveClass('lucide-unplug')
  })

  it.each(CORE_SIDEBAR_SHORTCUT_PROVIDERS)('rejects unknown activations for $id', (shortcutProvider) => {
    const target: SidebarShortcutTarget = createSidebarShortcutTarget(shortcutProvider.id, 'resource', 'run')

    expect(shortcutProvider.validate(target)).toBe(false)
  })

  it.each([
    ['core.assistant', '/topics/latest', 'topic', 'assistant', '/app/chat?topicId=conversation-1'],
    ['core.agent', '/agent-sessions/latest', 'session', 'agent', '/app/agents?sessionId=conversation-1']
  ])(
    'resolves %s to a stable conversation before opening',
    async (providerId, endpoint, field, conversationType, url) => {
      mocks.dataGet.mockImplementation(async (path, options) => {
        const owner = options?.query as Record<string, string> | undefined
        return {
          [field]: {
            id:
              path === endpoint && owner?.[`${conversationType}Id`] === 'owner-1'
                ? 'conversation-1'
                : 'other-owner-conversation'
          }
        } as never
      })
      await provider(providerId).activate(createSidebarShortcutTarget(providerId, 'owner-1'), gateway)
      expect(openWorkspace).toHaveBeenCalledWith(
        expect.objectContaining({
          url,
          conversation: { conversationType, conversationId: 'conversation-1' },
          ...(providerId === 'core.agent' ? { metadata: { agentPinPending: true } } : {})
        })
      )
    }
  )

  it.each(['core.assistant', 'core.agent'])('does not navigate when %s entry resolution fails', async (providerId) => {
    mocks.dataGet.mockRejectedValue(new Error('offline'))
    await expect(
      provider(providerId).activate(createSidebarShortcutTarget(providerId, 'owner-1'), gateway)
    ).rejects.toThrow('offline')
    expect(openWorkspace).not.toHaveBeenCalled()
  })

  it.each([
    ['core.assistant', 'assistantId', '/app/chat?topicId=topic-1'],
    ['core.agent', 'agentId', '/app/agents?sessionId=session-1']
  ])('highlights %s by the current conversation owner after redirect', (providerId, ownerKey, url) => {
    const target = createSidebarShortcutTarget(providerId, 'owner-1')
    expect(provider(providerId).isActive?.(target, { url, [ownerKey]: 'owner-1' })).toBe(true)
    expect(provider(providerId).isActive?.(target, { url, [ownerKey]: 'other-owner' })).toBe(false)
  })

  it.each(['core.skill', 'core.mcp-server', 'core.provider'])('does not register %s', (providerId) => {
    expect(CORE_SIDEBAR_SHORTCUT_PROVIDERS.some((candidate) => candidate.id === providerId)).toBe(false)
  })

  it.each([
    ['core.code-cli', CodeCli.OPENAI_CODEX, 'tool'],
    ['core.local-agent', 'cortex-code', 'id']
  ])('highlights %s only for the matching manager selection on either route', (providerId, resourceId, param) => {
    const target = createSidebarShortcutTarget(providerId, resourceId)
    const shortcut = provider(providerId)
    for (const path of ['/app/local-agents', '/settings/local-agents']) {
      expect(shortcut.isActive?.(target, { url: `${path}?${param}=${resourceId}` })).toBe(true)
      expect(shortcut.isActive?.(target, { url: `${path}?${param}=unrelated` })).toBe(false)
    }
  })

  it('highlights a pinned CLI when the directory selects its preset by id', () => {
    const shortcut = provider('core.code-cli')
    const target = createSidebarShortcutTarget('core.code-cli', CodeCli.OPENAI_CODEX)
    expect(shortcut.isActive?.(target, { url: '/app/local-agents?id=codex' })).toBe(true)
    expect(shortcut.isActive?.(target, { url: '/app/local-agents?id=claude' })).toBe(false)
  })

  it('opens an ACP preset manager without requiring installation or a saved Agent', async () => {
    const target = createSidebarShortcutTarget('core.local-agent', 'cortex-code')
    const shortcutProvider = provider('core.local-agent')
    const resources = await shortcutProvider.resolveMany([target])
    expect([...resources.values()].map((resource) => resource.label)).toEqual(['Cortex Code'])
    await shortcutProvider.activate(target, gateway)
    expect(openWorkspace).toHaveBeenCalledWith(
      expect.objectContaining({
        url: '/settings/local-agents?id=cortex-code',
        title: 'Cortex Code'
      })
    )
    expect(mocks.dataGet).not.toHaveBeenCalled()
    expect(shortcutProvider.isActive?.(target, { url: '/settings/local-agents?id=cortex-code' })).toBe(true)
  })

  it('resolves custom local Agents and does not navigate to deleted entries', async () => {
    const target = createSidebarShortcutTarget('core.local-agent', 'custom-id')
    mocks.dataGet.mockResolvedValue({ items: [{ id: 'custom-id', type: 'local', name: 'Custom ACP' }] })
    const shortcutProvider = provider('core.local-agent')
    await shortcutProvider.activate(target, gateway)
    expect(openWorkspace).toHaveBeenCalledWith(
      expect.objectContaining({
        url: '/settings/local-agents?id=custom-id',
        title: 'Custom ACP'
      })
    )
    openWorkspace.mockClear()
    mocks.dataGet.mockResolvedValue({ items: [] })
    await shortcutProvider.activate(target, gateway)
    expect(openWorkspace).not.toHaveBeenCalled()
  })

  it('accepts known Code Mate CLIs and rejects unknown resource ids', () => {
    const shortcutProvider = provider('core.code-cli')

    expect(shortcutProvider.validate(createSidebarShortcutTarget('core.code-cli', CodeCli.CLAUDE_CODE))).toBe(true)
    expect(shortcutProvider.validate(createSidebarShortcutTarget('core.code-cli', 'unknown-cli'))).toBe(false)
  })

  it('resolves Code Mate CLIs from the static presentation catalog', async () => {
    const targets = [
      createSidebarShortcutTarget('core.code-cli', CodeCli.OPENAI_CODEX),
      createSidebarShortcutTarget('core.code-cli', CodeCli.CLAUDE_CODE)
    ]

    const result = await provider('core.code-cli').resolveMany(targets)

    expect([...result.values()].map((item) => item.label)).toEqual([
      'code.cli_tools.claude_code',
      'code.cli_tools.openai_codex'
    ])
    expect(mocks.dataGet).not.toHaveBeenCalled()
  })

  it('keeps a configured Mini App image in the full icon slot', async () => {
    mocks.dataGet.mockResolvedValue([{ appId: 'branded', name: 'Branded', logoSrc: '/brand.png' }])
    const result = await provider('core.mini-app').resolveMany([
      createSidebarShortcutTarget('core.mini-app', 'branded')
    ])
    const resource = [...result.values()][0]
    if (!resource) throw new Error('Expected the Mini App shortcut to resolve')

    render(resource.renderIcon({ slotSize: 18, glyphSize: 16 }))

    expect(screen.getByRole('img', { name: 'Branded' })).toHaveStyle({ width: '18px', height: '18px' })
  })

  it('batch-resolves only requested topics through one exact-id query', async () => {
    mocks.dataGet.mockResolvedValue({
      items: [
        { id: 'topic-2', name: 'Second' },
        { id: 'topic-1', name: '' }
      ]
    })
    const targets = [
      createSidebarShortcutTarget('core.topic', 'topic-1'),
      createSidebarShortcutTarget('core.topic', 'topic-2')
    ]

    const result = await provider('core.topic').resolveMany(targets)

    expect(mocks.dataGet).toHaveBeenCalledWith('/topics', {
      query: { ids: ['topic-1', 'topic-2'], limit: 2 }
    })
    expect([...result.values()].map((item) => item.label)).toEqual(['Second', 'chat.conversation.new'])
  })

  it.each([
    {
      providerId: 'core.knowledge-base',
      endpoint: '/knowledge-bases',
      resourceIds: ['base-1', 'base-2'],
      items: [
        { id: 'base-2', name: 'Second base' },
        { id: 'base-1', name: 'First base' }
      ],
      labels: ['Second base', 'First base']
    },
    {
      providerId: 'core.agent-session',
      endpoint: '/agent-sessions',
      resourceIds: ['session-1', 'session-2'],
      items: [
        { id: 'session-2', name: 'Second session' },
        { id: 'session-1', name: 'First session' }
      ],
      labels: ['Second session', 'First session']
    },
    {
      providerId: 'core.file-entry',
      endpoint: '/files/entries',
      resourceIds: ['018f47d2-e657-7b4c-a7c1-8b52cbb9d114', '018f47d2-e657-7b4c-a7c1-8b52cbb9d115'],
      items: [
        { id: '018f47d2-e657-7b4c-a7c1-8b52cbb9d115', name: 'notes', ext: 'md' },
        { id: '018f47d2-e657-7b4c-a7c1-8b52cbb9d114', name: 'README', ext: null }
      ],
      labels: ['notes.md', 'README']
    }
  ])('batch-resolves requested $providerId resources by exact ids', async (fixture) => {
    mocks.dataGet.mockResolvedValue({ items: fixture.items })
    const targets = fixture.resourceIds.map((id) => createSidebarShortcutTarget(fixture.providerId, id))

    const result = await provider(fixture.providerId).resolveMany(targets)

    expect(mocks.dataGet).toHaveBeenCalledWith(fixture.endpoint, {
      query: { ids: fixture.resourceIds, limit: fixture.resourceIds.length }
    })
    expect([...result.values()].map((item) => item.label)).toEqual(fixture.labels)
  })

  it('rejects non-UUID file locators', () => {
    expect(provider('core.file-entry').validate(createSidebarShortcutTarget('core.file-entry', 'not-a-uuid'))).toBe(
      false
    )
  })

  it.each([
    ['core.knowledge-base', 'base-1', '/app/knowledge?baseId=base-1'],
    ['core.topic', 'topic-1', '/app/chat?topicId=topic-1'],
    ['core.agent-session', 'session-1', '/app/agents?sessionId=session-1'],
    ['core.code-cli', CodeCli.CLAUDE_CODE, '/settings/local-agents?tool=claude-code'],
    [
      'core.file-entry',
      '018f47d2-e657-7b4c-a7c1-8b52cbb9d114',
      '/app/files?entryId=018f47d2-e657-7b4c-a7c1-8b52cbb9d114'
    ],
    ['core.plugin-page', 'fixture.inbox/pr-review', '/app/plugins/fixture.inbox/pr-review?tab=files']
  ])('matches the active reveal route for %s', (providerId, resourceId, url) => {
    const shortcutProvider = provider(providerId)

    expect(shortcutProvider.isActive?.(createSidebarShortcutTarget(providerId, resourceId), { url })).toBe(true)
  })

  it('validates, resolves, subscribes, and activates core.plugin-page shortcuts', async () => {
    const shortcutProvider = provider('core.plugin-page')
    expect(shortcutProvider.validate(createSidebarShortcutTarget('core.plugin-page', 'fixture.inbox/pr-review'))).toBe(
      true
    )
    expect(shortcutProvider.validate(createSidebarShortcutTarget('core.plugin-page', 'missing-slash'))).toBe(false)
    expect(shortcutProvider.validate(createSidebarShortcutTarget('core.plugin-page', 'a/b/c'))).toBe(false)
    expect(shortcutProvider.validate(createSidebarShortcutTarget('core.plugin-page', '%E0%A4%A/page'))).toBe(false)

    const GlyphIcon = ({ size }: { size?: number }) => <svg data-testid="glyph-icon" width={size} height={size} />
    const PageBody = () => null
    const invalidate = vi.fn()
    const targetWithGlyph = createSidebarShortcutTarget('core.plugin-page', 'fixture.inbox/pr-review')
    const targetSvgOnly = createSidebarShortcutTarget('core.plugin-page', 'fixture.inbox/svg-only')
    const cleanup = shortcutProvider.subscribe?.([targetWithGlyph, targetSvgOnly], invalidate)

    const registration = uiPluginRegistry.registerPlugin(
      defineUiPlugin({
        id: 'fixture.inbox',
        setup(ctx) {
          ctx.slots.register(appLaunchpadPageSlot, {
            id: 'pr-review',
            titleKey: 'inbox.title',
            icon: GlyphIcon,
            svgIcon: '<svg viewBox="0 0 16 16"></svg>',
            component: PageBody
          })
          ctx.slots.register(appLaunchpadPageSlot, {
            id: 'svg-only',
            titleKey: 'svg.title',
            svgIcon: '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>',
            component: PageBody
          })
        }
      })
    )

    try {
      expect(invalidate).toHaveBeenCalled()

      const resolved = await shortcutProvider.resolveMany([targetWithGlyph, targetSvgOnly])
      expect(resolved.size).toBe(2)

      const glyphShortcut = resolved.get('sidebar-shortcut:core.plugin-page:fixture.inbox%2Fpr-review')!
      expect(glyphShortcut.label).toBe('inbox.title')
      const glyphRender = render(glyphShortcut.renderIcon({ slotSize: 24, glyphSize: 18, active: false }))
      expect(glyphRender.getByTestId('glyph-icon')).toBeInTheDocument()

      const svgShortcut = resolved.get('sidebar-shortcut:core.plugin-page:fixture.inbox%2Fsvg-only')!
      expect(svgShortcut.label).toBe('svg.title')
      const svgRender = render(svgShortcut.renderIcon({ slotSize: 24, glyphSize: 18, active: false }))
      const img = svgRender.container.querySelector('img')!
      expect(img).toHaveAttribute('src', expect.stringMatching(/^data:image\/svg\+xml;charset=utf-8,/))

      await shortcutProvider.activate(targetWithGlyph, gateway)
      expect(openWorkspace).toHaveBeenCalledTimes(1)
      const [destination] = openWorkspace.mock.calls[0]
      expect(destination).toMatchObject({
        url: '/app/plugins/fixture.inbox/pr-review',
        title: 'inbox.title'
      })
      expect(destination.matchesCurrent?.('/app/plugins/fixture.inbox/pr-review?tab=files')).toBe(true)
      expect(destination.matchesTab?.('/app/plugins/fixture.inbox/other')).toBe(false)

      uiPluginRegistry.disablePlugin('fixture.inbox')
      const missingResolved = await shortcutProvider.resolveMany([targetWithGlyph])
      expect(missingResolved.size).toBe(0)
    } finally {
      cleanup?.()
      registration.dispose()
    }
  })

  it('runs the action of a built-in plugin from the sidebar without opening a tab', async () => {
    const run = vi.fn()
    const shortcutProvider = provider('core.plugin-page')
    const target = createSidebarShortcutTarget('core.plugin-page', 'fixture.action/start')
    const registration = uiPluginRegistry.registerPlugin(
      defineUiPlugin({
        id: 'fixture.action',
        setup(ctx) {
          ctx.slots.register(appLaunchpadPageSlot, { id: 'start', titleKey: 'start', icon: () => <svg />, run })
        }
      })
    )
    try {
      expect((await shortcutProvider.resolveMany([target])).size).toBe(1)
      await shortcutProvider.activate(target, gateway)
      expect(run).toHaveBeenCalledOnce()
      expect(openWorkspace).not.toHaveBeenCalled()
    } finally {
      registration.dispose()
    }
  })
})
