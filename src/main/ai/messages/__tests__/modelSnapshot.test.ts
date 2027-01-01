import { beforeEach, describe, expect, it, vi } from 'vitest'

const providerService = vi.hoisted(() => ({
  getByProviderId: vi.fn()
}))

vi.mock('@main/data/services/ProviderService', () => ({
  providerService
}))

const registry = vi.hoisted(() => ({ getProviderPresetName: vi.fn() }))

vi.mock('@data/services/dataServiceRegistry', () => ({ getDataService: () => registry }))

const { buildModelSnapshotFromRuntimeModel, resolveSnapshotProviderName } = await import('../modelSnapshot')

describe('modelSnapshot', () => {
  beforeEach(() => {
    providerService.getByProviderId.mockReset()
    registry.getProviderPresetName.mockReset()
  })

  it('freezes the producing provider display name on the model snapshot', () => {
    providerService.getByProviderId.mockReturnValue({ name: 'My Relay' })

    expect(
      buildModelSnapshotFromRuntimeModel({
        id: 'openai::gpt-4o',
        providerId: 'openai',
        apiModelId: 'gpt-4o',
        name: 'GPT-4o'
      } as never)
    ).toEqual({
      id: 'gpt-4o',
      name: 'GPT-4o',
      provider: 'openai',
      providerName: 'My Relay'
    })
  })

  it('keeps Moonshot CN and global labels distinct', () => {
    providerService.getByProviderId.mockReturnValue({ name: 'Moonshot AI' })
    expect(resolveSnapshotProviderName('moonshot')).toBe('Moonshot CN')
    expect(resolveSnapshotProviderName('moonshot-global')).toBe('Moonshot AI')
  })

  it('keeps the name a user gave a preset provider', () => {
    providerService.getByProviderId.mockReturnValue({ name: 'Work Moonshot', presetProviderId: 'moonshot' })
    registry.getProviderPresetName.mockReturnValue('Moonshot AI')

    expect(resolveSnapshotProviderName('moonshot')).toBe('Work Moonshot')
  })

  it('labels the seeded MiniMax pair distinctly', () => {
    providerService.getByProviderId.mockReturnValue({ name: 'MiniMax', presetProviderId: null })
    registry.getProviderPresetName.mockReturnValue('MiniMax')
    expect(resolveSnapshotProviderName('minimax')).toBe('MiniMax CN')

    providerService.getByProviderId.mockReturnValue({ name: 'minimax-global', presetProviderId: 'minimax' })
    registry.getProviderPresetName.mockReturnValue('minimax-global')
    expect(resolveSnapshotProviderName('minimax-global')).toBe('MiniMax')
  })

  it('omits providerName when the provider cannot be resolved', () => {
    providerService.getByProviderId.mockImplementation(() => {
      throw new Error('missing provider')
    })

    expect(resolveSnapshotProviderName('missing')).toBeUndefined()
    expect(
      buildModelSnapshotFromRuntimeModel({
        id: 'missing::gpt-4o',
        providerId: 'missing',
        apiModelId: 'gpt-4o',
        name: 'GPT-4o'
      } as never)
    ).toEqual({
      id: 'gpt-4o',
      name: 'GPT-4o',
      provider: 'missing'
    })
  })
})
