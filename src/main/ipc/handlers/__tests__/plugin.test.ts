import { MockApplicationUtils } from '@test-mocks/main/application'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { pluginRequestSchemas } from '@shared/ipc/schemas/plugin'

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory()
})
vi.mock('@main/features/plugins', () => ({ discoverLocalPlugins: vi.fn() }))

import { pluginHandlers } from '../plugin'

describe('plugin install handlers', () => {
  const ctx = { senderId: 'w1' }
  const previewId = '12345678-1234-4123-8123-123456789abc'
  const source = { kind: 'url', target: 'https://example.com/plugin.zip' }
  const manager = {
    previewInstall: vi.fn(),
    previewInstallArchiveBuffer: vi.fn(),
    confirmInstall: vi.fn(),
    cancelInstall: vi.fn()
  }

  beforeEach(() => {
    vi.clearAllMocks()
    MockApplicationUtils.setService('PluginManagerService', manager)
  })

  afterEach(() => MockApplicationUtils.resetServices())

  it('forwards the requested preview ID and owner', async () => {
    const route = 'plugin.install.preview'
    await pluginHandlers[route](pluginRequestSchemas[route].input.parse({ previewId, source }), ctx)
    expect(manager.previewInstall).toHaveBeenCalledWith(source, 'w1', previewId)
  })

  it('accepts legacy sources without a preview ID', async () => {
    const route = 'plugin.install.preview'
    await pluginHandlers[route](pluginRequestSchemas[route].input.parse(source), ctx)
    expect(manager.previewInstall).toHaveBeenCalledWith(source, 'w1')
  })

  it('forwards the archive, owner and preview ID', async () => {
    const route = 'plugin.install.preview_archive'
    const buffer = new ArrayBuffer(1)
    const fileName = 'plugin.zip'
    await pluginHandlers[route](pluginRequestSchemas[route].input.parse({ buffer, fileName, previewId }), ctx)
    expect(manager.previewInstallArchiveBuffer).toHaveBeenCalledWith(buffer, fileName, 'w1', previewId)
  })

  it.each([
    ['plugin.install.confirm', manager.confirmInstall],
    ['plugin.install.cancel', manager.cancelInstall]
  ] as const)('forwards the preview ID and owner for %s', async (route, method) => {
    await pluginHandlers[route](pluginRequestSchemas[route].input.parse({ previewId }), ctx)
    expect(method).toHaveBeenCalledWith(previewId, 'w1')
  })
})
