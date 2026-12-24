import { beforeEach, describe, expect, it, vi } from 'vitest'

const OCR = 'pp-ocrv6-medium'
const CHAT = 'qwen3.5-4b-q4_k_m'
const isInChina = vi.hoisted(() => vi.fn())
const localModelService = vi.hoisted(() => ({ download: vi.fn() }))
const llmInferenceService = vi.hoisted(() => ({ getEffectiveContextSize: vi.fn() }))

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  const result = mockApplicationFactory()
  const originalGet = result.application.get.getMockImplementation()!
  result.application.get.mockImplementation((name: string) => {
    if (name === 'LocalModelService') return localModelService
    if (name === 'LlmInferenceService') return llmInferenceService
    return originalGet(name)
  })
  result.application.getOptional.mockImplementation((name: string) => {
    if (name === 'LlmInferenceService') {
      throw new Error("Service 'LlmInferenceService' is not conditional — use get('LlmInferenceService').")
    }
    return undefined
  })
  return result
})
vi.mock('@main/services/RegionService', () => ({ regionService: { isInChina } }))

const { localModelHandlers } = await import('../localModel')
const ctx = { senderId: 'w1' }

describe('localModelHandlers', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    isInChina.mockResolvedValue(false)
  })

  it.each([
    [true, 'china-first'],
    [false, 'global-first']
  ] as const)('lazily maps egress-in-China=%s to %s', async (inChina, preference) => {
    isInChina.mockResolvedValue(inChina)
    localModelService.download.mockResolvedValue('ready')

    await expect(localModelHandlers['local_model.download']({ id: OCR }, ctx)).resolves.toEqual({ result: 'ready' })
    expect(localModelService.download).toHaveBeenCalledWith(OCR, expect.any(Function), {})

    expect(isInChina).not.toHaveBeenCalled()
    const resolvePreference = localModelService.download.mock.calls[0][1]
    await expect(resolvePreference()).resolves.toBe(preference)
    expect(isInChina).toHaveBeenCalledOnce()
  })

  it('surfaces effectiveContextSize in get_chat_settings only when recorded for the configured context', async () => {
    llmInferenceService.getEffectiveContextSize.mockReturnValueOnce(69376)
    const withEffective = await localModelHandlers['local_model.get_chat_settings']({ id: CHAT }, ctx)
    expect(llmInferenceService.getEffectiveContextSize).toHaveBeenCalledWith(CHAT, withEffective.settings.contextSize)
    expect(withEffective.effectiveContextSize).toBe(69376)

    llmInferenceService.getEffectiveContextSize.mockReturnValueOnce(undefined)
    const withoutEffective = await localModelHandlers['local_model.get_chat_settings']({ id: CHAT }, ctx)
    expect(withoutEffective).not.toHaveProperty('effectiveContextSize')
  })
})
