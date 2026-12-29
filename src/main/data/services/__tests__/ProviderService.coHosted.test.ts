// Load the sibling so it self-registers in the data-service registry (prod loads it via its DataApi handler).
import '@data/services/ProviderRegistryService'
import { setupTestDatabase } from '@test-helpers/db'
import { eq } from 'drizzle-orm'
import { describe, expect, it, vi } from 'vitest'

import { userProviderTable } from '@data/db/schemas/userProvider'
import { providerService } from '@data/services/ProviderService'
import { makeModel } from '@main/ai/__tests__/fixtures/model'
import { resolveEffectiveEndpoint } from '@main/ai/provider/endpoint'
import { resolveSdkConfig } from '@main/ai/provider/sdkConfig'
import { ENDPOINT_TYPE } from '@shared/data/types/model'

vi.mock('@main/utils/appEdition', () => ({ getAppEdition: () => 'global' }))

const PRESET_BASE = 'https://preset.example/compatible-mode/v1/'
const PRESET_ANTHROPIC = 'https://preset.example/apps/anthropic'
const CUSTOM_A = 'https://token-plan.example/compatible-mode/v1'
const CUSTOM_B = 'https://token-plan-b.example/compatible-mode/v1'
const CUSTOM_C = 'https://token-plan-c.example/compatible-mode/v1'
const CUSTOM_R = 'https://explicit-responses.example/v1'

// Minimal dashscope-shaped preset: chat + responses co-hosted, anthropic distinct.
vi.mock('@cherrystudio/provider-registry/node', async () => {
  class RegistryLoader {
    loadProviders() {
      return [
        {
          id: 'cohost',
          endpointConfigs: {
            'openai-chat-completions': { adapterFamily: 'openai-compatible', baseUrl: PRESET_BASE },
            'openai-responses': { adapterFamily: 'openai', baseUrl: PRESET_BASE },
            'anthropic-messages': { adapterFamily: 'anthropic', baseUrl: PRESET_ANTHROPIC }
          },
          defaultChatEndpoint: 'openai-chat-completions',
          availableInEditions: ['global', 'cn']
        }
      ]
    }
    loadModels() {
      return []
    }
    loadProviderModels() {
      return []
    }
    findModel() {
      return null
    }
    findOverride() {
      return null
    }
  }
  return { RegistryLoader }
})

describe('ProviderService co-hosted sibling inheritance (#27221)', () => {
  const dbh = setupTestDatabase()
  const CHAT = ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
  const RESPONSES = ENDPOINT_TYPE.OPENAI_RESPONSES
  const ANTHROPIC = ENDPOINT_TYPE.ANTHROPIC_MESSAGES

  function seedRow(
    endpointConfigs: Record<string, { baseUrl?: string; dialect?: Record<string, unknown> }> | null,
    defaultChatEndpoint?: string
  ) {
    dbh.db
      .insert(userProviderTable)
      .values({
        providerId: 'cohost',
        presetProviderId: 'cohost',
        name: 'Cohost',
        orderKey: 'a0',
        endpointConfigs: endpointConfigs as never,
        ...(defaultChatEndpoint !== undefined ? { defaultChatEndpoint: defaultChatEndpoint as never } : {})
      })
      .run()
  }

  function rowConfigs(providerId = 'cohost') {
    const [row] = dbh.db.select().from(userProviderTable).where(eq(userProviderTable.providerId, providerId)).all()
    return row?.endpointConfigs as Record<string, { baseUrl?: string }> | null
  }

  it('inherits the primary override for a sibling without an explicit row override', async () => {
    seedRow({ [CHAT]: { baseUrl: CUSTOM_A } })

    const provider = providerService.getByProviderId('cohost')
    expect(provider.endpointConfigs?.[CHAT]?.baseUrl).toBe(CUSTOM_A)
    expect(provider.endpointConfigs?.[RESPONSES]?.baseUrl).toBe(CUSTOM_A)
    expect(provider.endpointConfigs?.[ANTHROPIC]?.baseUrl).toBe(PRESET_ANTHROPIC)

    const model = makeModel({
      id: 'cohost::responses-model',
      providerId: 'cohost',
      apiModelId: 'responses-model',
      endpointTypes: [RESPONSES, CHAT]
    })
    const endpoint = resolveEffectiveEndpoint(provider, model)
    expect(endpoint).toMatchObject({
      endpointType: RESPONSES,
      baseUrl: CUSTOM_A
    })

    // The chat pipeline continues through resolveSdkConfig (buildAgentParams):
    // the inherited host must reach the SDK routing config, not just the
    // endpoint resolution above.
    const { sdkConfig } = await resolveSdkConfig(provider, model, endpoint, 'test-api-key')
    expect(sdkConfig.providerSettings).toMatchObject({ baseURL: CUSTOM_A })
    expect(sdkConfig.modelId).toBe('responses-model')
  })

  it('preserves an explicitly diverged sibling and leaves distinct hosts alone', () => {
    seedRow({ [CHAT]: { baseUrl: CUSTOM_A }, [RESPONSES]: { baseUrl: CUSTOM_R } })

    const provider = providerService.getByProviderId('cohost')
    expect(provider.endpointConfigs?.[CHAT]?.baseUrl).toBe(CUSTOM_A)
    expect(provider.endpointConfigs?.[RESPONSES]?.baseUrl).toBe(CUSTOM_R)
    expect(provider.endpointConfigs?.[ANTHROPIC]?.baseUrl).toBe(PRESET_ANTHROPIC)
  })

  it('drops a stale inherited sibling when the primary host is edited', () => {
    seedRow({ [CHAT]: { baseUrl: CUSTOM_A } })
    const runtime = providerService.getByProviderId('cohost')
    expect(runtime.endpointConfigs?.[RESPONSES]?.baseUrl).toBe(CUSTOM_A)

    // Main Host editor spreads the runtime snapshot and overwrites only the primary.
    providerService.update('cohost', {
      endpointConfigs: { ...runtime.endpointConfigs, [CHAT]: { baseUrl: CUSTOM_B } }
    })

    expect(rowConfigs()).toEqual({ [CHAT]: { baseUrl: CUSTOM_B } })
    const next = providerService.getByProviderId('cohost')
    expect(next.endpointConfigs?.[CHAT]?.baseUrl).toBe(CUSTOM_B)
    expect(next.endpointConfigs?.[RESPONSES]?.baseUrl).toBe(CUSTOM_B)
  })

  it('preserves an explicitly diverged sibling across later primary edits', () => {
    seedRow({ [CHAT]: { baseUrl: CUSTOM_A }, [RESPONSES]: { baseUrl: CUSTOM_R } })
    const runtime = providerService.getByProviderId('cohost')

    providerService.update('cohost', {
      endpointConfigs: { ...runtime.endpointConfigs, [CHAT]: { baseUrl: CUSTOM_B } }
    })

    expect(rowConfigs()).toEqual({
      [CHAT]: { baseUrl: CUSTOM_B },
      [RESPONSES]: { baseUrl: CUSTOM_R }
    })
    const next = providerService.getByProviderId('cohost')
    expect(next.endpointConfigs?.[RESPONSES]?.baseUrl).toBe(CUSTOM_R)
  })

  it('reverts siblings when the primary host is reset to the preset', () => {
    seedRow({ [CHAT]: { baseUrl: CUSTOM_A } })
    const runtime = providerService.getByProviderId('cohost')

    providerService.update('cohost', {
      endpointConfigs: { ...runtime.endpointConfigs, [CHAT]: { baseUrl: PRESET_BASE } }
    })

    expect(rowConfigs()).toBeNull()
    const next = providerService.getByProviderId('cohost')
    expect(next.endpointConfigs?.[CHAT]?.baseUrl).toBe(PRESET_BASE)
    expect(next.endpointConfigs?.[RESPONSES]?.baseUrl).toBe(PRESET_BASE)
  })

  it('keeps a dialect-only sibling entry while inheriting the primary host', () => {
    seedRow({
      [CHAT]: { baseUrl: CUSTOM_A },
      [RESPONSES]: { dialect: { developerRole: true } }
    })

    const provider = providerService.getByProviderId('cohost')
    expect(provider.endpointConfigs?.[RESPONSES]?.baseUrl).toBe(CUSTOM_A)
    expect(provider.endpointConfigs?.[RESPONSES]?.dialect).toMatchObject({ developerRole: true })
  })

  it('keeps a Responses-only replacement when the PATCH omits the primary (#27843/1)', () => {
    seedRow({ [CHAT]: { baseUrl: CUSTOM_A } })

    // Replacement PATCH supplies only the sibling (e.g. add-endpoint drawer):
    // without a primary in the payload there is no Host-editor echo to drop.
    providerService.update('cohost', {
      endpointConfigs: { [RESPONSES]: { baseUrl: CUSTOM_A } }
    })

    expect(rowConfigs()).toEqual({ [RESPONSES]: { baseUrl: CUSTOM_A } })
  })

  it('preserves an explicitly selected preset sibling while the primary stays custom (#27843/3)', () => {
    seedRow({ [CHAT]: { baseUrl: CUSTOM_A } })
    const runtime = providerService.getByProviderId('cohost')
    expect(runtime.endpointConfigs?.[RESPONSES]?.baseUrl).toBe(CUSTOM_A)

    // Request Configuration: keep Chat on the proxy but pin Responses back
    // to the catalog URL. The delta must not drop it as catalog-equal.
    providerService.update('cohost', {
      endpointConfigs: { ...runtime.endpointConfigs, [RESPONSES]: { baseUrl: PRESET_BASE } }
    })

    expect(rowConfigs()).toEqual({
      [CHAT]: { baseUrl: CUSTOM_A },
      [RESPONSES]: { baseUrl: PRESET_BASE }
    })
    const next = providerService.getByProviderId('cohost')
    expect(next.endpointConfigs?.[CHAT]?.baseUrl).toBe(CUSTOM_A)
    expect(next.endpointConfigs?.[RESPONSES]?.baseUrl).toBe(PRESET_BASE)
  })

  it('drops the untouched preset sibling on the first primary-host edit', () => {
    // Freshly seeded rows persist no endpoint overrides; the Host editor
    // copies the merged runtime snapshot and changes only the primary, so the
    // PATCH echoes the preset sibling. Persisting that echo would permanently
    // pin the sibling to the vendor host on the very first edit.
    dbh.db
      .insert(userProviderTable)
      .values({
        providerId: 'cohost',
        presetProviderId: 'cohost',
        name: 'Cohost',
        orderKey: 'a0',
        endpointConfigs: null
      })
      .run()
    const runtime = providerService.getByProviderId('cohost')
    expect(runtime.endpointConfigs?.[CHAT]?.baseUrl).toBe(PRESET_BASE)
    expect(runtime.endpointConfigs?.[RESPONSES]?.baseUrl).toBe(PRESET_BASE)

    providerService.update('cohost', {
      endpointConfigs: { ...runtime.endpointConfigs, [CHAT]: { baseUrl: CUSTOM_B } }
    })

    expect(rowConfigs()).toEqual({ [CHAT]: { baseUrl: CUSTOM_B } })
    const next = providerService.getByProviderId('cohost')
    expect(next.endpointConfigs?.[CHAT]?.baseUrl).toBe(CUSTOM_B)
    expect(next.endpointConfigs?.[RESPONSES]?.baseUrl).toBe(CUSTOM_B)
  })

  it('drops a historical frozen sibling snapshot when the primary host moves (#27843 blocking)', () => {
    const OLD_CATALOG = 'https://dashscope.aliyuncs.com/compatible-mode/v1/'
    const OLD_ANTHROPIC = 'https://dashscope.aliyuncs.com/apps/anthropic'
    // beta-era rows persisted a complete snapshot at the then-current catalog
    // hosts: chat and responses both froze to OLD_CATALOG, not a user pin.
    seedRow({
      [CHAT]: { baseUrl: OLD_CATALOG },
      [RESPONSES]: { baseUrl: OLD_CATALOG },
      [ANTHROPIC]: { baseUrl: OLD_ANTHROPIC }
    })
    const runtime = providerService.getByProviderId('cohost')
    expect(runtime.endpointConfigs?.[RESPONSES]?.baseUrl).toBe(OLD_CATALOG)

    // Host editor spreads the runtime snapshot and overwrites only the primary.
    providerService.update('cohost', {
      endpointConfigs: { ...runtime.endpointConfigs, [CHAT]: { baseUrl: CUSTOM_B } }
    })

    expect(rowConfigs()).toEqual({ [CHAT]: { baseUrl: CUSTOM_B }, [ANTHROPIC]: { baseUrl: OLD_ANTHROPIC } })
    const next = providerService.getByProviderId('cohost')
    expect(next.endpointConfigs?.[RESPONSES]?.baseUrl).toBe(CUSTOM_B)
  })

  it('drops a frozen sibling at the current preset host on the first primary move', () => {
    // Same frozen shape when the catalog host never changed: both rows froze
    // to the preset host, so the echoed sibling is not an explicit split.
    seedRow({ [CHAT]: { baseUrl: PRESET_BASE }, [RESPONSES]: { baseUrl: PRESET_BASE } })
    const runtime = providerService.getByProviderId('cohost')

    providerService.update('cohost', {
      endpointConfigs: { ...runtime.endpointConfigs, [CHAT]: { baseUrl: CUSTOM_B } }
    })

    expect(rowConfigs()).toEqual({ [CHAT]: { baseUrl: CUSTOM_B } })
    expect(providerService.getByProviderId('cohost').endpointConfigs?.[RESPONSES]?.baseUrl).toBe(CUSTOM_B)
  })

  it('treats a sibling row that mirrors the primary row as inherited at read time', () => {
    seedRow({ [CHAT]: { baseUrl: CUSTOM_A }, [RESPONSES]: { baseUrl: `${CUSTOM_A}/` } })

    const provider = providerService.getByProviderId('cohost')
    expect(provider.endpointConfigs?.[RESPONSES]?.baseUrl).toBe(CUSTOM_A)
  })

  it('drops a frozen sibling snapshot differing only by trailing slash when the primary moves', () => {
    // Read-time mirroring normalizes the stored slash variant away, so the
    // Host editor echoes the primary row's exact string. That echo is still
    // unchanged and must drop, not pin the previous host.
    seedRow({ [CHAT]: { baseUrl: CUSTOM_A }, [RESPONSES]: { baseUrl: `${CUSTOM_A}/` } })
    const runtime = providerService.getByProviderId('cohost')
    expect(runtime.endpointConfigs?.[RESPONSES]?.baseUrl).toBe(CUSTOM_A)

    providerService.update('cohost', {
      endpointConfigs: { ...runtime.endpointConfigs, [CHAT]: { baseUrl: CUSTOM_B } }
    })

    expect(rowConfigs()).toEqual({ [CHAT]: { baseUrl: CUSTOM_B } })
    expect(providerService.getByProviderId('cohost').endpointConfigs?.[RESPONSES]?.baseUrl).toBe(CUSTOM_B)
  })

  it('preserves a stored preset sibling pin with no stored primary row across a primary move', () => {
    // A Responses-only replacement can store the vendor sibling while the
    // wholesale replace drops the primary row. With no primary row stored,
    // the sibling mirrors nothing — it is a pin, not a frozen snapshot.
    seedRow({ [RESPONSES]: { baseUrl: PRESET_BASE } })
    const runtime = providerService.getByProviderId('cohost')
    expect(runtime.endpointConfigs?.[CHAT]?.baseUrl).toBe(PRESET_BASE)
    expect(runtime.endpointConfigs?.[RESPONSES]?.baseUrl).toBe(PRESET_BASE)

    providerService.update('cohost', {
      endpointConfigs: { ...runtime.endpointConfigs, [CHAT]: { baseUrl: CUSTOM_B } }
    })

    expect(rowConfigs()).toEqual({
      [CHAT]: { baseUrl: CUSTOM_B },
      [RESPONSES]: { baseUrl: PRESET_BASE }
    })
    const next = providerService.getByProviderId('cohost')
    expect(next.endpointConfigs?.[RESPONSES]?.baseUrl).toBe(PRESET_BASE)
  })

  it('preserves an explicit preset pin across a primary reset and a later move (#27843 follow-up)', () => {
    // Resetting only the primary back to the preset must not delete the
    // diverged sibling pin: the pin is indistinguishable from the preset
    // while the primary sits at the preset, but dropping it would make the
    // sibling inherit the next primary host instead of staying pinned.
    seedRow({ [CHAT]: { baseUrl: CUSTOM_A }, [RESPONSES]: { baseUrl: PRESET_BASE } })
    const runtime = providerService.getByProviderId('cohost')
    expect(runtime.endpointConfigs?.[RESPONSES]?.baseUrl).toBe(PRESET_BASE)

    providerService.update('cohost', {
      endpointConfigs: { ...runtime.endpointConfigs, [CHAT]: { baseUrl: PRESET_BASE } }
    })

    expect(rowConfigs()).toEqual({ [RESPONSES]: { baseUrl: PRESET_BASE, baseUrlExplicit: true } })
    const reset = providerService.getByProviderId('cohost')
    expect(reset.endpointConfigs?.[CHAT]?.baseUrl).toBe(PRESET_BASE)
    expect(reset.endpointConfigs?.[RESPONSES]?.baseUrl).toBe(PRESET_BASE)

    providerService.update('cohost', {
      endpointConfigs: { ...reset.endpointConfigs, [CHAT]: { baseUrl: CUSTOM_B } }
    })

    expect(rowConfigs()).toEqual({
      [CHAT]: { baseUrl: CUSTOM_B },
      [RESPONSES]: { baseUrl: PRESET_BASE }
    })
    expect(providerService.getByProviderId('cohost').endpointConfigs?.[RESPONSES]?.baseUrl).toBe(PRESET_BASE)
  })

  it('preserves a sibling-only preset pin across an echo PATCH at the preset primary', () => {
    seedRow({ [RESPONSES]: { baseUrl: PRESET_BASE } })
    const runtime = providerService.getByProviderId('cohost')

    // A full-map echo while the primary already sits at the preset host
    // must not drop the sibling-only pin either.
    providerService.update('cohost', { endpointConfigs: { ...runtime.endpointConfigs } })

    expect(rowConfigs()).toEqual({ [RESPONSES]: { baseUrl: PRESET_BASE, baseUrlExplicit: true } })

    providerService.update('cohost', {
      endpointConfigs: { ...runtime.endpointConfigs, [CHAT]: { baseUrl: CUSTOM_B } }
    })

    expect(rowConfigs()).toEqual({
      [CHAT]: { baseUrl: CUSTOM_B },
      [RESPONSES]: { baseUrl: PRESET_BASE }
    })
    expect(providerService.getByProviderId('cohost').endpointConfigs?.[RESPONSES]?.baseUrl).toBe(PRESET_BASE)
  })

  it('drops a frozen preset sibling differing only by trailing slash on the first primary move', () => {
    // Read-time mirroring normalizes the stored slash variant away, so the
    // Host editor echoes the primary row's exact preset string. That echo
    // is unchanged (normalized) and must drop, not pin the preset host.
    const PRESET_NO_SLASH = PRESET_BASE.replace(/\/$/, '')
    seedRow({ [CHAT]: { baseUrl: PRESET_BASE }, [RESPONSES]: { baseUrl: PRESET_NO_SLASH } })
    const runtime = providerService.getByProviderId('cohost')
    expect(runtime.endpointConfigs?.[RESPONSES]?.baseUrl).toBe(PRESET_BASE)

    providerService.update('cohost', {
      endpointConfigs: { ...runtime.endpointConfigs, [CHAT]: { baseUrl: CUSTOM_B } }
    })

    expect(rowConfigs()).toEqual({ [CHAT]: { baseUrl: CUSTOM_B } })
    expect(providerService.getByProviderId('cohost').endpointConfigs?.[RESPONSES]?.baseUrl).toBe(CUSTOM_B)
  })

  it('preserves a stored explicit preset pin across later primary edits', () => {
    seedRow({ [CHAT]: { baseUrl: CUSTOM_A }, [RESPONSES]: { baseUrl: PRESET_BASE } })
    const runtime = providerService.getByProviderId('cohost')
    expect(runtime.endpointConfigs?.[RESPONSES]?.baseUrl).toBe(PRESET_BASE)

    providerService.update('cohost', {
      endpointConfigs: { ...runtime.endpointConfigs, [CHAT]: { baseUrl: CUSTOM_B } }
    })

    expect(rowConfigs()).toEqual({
      [CHAT]: { baseUrl: CUSTOM_B },
      [RESPONSES]: { baseUrl: PRESET_BASE }
    })
    const next = providerService.getByProviderId('cohost')
    expect(next.endpointConfigs?.[CHAT]?.baseUrl).toBe(CUSTOM_B)
    expect(next.endpointConfigs?.[RESPONSES]?.baseUrl).toBe(PRESET_BASE)
  })

  it('preserves a sibling-only preset pin when the effective primary leaves the co-hosted group', () => {
    // Promoting a distinct-host endpoint (anthropic-messages) to the default
    // chat endpoint must not delete the stored Responses pin: the drawer
    // merely echoes it, and dropping it would silently re-host Responses on
    // the next primary move after switching back.
    seedRow({ [RESPONSES]: { baseUrl: PRESET_BASE } })
    const runtime = providerService.getByProviderId('cohost')

    providerService.update('cohost', {
      endpointConfigs: { ...runtime.endpointConfigs },
      defaultChatEndpoint: ANTHROPIC
    })

    expect(rowConfigs()).toEqual({ [RESPONSES]: { baseUrl: PRESET_BASE } })
    const promoted = providerService.getByProviderId('cohost')
    expect(promoted.defaultChatEndpoint).toBe(ANTHROPIC)
    expect(promoted.endpointConfigs?.[RESPONSES]?.baseUrl).toBe(PRESET_BASE)

    providerService.update('cohost', {
      endpointConfigs: { ...promoted.endpointConfigs, [CHAT]: { baseUrl: CUSTOM_B } },
      defaultChatEndpoint: CHAT
    })

    expect(rowConfigs()).toEqual({
      [CHAT]: { baseUrl: CUSTOM_B },
      [RESPONSES]: { baseUrl: PRESET_BASE }
    })
    expect(providerService.getByProviderId('cohost').endpointConfigs?.[RESPONSES]?.baseUrl).toBe(PRESET_BASE)
  })

  it('preserves a stored preset pin across promotion when the primary row is custom', () => {
    seedRow({ [CHAT]: { baseUrl: CUSTOM_A }, [RESPONSES]: { baseUrl: PRESET_BASE } })
    const runtime = providerService.getByProviderId('cohost')

    providerService.update('cohost', {
      endpointConfigs: { ...runtime.endpointConfigs },
      defaultChatEndpoint: ANTHROPIC
    })

    expect(rowConfigs()).toEqual({
      [CHAT]: { baseUrl: CUSTOM_A },
      [RESPONSES]: { baseUrl: PRESET_BASE }
    })
    expect(providerService.getByProviderId('cohost').endpointConfigs?.[RESPONSES]?.baseUrl).toBe(PRESET_BASE)
  })

  it('drops a frozen sibling snapshot when the effective primary leaves the co-hosted group', () => {
    const OLD_CATALOG = 'https://dashscope.aliyuncs.com/compatible-mode/v1/'
    const OLD_ANTHROPIC = 'https://dashscope.aliyuncs.com/apps/anthropic'
    seedRow({
      [CHAT]: { baseUrl: OLD_CATALOG },
      [RESPONSES]: { baseUrl: OLD_CATALOG },
      [ANTHROPIC]: { baseUrl: OLD_ANTHROPIC }
    })
    const runtime = providerService.getByProviderId('cohost')

    providerService.update('cohost', {
      endpointConfigs: { ...runtime.endpointConfigs },
      defaultChatEndpoint: ANTHROPIC
    })

    // The frozen Responses snapshot mirrors the previous primary row, so it
    // is not an explicit pin: it drops and resolves to the current catalog
    // host instead of leaking to the old one.
    expect(rowConfigs()).toEqual({ [CHAT]: { baseUrl: OLD_CATALOG }, [ANTHROPIC]: { baseUrl: OLD_ANTHROPIC } })
    expect(providerService.getByProviderId('cohost').endpointConfigs?.[RESPONSES]?.baseUrl).toBe(PRESET_BASE)
  })

  it('keeps an explicitly entered preset sibling on creation of a preset-backed duplicate', () => {
    // The duplicate form builds endpointConfigs only from non-empty fields,
    // so a present preset URL is typed input, not a runtime echo: dropping
    // it as catalog-equal would re-host Responses on the custom primary.
    providerService.create({
      providerId: 'cohost-copy',
      presetProviderId: 'cohost',
      name: 'Cohost Copy',
      defaultChatEndpoint: CHAT,
      endpointConfigs: {
        [CHAT]: { baseUrl: CUSTOM_A },
        [RESPONSES]: { baseUrl: PRESET_BASE }
      }
    })

    expect(rowConfigs('cohost-copy')).toEqual({
      [CHAT]: { baseUrl: CUSTOM_A },
      [RESPONSES]: { baseUrl: PRESET_BASE }
    })
    const created = providerService.getByProviderId('cohost-copy')
    expect(created.endpointConfigs?.[CHAT]?.baseUrl).toBe(CUSTOM_A)
    expect(created.endpointConfigs?.[RESPONSES]?.baseUrl).toBe(PRESET_BASE)
  })

  it('keeps an explicitly entered same-as-primary sibling on creation', () => {
    providerService.create({
      providerId: 'cohost-copy-same',
      presetProviderId: 'cohost',
      name: 'Cohost Copy Same',
      defaultChatEndpoint: CHAT,
      endpointConfigs: {
        [CHAT]: { baseUrl: CUSTOM_A },
        [RESPONSES]: { baseUrl: CUSTOM_A }
      }
    })

    expect(rowConfigs('cohost-copy-same')).toEqual({
      [CHAT]: { baseUrl: CUSTOM_A },
      [RESPONSES]: { baseUrl: CUSTOM_A, baseUrlExplicit: true }
    })
  })

  it('does not freeze a live inherited sibling when a distinct endpoint is promoted', () => {
    // No Responses row: the drawer seeds the read-time inherited host and
    // submits it while only promoting anthropic-messages. That echo must
    // not freeze — Responses is not co-hosted with anthropic, so it resolves
    // to the preset while anthropic is primary and inherits again on return.
    seedRow({ [CHAT]: { baseUrl: CUSTOM_A } })
    const runtime = providerService.getByProviderId('cohost')
    expect(runtime.endpointConfigs?.[RESPONSES]?.baseUrl).toBe(CUSTOM_A)

    providerService.update('cohost', {
      endpointConfigs: { ...runtime.endpointConfigs },
      defaultChatEndpoint: ANTHROPIC
    })

    expect(rowConfigs()).toEqual({ [CHAT]: { baseUrl: CUSTOM_A } })
    const promoted = providerService.getByProviderId('cohost')
    expect(promoted.endpointConfigs?.[RESPONSES]?.baseUrl).toBe(PRESET_BASE)

    providerService.update('cohost', {
      endpointConfigs: { ...promoted.endpointConfigs },
      defaultChatEndpoint: CHAT
    })
    expect(rowConfigs()).toEqual({ [CHAT]: { baseUrl: CUSTOM_A } })
    expect(providerService.getByProviderId('cohost').endpointConfigs?.[RESPONSES]?.baseUrl).toBe(CUSTOM_A)
  })

  it('does not invent a pre-edit sibling value from an unrelated previous primary', () => {
    // Anthropic is primary and distinct, so Responses' pre-edit runtime
    // value is the preset — not the anthropic host. Echoing the preset while
    // switching back to chat is unchanged, not a deliberate vendor pin.
    const CUSTOM_ANTHROPIC = 'https://anthropic-custom.example/v1'
    seedRow({ [CHAT]: { baseUrl: CUSTOM_A }, [ANTHROPIC]: { baseUrl: CUSTOM_ANTHROPIC } }, ANTHROPIC)
    const runtime = providerService.getByProviderId('cohost')
    expect(runtime.endpointConfigs?.[RESPONSES]?.baseUrl).toBe(PRESET_BASE)

    providerService.update('cohost', {
      endpointConfigs: { ...runtime.endpointConfigs },
      defaultChatEndpoint: CHAT
    })

    expect(rowConfigs()).toEqual({ [CHAT]: { baseUrl: CUSTOM_A }, [ANTHROPIC]: { baseUrl: CUSTOM_ANTHROPIC } })
    expect(providerService.getByProviderId('cohost').endpointConfigs?.[RESPONSES]?.baseUrl).toBe(CUSTOM_A)
  })

  it('keeps a sibling explicitly changed to the stored host when promoting its endpoint and moving the primary', () => {
    // Anthropic (distinct host) is primary, so Responses resolves to the
    // preset. Promoting Chat, moving Chat A -> B, and explicitly setting
    // Responses to A in the same save is a change from that preset value,
    // not a stale inherited echo — even though A equals Chat's stored row.
    seedRow({ [CHAT]: { baseUrl: CUSTOM_A } }, ANTHROPIC)
    const runtime = providerService.getByProviderId('cohost')
    expect(runtime.endpointConfigs?.[RESPONSES]?.baseUrl).toBe(PRESET_BASE)

    providerService.update('cohost', {
      endpointConfigs: {
        ...runtime.endpointConfigs,
        [CHAT]: { baseUrl: CUSTOM_B },
        [RESPONSES]: { baseUrl: CUSTOM_A }
      },
      defaultChatEndpoint: CHAT
    })

    expect(rowConfigs()).toEqual({
      [CHAT]: { baseUrl: CUSTOM_B },
      [RESPONSES]: { baseUrl: CUSTOM_A }
    })
    expect(providerService.getByProviderId('cohost').endpointConfigs?.[RESPONSES]?.baseUrl).toBe(CUSTOM_A)
  })

  it('keeps a sibling explicitly changed to the incoming primary host when promoting its endpoint', () => {
    // Same promotion, but the sibling is explicitly set to the new primary
    // host B: changed from its pre-edit preset value, so it is kept as a pin
    // rather than dropped as a same-as-primary echo.
    seedRow({ [CHAT]: { baseUrl: CUSTOM_A } }, ANTHROPIC)
    const runtime = providerService.getByProviderId('cohost')
    expect(runtime.endpointConfigs?.[RESPONSES]?.baseUrl).toBe(PRESET_BASE)

    providerService.update('cohost', {
      endpointConfigs: {
        ...runtime.endpointConfigs,
        [CHAT]: { baseUrl: CUSTOM_B },
        [RESPONSES]: { baseUrl: CUSTOM_B }
      },
      defaultChatEndpoint: CHAT
    })

    expect(rowConfigs()).toEqual({
      [CHAT]: { baseUrl: CUSTOM_B },
      [RESPONSES]: { baseUrl: CUSTOM_B, baseUrlExplicit: true }
    })
    expect(providerService.getByProviderId('cohost').endpointConfigs?.[RESPONSES]?.baseUrl).toBe(CUSTOM_B)
  })

  it('preserves an explicit preset pin that coincidentally equals an unrelated previous primary host', () => {
    // Responses pins the vendor host while anthropic (unrelated, distinct
    // preset host) happens to sit on that same host via a multiplexed proxy.
    // Equality is coincidence, not mirroring, so switching back to chat
    // must not delete the pin.
    seedRow(
      {
        [CHAT]: { baseUrl: CUSTOM_A },
        [RESPONSES]: { baseUrl: PRESET_BASE },
        [ANTHROPIC]: { baseUrl: PRESET_BASE }
      },
      ANTHROPIC
    )
    const runtime = providerService.getByProviderId('cohost')
    expect(runtime.endpointConfigs?.[RESPONSES]?.baseUrl).toBe(PRESET_BASE)

    providerService.update('cohost', {
      endpointConfigs: { ...runtime.endpointConfigs },
      defaultChatEndpoint: CHAT
    })

    expect(rowConfigs()).toEqual({
      [CHAT]: { baseUrl: CUSTOM_A },
      [RESPONSES]: { baseUrl: PRESET_BASE },
      [ANTHROPIC]: { baseUrl: PRESET_BASE }
    })
    expect(providerService.getByProviderId('cohost').endpointConfigs?.[RESPONSES]?.baseUrl).toBe(PRESET_BASE)
  })

  it('preserves a stored sibling pin equal to the promoted primary stored host when that primary moves', () => {
    // Anthropic (distinct host) is primary, so Chat/Responses do not inherit
    // from it. Responses was explicitly saved at CUSTOM_A — the same host
    // Chat's row holds. Promoting Chat and moving it A -> B echoes that pin
    // unchanged; equality with Chat's stored row is coincidence (the pin
    // never mirrored the previous Anthropic primary), so it is not a frozen
    // snapshot and Responses must stay pinned at A instead of inheriting B.
    seedRow({ [CHAT]: { baseUrl: CUSTOM_A }, [RESPONSES]: { baseUrl: CUSTOM_A } }, ANTHROPIC)
    const runtime = providerService.getByProviderId('cohost')
    expect(runtime.endpointConfigs?.[RESPONSES]?.baseUrl).toBe(CUSTOM_A)

    providerService.update('cohost', {
      endpointConfigs: { ...runtime.endpointConfigs, [CHAT]: { baseUrl: CUSTOM_B } },
      defaultChatEndpoint: CHAT
    })

    expect(rowConfigs()).toEqual({
      [CHAT]: { baseUrl: CUSTOM_B },
      [RESPONSES]: { baseUrl: CUSTOM_A }
    })
    const next = providerService.getByProviderId('cohost')
    expect(next.endpointConfigs?.[CHAT]?.baseUrl).toBe(CUSTOM_B)
    expect(next.endpointConfigs?.[RESPONSES]?.baseUrl).toBe(CUSTOM_A)
  })

  it('keeps a stored sibling explicitly set to the stored primary host when promoting and moving that primary', () => {
    // Stored-sibling variant of the promotion edit: Responses sits on its
    // own explicit host while Anthropic is primary. Promoting Chat, moving
    // Chat A -> B, and explicitly setting Responses to A in the same save
    // changes the sibling, so the pin is kept even though A equals Chat's
    // stored row.
    seedRow({ [CHAT]: { baseUrl: CUSTOM_A }, [RESPONSES]: { baseUrl: CUSTOM_R } }, ANTHROPIC)
    const runtime = providerService.getByProviderId('cohost')
    expect(runtime.endpointConfigs?.[RESPONSES]?.baseUrl).toBe(CUSTOM_R)

    providerService.update('cohost', {
      endpointConfigs: {
        ...runtime.endpointConfigs,
        [CHAT]: { baseUrl: CUSTOM_B },
        [RESPONSES]: { baseUrl: CUSTOM_A }
      },
      defaultChatEndpoint: CHAT
    })

    expect(rowConfigs()).toEqual({
      [CHAT]: { baseUrl: CUSTOM_B },
      [RESPONSES]: { baseUrl: CUSTOM_A }
    })
    expect(providerService.getByProviderId('cohost').endpointConfigs?.[RESPONSES]?.baseUrl).toBe(CUSTOM_A)
  })

  it('drops a frozen sibling snapshot when promotion swaps within the co-hosted group', () => {
    // Chat is the previous primary and Responses mirrors its row. Promoting
    // Responses and moving it A -> B while echoing Chat unchanged: Chat was
    // the previous primary itself, so the echo is still the frozen snapshot
    // and Chat must inherit B rather than stay pinned at A.
    seedRow({ [CHAT]: { baseUrl: CUSTOM_A }, [RESPONSES]: { baseUrl: CUSTOM_A } })
    const runtime = providerService.getByProviderId('cohost')

    providerService.update('cohost', {
      endpointConfigs: { ...runtime.endpointConfigs, [RESPONSES]: { baseUrl: CUSTOM_B } },
      defaultChatEndpoint: RESPONSES
    })

    expect(rowConfigs()).toEqual({ [RESPONSES]: { baseUrl: CUSTOM_B } })
    const next = providerService.getByProviderId('cohost')
    expect(next.endpointConfigs?.[RESPONSES]?.baseUrl).toBe(CUSTOM_B)
    expect(next.endpointConfigs?.[CHAT]?.baseUrl).toBe(CUSTOM_B)
  })

  it('preserves an explicitly saved sibling after the primary temporarily matches it', () => {
    // Chat sits on A; the user explicitly pins Responses to B. Moving Chat
    // onto B makes the two rows temporarily equal, which must not turn the
    // pin into a frozen snapshot: a later Chat move (or reset) leaves
    // Responses untouched at B.
    seedRow({ [CHAT]: { baseUrl: CUSTOM_A } })

    let runtime = providerService.getByProviderId('cohost')
    providerService.update('cohost', {
      endpointConfigs: { ...runtime.endpointConfigs, [RESPONSES]: { baseUrl: CUSTOM_B } }
    })
    expect(rowConfigs()).toEqual({
      [CHAT]: { baseUrl: CUSTOM_A },
      [RESPONSES]: { baseUrl: CUSTOM_B }
    })

    runtime = providerService.getByProviderId('cohost')
    providerService.update('cohost', {
      endpointConfigs: { ...runtime.endpointConfigs, [CHAT]: { baseUrl: CUSTOM_B } }
    })
    expect(rowConfigs()).toEqual({
      [CHAT]: { baseUrl: CUSTOM_B },
      [RESPONSES]: { baseUrl: CUSTOM_B, baseUrlExplicit: true }
    })

    runtime = providerService.getByProviderId('cohost')
    providerService.update('cohost', {
      endpointConfigs: { ...runtime.endpointConfigs, [CHAT]: { baseUrl: CUSTOM_C } }
    })
    expect(rowConfigs()).toEqual({
      [CHAT]: { baseUrl: CUSTOM_C },
      [RESPONSES]: { baseUrl: CUSTOM_B }
    })
    const moved = providerService.getByProviderId('cohost')
    expect(moved.endpointConfigs?.[CHAT]?.baseUrl).toBe(CUSTOM_C)
    expect(moved.endpointConfigs?.[RESPONSES]?.baseUrl).toBe(CUSTOM_B)

    providerService.update('cohost', {
      endpointConfigs: { ...moved.endpointConfigs, [CHAT]: { baseUrl: PRESET_BASE } }
    })
    expect(rowConfigs()).toEqual({ [RESPONSES]: { baseUrl: CUSTOM_B } })
    expect(providerService.getByProviderId('cohost').endpointConfigs?.[RESPONSES]?.baseUrl).toBe(CUSTOM_B)
  })

  it('marks a legacy diverged pin explicit when the primary moves onto it', () => {
    // Rows stored before the explicit marker existed carry no flag. While the
    // pin still diverges from the primary row a write can prove it is not a
    // frozen snapshot, so that write stamps it and a later primary move
    // preserves it even though the rows then mirror each other.
    seedRow({ [CHAT]: { baseUrl: CUSTOM_A }, [RESPONSES]: { baseUrl: CUSTOM_B } })
    const runtime = providerService.getByProviderId('cohost')

    providerService.update('cohost', {
      endpointConfigs: { ...runtime.endpointConfigs, [CHAT]: { baseUrl: CUSTOM_B } }
    })
    expect(rowConfigs()).toEqual({
      [CHAT]: { baseUrl: CUSTOM_B },
      [RESPONSES]: { baseUrl: CUSTOM_B, baseUrlExplicit: true }
    })

    const moved = providerService.getByProviderId('cohost')
    providerService.update('cohost', {
      endpointConfigs: { ...moved.endpointConfigs, [CHAT]: { baseUrl: CUSTOM_C } }
    })
    expect(rowConfigs()).toEqual({
      [CHAT]: { baseUrl: CUSTOM_C },
      [RESPONSES]: { baseUrl: CUSTOM_B }
    })
    expect(providerService.getByProviderId('cohost').endpointConfigs?.[RESPONSES]?.baseUrl).toBe(CUSTOM_B)
  })
})
