import { mkdir, mkdtemp, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parse } from 'yaml'

import type * as FileUtils from '@main/utils/file'
import type { Model } from '@shared/data/types/model'
import { ENDPOINT_TYPE, MODALITY, MODEL_CAPABILITY } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import type { AbsoluteFilePath } from '@shared/types/file'

const mocks = vi.hoisted(() => ({
  failSettingsWrite: false,
  failProfileWrite: false,
  failHeadlessWrite: false,
  failAcpWrite: false
}))

vi.mock('@main/utils/file', async () => {
  const actual = await vi.importActual<typeof FileUtils>('@main/utils/file')
  const nodePath = await import('node:path')
  return {
    ...actual,
    atomicWriteFile: async (...args: Parameters<typeof actual.atomicWriteFile>) => {
      if (
        mocks.failSettingsWrite &&
        nodePath.default.basename(args[0]) === 'settings.yaml' &&
        String(args[1]).includes('cherry-studio-codemate-481bd06fdd6c')
      ) {
        mocks.failSettingsWrite = false
        throw new Error('injected settings write failure')
      }
      if (mocks.failHeadlessWrite && String(args[0]).includes(nodePath.default.join('profiles', 'headless'))) {
        mocks.failHeadlessWrite = false
        throw new Error('injected headless write failure')
      }
      if (mocks.failAcpWrite && String(args[0]).includes(nodePath.default.join('profiles', 'acp'))) {
        mocks.failAcpWrite = false
        throw new Error('injected ACP write failure')
      }
      if (mocks.failProfileWrite && nodePath.default.basename(args[0]) === 'cordis.patch.yml') {
        mocks.failProfileWrite = false
        throw new Error('injected profile write failure')
      }
      return actual.atomicWriteFile(...args)
    }
  }
})

const {
  createDeepSeekHarnessDirectIdentity,
  healDeepSeekHarnessCredentials,
  resolveDeepSeekHarnessEndpoint,
  rollbackDeepSeekHarnessConfig,
  writeDeepSeekHarnessConfig,
  withDeepSeekHarnessConfigLock
} = await import('../config')

const model = (partial: Partial<Model> = {}): Model => ({
  id: 'anthropic::claude-sonnet',
  providerId: 'anthropic',
  apiModelId: 'claude-sonnet',
  name: 'Claude Sonnet',
  capabilities: [MODEL_CAPABILITY.REASONING, MODEL_CAPABILITY.IMAGE_RECOGNITION],
  inputModalities: [MODALITY.TEXT, MODALITY.IMAGE],
  supportsStreaming: true,
  isEnabled: true,
  isHidden: false,
  reasoning: { selectableEfforts: ['none', 'low', 'high', 'auto'] },
  contextWindow: 200_000,
  maxOutputTokens: 8192,
  ...partial
})

const provider = (partial: Partial<Provider> = {}): Provider => ({
  id: 'anthropic',
  name: 'Anthropic',
  authType: 'api-key',
  apiKeys: [{ id: 'key', isEnabled: true }],
  isEnabled: true,
  reportsActualCost: false,
  settings: {},
  endpointConfigs: {
    [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: 'https://api.anthropic.com/' },
    [ENDPOINT_TYPE.OPENAI_RESPONSES]: { baseUrl: 'https://proxy.example/' }
  },
  ...partial
})

const projection = () => ({
  ...createDeepSeekHarnessDirectIdentity('anthropic', 'anthropic-messages'),
  credentialValue: 'sk-sensitive',
  displayName: 'Cherry Studio: Anthropic',
  protocol: 'anthropic-messages' as const,
  baseUrl: 'https://api.anthropic.com',
  model: model(),
  modelId: 'claude-sonnet',
  agentPreset: 'code' as const
})

describe('DeepSeek Harness config transaction', () => {
  let dir: AbsoluteFilePath

  beforeEach(async () => {
    mocks.failSettingsWrite = false
    mocks.failProfileWrite = false
    mocks.failHeadlessWrite = false
    mocks.failAcpWrite = false
    dir = (await mkdtemp(path.join(tmpdir(), 'deepseek-harness-config-'))) as AbsoluteFilePath
  })

  afterEach(async () => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    await rm(dir, { recursive: true, force: true })
  })

  it('derives a stable route and credential marker from provider plus protocol', () => {
    expect(createDeepSeekHarnessDirectIdentity('anthropic', 'anthropic-messages')).toEqual({
      route: 'cherry-studio-codemate-481bd06fdd6c',
      credentialRef: 'CHERRY_STUDIO_CODEMATE_481BD06FDD6C_API_KEY'
    })
  })

  it('prefers a model endpoint and normalizes protocol-specific base URLs', () => {
    expect(
      resolveDeepSeekHarnessEndpoint(
        provider({
          defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_RESPONSES,
          endpointConfigs: {
            [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: 'https://api.anthropic.com/v1/' },
            [ENDPOINT_TYPE.OPENAI_RESPONSES]: {
              baseUrl: 'https://proxy.example/',
              dialect: { developerRole: true }
            }
          }
        }),
        model({ endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES] })
      )
    ).toEqual({
      endpoint: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
      protocol: 'anthropic-messages',
      baseUrl: 'https://api.anthropic.com'
    })

    expect(
      resolveDeepSeekHarnessEndpoint(provider(), model({ endpointTypes: [ENDPOINT_TYPE.OPENAI_RESPONSES] }))
    ).toEqual({
      endpoint: ENDPOINT_TYPE.OPENAI_RESPONSES,
      protocol: 'openai-responses',
      baseUrl: 'https://proxy.example/v1'
    })

    expect(() =>
      resolveDeepSeekHarnessEndpoint(provider(), model({ endpointTypes: [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT] }))
    ).toThrow('has no DeepSeek Harness compatible endpoint')
  })

  it('uses the selected OpenAI endpoint regardless of developer-role support', () => {
    const openAiFirstProvider = provider({
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
          baseUrl: 'https://proxy.example/v1',
          dialect: { developerRole: false }
        },
        [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: 'https://proxy.example/anthropic' }
      }
    })
    const openAiFirstModel = model({
      endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, ENDPOINT_TYPE.ANTHROPIC_MESSAGES]
    })

    expect(resolveDeepSeekHarnessEndpoint(openAiFirstProvider, openAiFirstModel)).toEqual({
      endpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      protocol: 'openai-completions',
      baseUrl: 'https://proxy.example/v1'
    })

    expect(resolveDeepSeekHarnessEndpoint(openAiFirstProvider, model({ endpointTypes: undefined }))).toEqual({
      endpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      protocol: 'openai-completions',
      baseUrl: 'https://proxy.example/v1'
    })

    expect(
      resolveDeepSeekHarnessEndpoint(
        {
          ...openAiFirstProvider,
          defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_RESPONSES,
          endpointConfigs: {
            [ENDPOINT_TYPE.OPENAI_RESPONSES]: { baseUrl: 'https://proxy.example/v1' },
            [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: 'https://proxy.example/anthropic' }
          }
        },
        model({ endpointTypes: [ENDPOINT_TYPE.OPENAI_RESPONSES, ENDPOINT_TYPE.ANTHROPIC_MESSAGES] })
      )
    ).toEqual({
      endpoint: ENDPOINT_TYPE.OPENAI_RESPONSES,
      protocol: 'openai-responses',
      baseUrl: 'https://proxy.example/v1'
    })
  })

  it('preserves comments, unrelated routes, and old managed models while selecting the new default', async () => {
    const identity = createDeepSeekHarnessDirectIdentity('anthropic', 'anthropic-messages')
    await writeFile(path.join(dir, '.credentials.yaml'), '# credentials note\nOTHER_KEY: keep\n', { mode: 0o600 })
    await writeFile(
      path.join(dir, 'settings.yaml'),
      `# settings note\nunrelated:\n  keep: true\nllm-pi-ai:\n  providers:\n    foreign-route:\n      apiKeyEnv: FOREIGN_KEY\n    ${identity.route}:\n      apiKeyEnv: ${identity.credentialRef}\n      headers:\n        Authorization: Bearer old-secret\n      models:\n        - id: old-model\n          name: Old model\nagent-default-model:\n  provider: old\n  model: old-model\n  reasoningEffort: high\n`,
      { mode: 0o600 }
    )

    await writeDeepSeekHarnessConfig(dir, projection())

    const credentialsText = await readFile(path.join(dir, '.credentials.yaml'), 'utf8')
    const settingsText = await readFile(path.join(dir, 'settings.yaml'), 'utf8')
    const settings = parse(settingsText)
    expect(credentialsText).toContain('# credentials note')
    expect(credentialsText).toContain('OTHER_KEY: keep')
    expect(settingsText).toContain('# settings note')
    expect(settings.unrelated).toEqual({ keep: true })
    expect(settings['llm-pi-ai'].providers['foreign-route']).toEqual({ apiKeyEnv: 'FOREIGN_KEY' })
    expect(settings['llm-pi-ai'].providers[identity.route].headers).toBeUndefined()
    expect(settings['llm-pi-ai'].providers[identity.route].models.map((item: { id: string }) => item.id)).toEqual([
      'old-model',
      'claude-sonnet'
    ])
    expect(settings['llm-pi-ai'].providers[identity.route].models[1]).toMatchObject({
      contextWindow: 200_000,
      maxTokens: 8192,
      input: ['text', 'image'],
      reasoningEfforts: { off: null, low: 'low', high: 'high' }
    })
    expect(settings['agent-default-model']).toBeUndefined()
    expect(parse(await readFile(path.join(dir, 'cordis.patch.yml'), 'utf8'))).toContainEqual({
      id: 'agent-default-model',
      config: { provider: identity.route, model: 'claude-sonnet' }
    })
    expect(settings['agent-presets']).toEqual({ default: 'code' })
  })

  it('preserves sibling credential entries without validating their names or values', async () => {
    const identity = createDeepSeekHarnessDirectIdentity('anthropic', 'anthropic-messages')
    await writeFile(path.join(dir, '.credentials.yaml'), 'external-key: value\ncount: 5\n', { mode: 0o600 })

    await writeDeepSeekHarnessConfig(dir, projection())

    expect(parse(await readFile(path.join(dir, '.credentials.yaml'), 'utf8'))).toEqual({
      'external-key': 'value',
      count: 5,
      [identity.credentialRef]: 'sk-sensitive'
    })
  })

  it('creates a versioned credentials store for a fresh Harness installation', async () => {
    await writeDeepSeekHarnessConfig(dir, projection())
    expect(parse(await readFile(path.join(dir, '.credentials.yaml'), 'utf8'))).toEqual({
      version: 1,
      refs: { [projection().credentialRef]: 'sk-sensitive' }
    })
  })

  it('nests the managed credential under refs and drops the top-level key DSH 0.1.1 rejects', async () => {
    const identity = createDeepSeekHarnessDirectIdentity('anthropic', 'anthropic-messages')
    await writeFile(
      path.join(dir, '.credentials.yaml'),
      `version: 1\nrefs:\n  OTHER_KEY: keep\n${identity.credentialRef}: sk-stale\n`,
      { mode: 0o600 }
    )

    await writeDeepSeekHarnessConfig(dir, projection())

    expect(parse(await readFile(path.join(dir, '.credentials.yaml'), 'utf8'))).toEqual({
      version: 1,
      refs: { OTHER_KEY: 'keep', [identity.credentialRef]: 'sk-sensitive' }
    })
  })

  it('heals every stale managed key at top-level of a version: 1 document while nesting user keys under refs', async () => {
    const identity = createDeepSeekHarnessDirectIdentity('anthropic', 'anthropic-messages')
    const staleHex = 'CHERRY_STUDIO_CODEMATE_AAAAAAAAAAAA_API_KEY'
    const staleGateway = 'CHERRY_STUDIO_CODEMATE_GATEWAY_API_KEY'
    await writeFile(
      path.join(dir, '.credentials.yaml'),
      `version: 1\nrefs:\n  OTHER_KEY: keep\n${staleHex}: sk-stale-a\n${staleGateway}: sk-stale-b\nDEEPSEEK_API_KEY: sk-user\n`,
      { mode: 0o600 }
    )

    await writeDeepSeekHarnessConfig(dir, projection())

    expect(parse(await readFile(path.join(dir, '.credentials.yaml'), 'utf8'))).toEqual({
      version: 1,
      refs: { OTHER_KEY: 'keep', DEEPSEEK_API_KEY: 'sk-user', [identity.credentialRef]: 'sk-sensitive' }
    })
  })

  it('keeps the flat layout for an emptied file so DSH 0.1.0 keeps reading it', async () => {
    await writeFile(path.join(dir, '.credentials.yaml'), '', { mode: 0o600 })

    await writeDeepSeekHarnessConfig(dir, projection())

    expect(parse(await readFile(path.join(dir, '.credentials.yaml'), 'utf8'))).toEqual({
      [projection().credentialRef]: 'sk-sensitive'
    })
  })

  it('repairs a scalar refs section and nests stray user keys so DSH 0.1.1 accepts the file', async () => {
    await writeFile(path.join(dir, '.credentials.yaml'), 'version: 1\nrefs: oops\nUSER_KEY: sk-user\n', {
      mode: 0o600
    })

    await writeDeepSeekHarnessConfig(dir, projection())

    expect(parse(await readFile(path.join(dir, '.credentials.yaml'), 'utf8'))).toEqual({
      version: 1,
      refs: { USER_KEY: 'sk-user', [projection().credentialRef]: 'sk-sensitive' }
    })
  })

  it('preserves the nested value when a top-level duplicate conflicts with it', async () => {
    await writeFile(
      path.join(dir, '.credentials.yaml'),
      'version: 1\nrefs:\n  DEEPSEEK_API_KEY: current-value\nDEEPSEEK_API_KEY: stale-value\n',
      { mode: 0o600 }
    )

    await writeDeepSeekHarnessConfig(dir, projection())

    expect(parse(await readFile(path.join(dir, '.credentials.yaml'), 'utf8'))).toEqual({
      version: 1,
      refs: { DEEPSEEK_API_KEY: 'current-value', [projection().credentialRef]: 'sk-sensitive' }
    })
  })

  it.each([
    ['null', 'null'],
    ['empty', '""']
  ])('moves the only usable credential into refs when the nested entry is %s', async (_label, nested) => {
    await writeFile(
      path.join(dir, '.credentials.yaml'),
      `version: 1\nrefs:\n  USER_KEY: ${nested}\nUSER_KEY: saved-value\n`,
      { mode: 0o600 }
    )

    await writeDeepSeekHarnessConfig(dir, projection())

    expect(parse(await readFile(path.join(dir, '.credentials.yaml'), 'utf8'))).toEqual({
      version: 1,
      refs: { USER_KEY: 'saved-value', [projection().credentialRef]: 'sk-sensitive' }
    })
  })

  it('preserves a non-string nested entry and its top-level duplicate instead of deleting the usable credential', async () => {
    const polluted = 'version: 1\nrefs:\n  USER_KEY: 123\nUSER_KEY: saved-value\n'
    await writeFile(path.join(dir, '.credentials.yaml'), polluted, { mode: 0o600 })

    await expect(healDeepSeekHarnessCredentials(dir)).resolves.toBe(false)
    expect(await readFile(path.join(dir, '.credentials.yaml'), 'utf8')).toBe(polluted)
  })

  it('keeps an anchored top-level credential that the nested entry aliases', async () => {
    const polluted = 'version: 1\nUSER_KEY: &shared saved-value\nrefs:\n  USER_KEY: *shared\n'
    await writeFile(path.join(dir, '.credentials.yaml'), polluted, { mode: 0o600 })

    await expect(healDeepSeekHarnessCredentials(dir)).resolves.toBe(false)
    expect(await readFile(path.join(dir, '.credentials.yaml'), 'utf8')).toBe(polluted)

    await writeDeepSeekHarnessConfig(dir, projection())

    expect(parse(await readFile(path.join(dir, '.credentials.yaml'), 'utf8'))).toEqual({
      version: 1,
      USER_KEY: 'saved-value',
      refs: { USER_KEY: 'saved-value', [projection().credentialRef]: 'sk-sensitive' }
    })
  })

  it('nests a literal copy of an anchored credential still referenced from records', async () => {
    await writeFile(
      path.join(dir, '.credentials.yaml'),
      'version: 1\nrefs: {}\nUSER_KEY: &shared saved-value\nrecords:\n  copy: *shared\n',
      { mode: 0o600 }
    )

    await expect(healDeepSeekHarnessCredentials(dir)).resolves.toBe(true)

    expect(parse(await readFile(path.join(dir, '.credentials.yaml'), 'utf8'))).toEqual({
      version: 1,
      USER_KEY: 'saved-value',
      refs: { USER_KEY: 'saved-value' },
      records: { copy: 'saved-value' }
    })
  })

  it('keeps a top-level entry whose key node is anchored and referenced elsewhere', async () => {
    await writeFile(
      path.join(dir, '.credentials.yaml'),
      'version: 1\nrefs: {}\n&k USER_KEY: saved-value\nrecords:\n  copy: *k\n',
      { mode: 0o600 }
    )

    await expect(healDeepSeekHarnessCredentials(dir)).resolves.toBe(true)

    expect(parse(await readFile(path.join(dir, '.credentials.yaml'), 'utf8'))).toEqual({
      version: 1,
      USER_KEY: 'saved-value',
      refs: { USER_KEY: 'saved-value' },
      records: { copy: 'USER_KEY' }
    })
  })

  it('keeps a managed entry holding an anchor referenced from records', async () => {
    const polluted =
      'version: 1\nrefs: {}\nCHERRY_STUDIO_CODEMATE_GATEWAY_API_KEY:\n  inner: &shared sk-stale\nrecords:\n  copy: *shared\n'
    await writeFile(path.join(dir, '.credentials.yaml'), polluted, { mode: 0o600 })

    await expect(healDeepSeekHarnessCredentials(dir)).resolves.toBe(false)
    expect(await readFile(path.join(dir, '.credentials.yaml'), 'utf8')).toBe(polluted)
  })

  it.each([
    ['empty', '""'],
    ['null', 'null']
  ])(
    'keeps an anchored %s nested credential referenced from records instead of rewriting its aliases',
    async (_label, nested) => {
      const polluted =
        `version: 1\nrefs:\n  USER_KEY: &shared ${nested}\nUSER_KEY: saved-value\n` +
        'records:\n  llm-pi-ai/foo:\n    kind: grant\n    payload:\n      token: *shared\n'
      await writeFile(path.join(dir, '.credentials.yaml'), polluted, { mode: 0o600 })

      await expect(healDeepSeekHarnessCredentials(dir)).resolves.toBe(false)
      expect(await readFile(path.join(dir, '.credentials.yaml'), 'utf8')).toBe(polluted)
    }
  )

  it('yields an empty nested credential whose refs key node is anchored and referenced elsewhere', async () => {
    await writeFile(
      path.join(dir, '.credentials.yaml'),
      'version: 1\nrefs:\n  &k USER_KEY: ""\nUSER_KEY: saved-value\nrecords:\n  copy: *k\n',
      { mode: 0o600 }
    )

    await expect(healDeepSeekHarnessCredentials(dir)).resolves.toBe(true)

    expect(parse(await readFile(path.join(dir, '.credentials.yaml'), 'utf8'))).toEqual({
      version: 1,
      refs: { USER_KEY: 'saved-value' },
      records: { copy: 'USER_KEY' }
    })
  })

  it('replaces a nested alias to an anchored empty value without mutating the anchor target', async () => {
    await writeFile(
      path.join(dir, '.credentials.yaml'),
      'version: 1\nrecords:\n  copy: &shared ""\nrefs:\n  USER_KEY: *shared\nUSER_KEY: saved-value\n',
      { mode: 0o600 }
    )

    await expect(healDeepSeekHarnessCredentials(dir)).resolves.toBe(true)

    expect(parse(await readFile(path.join(dir, '.credentials.yaml'), 'utf8'))).toEqual({
      version: 1,
      records: { copy: '' },
      refs: { USER_KEY: 'saved-value' }
    })
  })

  it('refuses to overwrite a managed refs entry anchored and referenced from records', async () => {
    const polluted = `version: 1\nrefs:\n  ${projection().credentialRef}: &shared ""\nrecords:\n  copy: *shared\n`
    await writeFile(path.join(dir, '.credentials.yaml'), polluted, { mode: 0o600 })

    await expect(writeDeepSeekHarnessConfig(dir, projection())).rejects.toThrow(/anchored/)
    expect(await readFile(path.join(dir, '.credentials.yaml'), 'utf8')).toBe(polluted)
  })

  it.each([
    ['anchored scalar', (ref: string) => `${ref}: &shared old-secret\nOTHER_KEY: *shared\n`],
    [
      'entry containing an anchored scalar',
      (ref: string) => `${ref}:\n  inner: &shared old-secret\nOTHER_KEY: *shared\n`
    ]
  ])('refuses to overwrite a flat credential with an %s referenced elsewhere', async (_label, build) => {
    const identity = createDeepSeekHarnessDirectIdentity('anthropic', 'anthropic-messages')
    const polluted = build(identity.credentialRef)
    await writeFile(path.join(dir, '.credentials.yaml'), polluted, { mode: 0o600 })

    await expect(writeDeepSeekHarnessConfig(dir, projection())).rejects.toThrow(/anchored/)
    expect(await readFile(path.join(dir, '.credentials.yaml'), 'utf8')).toBe(polluted)
  })

  it('replaces a flat alias credential without mutating the anchor target', async () => {
    const identity = createDeepSeekHarnessDirectIdentity('anthropic', 'anthropic-messages')
    await writeFile(
      path.join(dir, '.credentials.yaml'),
      `OTHER_KEY: &shared old-other\n${identity.credentialRef}: *shared\n`,
      { mode: 0o600 }
    )

    await writeDeepSeekHarnessConfig(dir, projection())

    expect(parse(await readFile(path.join(dir, '.credentials.yaml'), 'utf8'))).toEqual({
      OTHER_KEY: 'old-other',
      [identity.credentialRef]: 'sk-sensitive'
    })
  })

  it('leaves a stray credential in place when the refs section is anchored and referenced from records', async () => {
    const polluted = 'version: 1\nrefs: &refs\n  USER_KEY: ""\nUSER_KEY: saved-value\nrecords:\n  copy: *refs\n'
    await writeFile(path.join(dir, '.credentials.yaml'), polluted, { mode: 0o600 })

    await expect(healDeepSeekHarnessCredentials(dir)).resolves.toBe(false)
    expect(await readFile(path.join(dir, '.credentials.yaml'), 'utf8')).toBe(polluted)
  })

  it('refuses to write into a refs section anchored and referenced from records', async () => {
    const polluted = 'version: 1\nrefs: &refs\n  OTHER: keep\nrecords:\n  copy: *refs\n'
    await writeFile(path.join(dir, '.credentials.yaml'), polluted, { mode: 0o600 })

    await expect(writeDeepSeekHarnessConfig(dir, projection())).rejects.toThrow(/anchored/)
    expect(await readFile(path.join(dir, '.credentials.yaml'), 'utf8')).toBe(polluted)
  })

  it('writes other config files when the anchored refs section already holds the credential', async () => {
    const identity = createDeepSeekHarnessDirectIdentity('anthropic', 'anthropic-messages')
    await writeFile(
      path.join(dir, '.credentials.yaml'),
      `version: 1\nrefs: &refs\n  ${identity.credentialRef}: sk-sensitive\nrecords:\n  copy: *refs\n`,
      { mode: 0o600 }
    )

    await writeDeepSeekHarnessConfig(dir, projection())

    expect(parse(await readFile(path.join(dir, '.credentials.yaml'), 'utf8'))).toEqual({
      version: 1,
      refs: { [identity.credentialRef]: 'sk-sensitive' },
      records: { copy: { [identity.credentialRef]: 'sk-sensitive' } }
    })
  })

  it('leaves an anchored document referenced from its own records untouched', async () => {
    const polluted =
      '--- &root\nversion: 1\nrefs: {}\nCHERRY_STUDIO_CODEMATE_GATEWAY_API_KEY: sk-stale\nrecords:\n  self: *root\n'
    await writeFile(path.join(dir, '.credentials.yaml'), polluted, { mode: 0o600 })

    await expect(healDeepSeekHarnessCredentials(dir)).resolves.toBe(false)
    expect(await readFile(path.join(dir, '.credentials.yaml'), 'utf8')).toBe(polluted)
    await expect(writeDeepSeekHarnessConfig(dir, projection())).rejects.toThrow(/anchored/)
    expect(await readFile(path.join(dir, '.credentials.yaml'), 'utf8')).toBe(polluted)
  })

  it('resolves a nested alias to the anchor definition preceding it when anchors are redefined', async () => {
    await writeFile(
      path.join(dir, '.credentials.yaml'),
      'version: 1\nrecords:\n  first: &shared ""\n  second: &shared usable-value\nrefs:\n  USER_KEY: *shared\nUSER_KEY: stale-value\n',
      { mode: 0o600 }
    )

    await expect(healDeepSeekHarnessCredentials(dir)).resolves.toBe(true)

    expect(parse(await readFile(path.join(dir, '.credentials.yaml'), 'utf8'))).toEqual({
      version: 1,
      records: { first: '', second: 'usable-value' },
      refs: { USER_KEY: 'usable-value' }
    })
  })

  it('yields a nested alias resolving to a redefined empty anchor to the saved top-level value', async () => {
    await writeFile(
      path.join(dir, '.credentials.yaml'),
      'version: 1\nrecords:\n  first: &shared usable-value\n  second: &shared ""\nrefs:\n  USER_KEY: *shared\nUSER_KEY: saved-value\n',
      { mode: 0o600 }
    )

    await expect(healDeepSeekHarnessCredentials(dir)).resolves.toBe(true)

    expect(parse(await readFile(path.join(dir, '.credentials.yaml'), 'utf8'))).toEqual({
      version: 1,
      records: { first: 'usable-value', second: '' },
      refs: { USER_KEY: 'saved-value' }
    })
  })

  it('heals a top-level alias credential by nesting its resolved value without touching the anchor target', async () => {
    await writeFile(
      path.join(dir, '.credentials.yaml'),
      'version: 1\nrecords:\n  copy: &shared saved-value\nrefs: {}\nUSER_KEY: *shared\n',
      { mode: 0o600 }
    )

    await expect(healDeepSeekHarnessCredentials(dir)).resolves.toBe(true)

    expect(parse(await readFile(path.join(dir, '.credentials.yaml'), 'utf8'))).toEqual({
      version: 1,
      records: { copy: 'saved-value' },
      refs: { USER_KEY: 'saved-value' }
    })
  })

  it('preserves the usable credential behind an alias-keyed refs entry instead of shadowing it', async () => {
    await writeFile(
      path.join(dir, '.credentials.yaml'),
      'version: 1\nrefs:\n  KEY_HOLDER: &k USER_KEY\n  *k : current-value\nUSER_KEY: stale-value\n',
      { mode: 0o600 }
    )

    await expect(healDeepSeekHarnessCredentials(dir)).resolves.toBe(true)

    const text = await readFile(path.join(dir, '.credentials.yaml'), 'utf8')
    expect(text).toContain('*k')
    expect(text).not.toContain('\n  USER_KEY:')
    expect(parse(text)).toEqual({
      version: 1,
      refs: { KEY_HOLDER: 'USER_KEY', USER_KEY: 'current-value' }
    })
  })

  it('yields an empty alias-keyed refs entry to the saved top-level value without duplicating the key', async () => {
    await writeFile(
      path.join(dir, '.credentials.yaml'),
      'version: 1\nrefs:\n  KEY_HOLDER: &k USER_KEY\n  *k : ""\nUSER_KEY: saved-value\n',
      { mode: 0o600 }
    )

    await expect(healDeepSeekHarnessCredentials(dir)).resolves.toBe(true)

    const text = await readFile(path.join(dir, '.credentials.yaml'), 'utf8')
    expect(text).toContain('*k')
    expect(text).not.toContain('\n  USER_KEY:')
    expect(parse(text)).toEqual({
      version: 1,
      refs: { KEY_HOLDER: 'USER_KEY', USER_KEY: 'saved-value' }
    })
  })

  it('keeps an anchored empty alias-keyed refs entry referenced from records instead of rewriting its aliases', async () => {
    const polluted =
      'version: 1\nrefs:\n  KEY_HOLDER: &k USER_KEY\n  *k : &shared ""\nUSER_KEY: saved-value\nrecords:\n  copy: *shared\n'
    await writeFile(path.join(dir, '.credentials.yaml'), polluted, { mode: 0o600 })

    await expect(healDeepSeekHarnessCredentials(dir)).resolves.toBe(false)
    expect(await readFile(path.join(dir, '.credentials.yaml'), 'utf8')).toBe(polluted)
  })

  it('heals alias-keyed version and refs sections whose anchors are defined under records', async () => {
    await writeFile(
      path.join(dir, '.credentials.yaml'),
      'records:\n  version-holder: &v version\n  refs-holder: &r refs\n  key-holder: &k USER_KEY\n*v : 1\n*r :\n  *k : current-value\nUSER_KEY: stale-value\n',
      { mode: 0o600 }
    )

    await expect(healDeepSeekHarnessCredentials(dir)).resolves.toBe(true)

    expect(parse(await readFile(path.join(dir, '.credentials.yaml'), 'utf8'))).toEqual({
      records: { 'version-holder': 'version', 'refs-holder': 'refs', 'key-holder': 'USER_KEY' },
      version: 1,
      refs: { USER_KEY: 'current-value' }
    })
  })

  it('heals a top-level alias-keyed credential whose anchor is defined under refs', async () => {
    await writeFile(
      path.join(dir, '.credentials.yaml'),
      'version: 1\nrefs:\n  KEY_HOLDER: &k USER_KEY\n*k : saved-value\n',
      { mode: 0o600 }
    )

    await expect(healDeepSeekHarnessCredentials(dir)).resolves.toBe(true)

    expect(parse(await readFile(path.join(dir, '.credentials.yaml'), 'utf8'))).toEqual({
      version: 1,
      refs: { KEY_HOLDER: 'USER_KEY', USER_KEY: 'saved-value' }
    })
  })

  it('updates an alias-keyed managed refs entry in place on a direct write', async () => {
    const identity = createDeepSeekHarnessDirectIdentity('anthropic', 'anthropic-messages')
    await writeFile(
      path.join(dir, '.credentials.yaml'),
      `version: 1\nrefs:\n  KEY_HOLDER: &k ${identity.credentialRef}\n  *k : old-secret\n`,
      { mode: 0o600 }
    )

    await writeDeepSeekHarnessConfig(dir, projection())

    const text = await readFile(path.join(dir, '.credentials.yaml'), 'utf8')
    expect(text).toContain('*k')
    expect(text).not.toContain(`\n  ${identity.credentialRef}:`)
    expect(parse(text)).toEqual({
      version: 1,
      refs: { KEY_HOLDER: identity.credentialRef, [identity.credentialRef]: 'sk-sensitive' }
    })
  })

  it('refuses to overwrite an alias-keyed managed refs entry anchored and referenced from records', async () => {
    const identity = createDeepSeekHarnessDirectIdentity('anthropic', 'anthropic-messages')
    const polluted = `version: 1\nrefs:\n  KEY_HOLDER: &k ${identity.credentialRef}\n  *k : &shared old-secret\nrecords:\n  copy: *shared\n`
    await writeFile(path.join(dir, '.credentials.yaml'), polluted, { mode: 0o600 })

    await expect(writeDeepSeekHarnessConfig(dir, projection())).rejects.toThrow(/anchored/)
    expect(await readFile(path.join(dir, '.credentials.yaml'), 'utf8')).toBe(polluted)
  })

  it('updates an alias-keyed flat credential in place on a direct write', async () => {
    const identity = createDeepSeekHarnessDirectIdentity('anthropic', 'anthropic-messages')
    await writeFile(path.join(dir, '.credentials.yaml'), `OTHER_KEY: &k ${identity.credentialRef}\n*k : old-secret\n`, {
      mode: 0o600
    })

    await writeDeepSeekHarnessConfig(dir, projection())

    const text = await readFile(path.join(dir, '.credentials.yaml'), 'utf8')
    expect(text).toContain('*k')
    expect(text).not.toContain(`\n${identity.credentialRef}:`)
    expect(parse(text)).toEqual({
      OTHER_KEY: identity.credentialRef,
      [identity.credentialRef]: 'sk-sensitive'
    })
  })

  it('deletes a managed entry whose anchor is only referenced inside itself', async () => {
    await writeFile(
      path.join(dir, '.credentials.yaml'),
      'version: 1\nrefs: {}\nCHERRY_STUDIO_CODEMATE_GATEWAY_API_KEY:\n  inner: &shared sk-stale\n  copy: *shared\n',
      { mode: 0o600 }
    )

    await expect(healDeepSeekHarnessCredentials(dir)).resolves.toBe(true)

    expect(parse(await readFile(path.join(dir, '.credentials.yaml'), 'utf8'))).toEqual({ version: 1, refs: {} })
  })

  it('overwrites a flat credential whose anchor is only referenced inside itself', async () => {
    const identity = createDeepSeekHarnessDirectIdentity('anthropic', 'anthropic-messages')
    await writeFile(
      path.join(dir, '.credentials.yaml'),
      `${identity.credentialRef}:\n  inner: &shared old-secret\n  copy: *shared\nOTHER_KEY: keep\n`,
      { mode: 0o600 }
    )

    await writeDeepSeekHarnessConfig(dir, projection())

    expect(parse(await readFile(path.join(dir, '.credentials.yaml'), 'utf8'))).toEqual({
      OTHER_KEY: 'keep',
      [identity.credentialRef]: 'sk-sensitive'
    })
  })

  it('overwrites a flat credential whose anchor was redefined after the referencing alias', async () => {
    const identity = createDeepSeekHarnessDirectIdentity('anthropic', 'anthropic-messages')
    await writeFile(
      path.join(dir, '.credentials.yaml'),
      `OTHER_KEY: &shared first-value\nrecords:\n  copy: *shared\n${identity.credentialRef}: &shared old-secret\n`,
      { mode: 0o600 }
    )

    await writeDeepSeekHarnessConfig(dir, projection())

    expect(parse(await readFile(path.join(dir, '.credentials.yaml'), 'utf8'))).toEqual({
      OTHER_KEY: 'first-value',
      records: { copy: 'first-value' },
      [identity.credentialRef]: 'sk-sensitive'
    })
  })

  it('heals a top-level credential whose anchor was redefined after the referencing alias', async () => {
    await writeFile(
      path.join(dir, '.credentials.yaml'),
      'version: 1\nrecords:\n  first: &shared other-value\n  copy: *shared\nrefs: {}\nUSER_KEY: &shared saved-value\n',
      { mode: 0o600 }
    )

    await expect(healDeepSeekHarnessCredentials(dir)).resolves.toBe(true)

    expect(parse(await readFile(path.join(dir, '.credentials.yaml'), 'utf8'))).toEqual({
      version: 1,
      records: { first: 'other-value', copy: 'other-value' },
      refs: { USER_KEY: 'saved-value' }
    })
  })

  it('yields an empty nested credential whose anchor was redefined after the referencing alias', async () => {
    await writeFile(
      path.join(dir, '.credentials.yaml'),
      'version: 1\nrecords:\n  first: &shared other-value\n  copy: *shared\nrefs:\n  USER_KEY: &shared ""\nUSER_KEY: saved-value\n',
      { mode: 0o600 }
    )

    await expect(healDeepSeekHarnessCredentials(dir)).resolves.toBe(true)

    expect(parse(await readFile(path.join(dir, '.credentials.yaml'), 'utf8'))).toEqual({
      version: 1,
      records: { first: 'other-value', copy: 'other-value' },
      refs: { USER_KEY: 'saved-value' }
    })
  })

  it('leaves a sequence refs section untouched instead of discarding user data', async () => {
    const polluted = 'version: 1\nrefs:\n  - USER_KEY: saved-value\nUSER_KEY: sk-user\n'
    await writeFile(path.join(dir, '.credentials.yaml'), polluted, { mode: 0o600 })

    await expect(healDeepSeekHarnessCredentials(dir)).resolves.toBe(false)
    expect(await readFile(path.join(dir, '.credentials.yaml'), 'utf8')).toBe(polluted)
  })

  it('leaves a healthy records-only store untouched when healing', async () => {
    const healthy = 'version: 1\nrecords: {}\n'
    await writeFile(path.join(dir, '.credentials.yaml'), healthy, { mode: 0o600 })

    await expect(healDeepSeekHarnessCredentials(dir)).resolves.toBe(false)
    expect(await readFile(path.join(dir, '.credentials.yaml'), 'utf8')).toBe(healthy)
  })

  it('drops managed pollution with non-string values but leaves foreign entries for DSH to report', async () => {
    await writeFile(
      path.join(dir, '.credentials.yaml'),
      'version: 1\nrefs: {}\nCHERRY_STUDIO_CODEMATE_GATEWAY_API_KEY: 123\ncount: 5\n',
      { mode: 0o600 }
    )

    await writeDeepSeekHarnessConfig(dir, projection())

    expect(parse(await readFile(path.join(dir, '.credentials.yaml'), 'utf8'))).toEqual({
      version: 1,
      refs: { [projection().credentialRef]: 'sk-sensitive' },
      count: 5
    })
  })

  it('heals stale top-level entries without writing a new secret', async () => {
    await writeFile(
      path.join(dir, '.credentials.yaml'),
      'version: 1\nrefs:\n  OTHER: keep\nCHERRY_STUDIO_CODEMATE_GATEWAY_API_KEY: sk-stale\nUSER_KEY: sk-user\n',
      { mode: 0o600 }
    )

    await expect(healDeepSeekHarnessCredentials(dir)).resolves.toBe(true)
    expect(parse(await readFile(path.join(dir, '.credentials.yaml'), 'utf8'))).toEqual({
      version: 1,
      refs: { OTHER: 'keep', USER_KEY: 'sk-user' }
    })
    await expect(healDeepSeekHarnessCredentials(dir)).resolves.toBe(false)
  })

  it('leaves a missing, flat, or empty credentials file untouched when healing', async () => {
    await expect(healDeepSeekHarnessCredentials(dir)).resolves.toBe(false)
    await expect(readFile(path.join(dir, '.credentials.yaml'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })

    await writeFile(path.join(dir, '.credentials.yaml'), 'FLAT_KEY: flat\n', { mode: 0o600 })
    await expect(healDeepSeekHarnessCredentials(dir)).resolves.toBe(false)
    expect(await readFile(path.join(dir, '.credentials.yaml'), 'utf8')).toBe('FLAT_KEY: flat\n')

    await writeFile(path.join(dir, '.credentials.yaml'), '', { mode: 0o600 })
    await expect(healDeepSeekHarnessCredentials(dir)).resolves.toBe(false)
    expect(await readFile(path.join(dir, '.credentials.yaml'), 'utf8')).toBe('')
  })

  it('keeps the flat layout pre-0.1.1 DSH reads, including a credential named version', async () => {
    const identity = createDeepSeekHarnessDirectIdentity('anthropic', 'anthropic-messages')

    await writeFile(path.join(dir, '.credentials.yaml'), 'EXISTING_KEY: existing\n', { mode: 0o600 })
    await writeDeepSeekHarnessConfig(dir, projection())
    expect(parse(await readFile(path.join(dir, '.credentials.yaml'), 'utf8'))).toEqual({
      EXISTING_KEY: 'existing',
      [identity.credentialRef]: 'sk-sensitive'
    })

    await writeFile(path.join(dir, '.credentials.yaml'), 'version: sk-legacy\n', { mode: 0o600 })
    await writeDeepSeekHarnessConfig(dir, projection())
    expect(parse(await readFile(path.join(dir, '.credentials.yaml'), 'utf8'))).toEqual({
      version: 'sk-legacy',
      [identity.credentialRef]: 'sk-sensitive'
    })
  })

  it('rejects an invalid managed credential reference', async () => {
    await expect(
      writeDeepSeekHarnessConfig(dir, { ...projection(), credentialRef: 'invalid-reference' })
    ).rejects.toThrow('DeepSeek Harness credential reference "invalid-reference" is invalid')
  })

  it('keeps the shared Harness preset unchanged when CodeMate is set to inherit it', async () => {
    await writeFile(path.join(dir, 'settings.yaml'), 'agent-presets:\n  # chosen in DSH\n  default: custom-preset\n', {
      mode: 0o600
    })

    await writeDeepSeekHarnessConfig(dir, { ...projection(), agentPreset: 'inherit' })

    const settingsText = await readFile(path.join(dir, 'settings.yaml'), 'utf8')
    expect(settingsText).toContain('# chosen in DSH')
    expect(parse(settingsText)['agent-presets']).toEqual({ default: 'custom-preset' })
  })

  it('creates a private Harness directory and private config files', async () => {
    const configDir = path.join(dir, 'fresh') as AbsoluteFilePath
    await writeDeepSeekHarnessConfig(configDir, projection())
    if (process.platform === 'win32') return

    expect((await stat(configDir)).mode & 0o777).toBe(0o700)
    expect((await stat(path.join(configDir, '.credentials.yaml'))).mode & 0o777).toBe(0o600)
    expect((await stat(path.join(configDir, 'settings.yaml'))).mode & 0o777).toBe(0o600)
  })

  it('writes a DSH-compatible non-reasoning marker instead of an invalid off-only effort map', async () => {
    const nonReasoningProjection = {
      ...projection(),
      model: model({ reasoning: { selectableEfforts: ['none'] } })
    }
    await writeDeepSeekHarnessConfig(dir, nonReasoningProjection)

    const settings = parse(await readFile(path.join(dir, 'settings.yaml'), 'utf8'))
    expect(settings['llm-pi-ai'].providers[nonReasoningProjection.route].models[0].reasoningEfforts).toBe(false)
  })

  it('refuses to overwrite a deterministic route without the CodeMate credential marker', async () => {
    const identity = createDeepSeekHarnessDirectIdentity('anthropic', 'anthropic-messages')
    const original = `llm-pi-ai:\n  providers:\n    ${identity.route}:\n      apiKeyEnv: USER_OWNED_KEY\n`
    await writeFile(path.join(dir, 'settings.yaml'), original, { mode: 0o600 })

    await expect(writeDeepSeekHarnessConfig(dir, projection())).rejects.toThrow('is not owned by CodeMate')
    expect(await readFile(path.join(dir, 'settings.yaml'), 'utf8')).toBe(original)
  })

  it('does not expose existing credential contents through YAML diagnostics', async () => {
    await writeFile(path.join(dir, '.credentials.yaml'), 'BROKEN: "sk-existing-secret\n', { mode: 0o600 })

    const write = writeDeepSeekHarnessConfig(dir, projection())
    await expect(write).rejects.toThrow('Invalid DeepSeek Harness YAML')
    await expect(write).rejects.not.toThrow('sk-existing-secret')
  })

  it('rolls back the credential file when the settings replacement fails', async () => {
    const credentialsPath = path.join(dir, '.credentials.yaml')
    const settingsPath = path.join(dir, 'settings.yaml')
    await writeFile(credentialsPath, 'ORIGINAL_KEY: original\n', { mode: 0o600 })
    await writeFile(settingsPath, 'unrelated: original\n', { mode: 0o600 })
    mocks.failSettingsWrite = true

    await expect(writeDeepSeekHarnessConfig(dir, projection())).rejects.toThrow('injected settings write failure')
    expect(await readFile(credentialsPath, 'utf8')).toBe('ORIGINAL_KEY: original\n')
    expect(await readFile(settingsPath, 'utf8')).toBe('unrelated: original\n')
  })

  it('updates only the final matching default-model override and preserves unrelated profile patches', async () => {
    const profilePath = path.join(dir, 'cordis.patch.yml')
    await writeFile(
      profilePath,
      '# profile note\n- id: other-plugin\n  config:\n    keep: true\n- id: agent-default-model\n  config:\n    provider: old\n    model: old\n    reasoningEffort: high\n'
    )
    await writeDeepSeekHarnessConfig(dir, projection())
    const once = await readFile(profilePath, 'utf8')
    expect(once).toContain('# profile note')
    expect(parse(once)).toEqual(
      expect.arrayContaining([
        { id: 'other-plugin', config: { keep: true } },
        { id: 'agent-default-model', config: { provider: projection().route, model: 'claude-sonnet' } }
      ])
    )
    await writeDeepSeekHarnessConfig(dir, projection())
    expect(await readFile(profilePath, 'utf8')).toBe(once)
  })

  it('enables the official headless credential readers without changing other profile overrides', async () => {
    const headlessDir = path.join(dir, 'profiles', 'headless')
    await mkdir(headlessDir, { recursive: true })
    const target = path.join(headlessDir, 'cordis.patch.yml')
    await writeFile(
      target,
      '# headless note\n- id: credentials\n  disabled: true\n  config:\n    watch: false\n- id: hmr\n  disabled: true\n'
    )
    await writeDeepSeekHarnessConfig(dir, projection())
    const text = await readFile(target, 'utf8')
    expect(text).toContain('# headless note')
    expect(parse(text)).toEqual([
      { id: 'credentials', disabled: false, config: { watch: false } },
      { id: 'hmr', disabled: true },
      { id: 'authorization', disabled: false },
      { id: 'deepseek-account', disabled: false }
    ])
    const receipt = await writeDeepSeekHarnessConfig(dir, projection())
    await writeFile(target, receipt.headless.written + '# user edit\n')
    expect(await rollbackDeepSeekHarnessConfig(receipt)).toBe(false)
    expect(await readFile(target, 'utf8')).toContain('# user edit')
  })

  it('rolls back every config file if the headless profile write fails', async () => {
    mocks.failHeadlessWrite = true
    await expect(writeDeepSeekHarnessConfig(dir, projection())).rejects.toThrow('injected headless write failure')
    for (const name of ['settings.yaml', '.credentials.yaml', 'cordis.patch.yml', 'profiles/headless/cordis.patch.yml'])
      await expect(readFile(path.join(dir, name), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('applies the same default to ACP while preserving its unrelated profile settings', async () => {
    const profile = path.join(dir, 'profiles', 'acp', 'cordis.patch.yml')
    await mkdir(path.dirname(profile), { recursive: true })
    await writeFile(
      profile,
      '# ACP note\n- id: acp\n  config:\n    model: old\n    sessionListPageSize: 20\n- id: hmr\n  disabled: true\n'
    )
    const receipt = await writeDeepSeekHarnessConfig(dir, projection())
    const content = await readFile(profile, 'utf8')
    expect(content).toContain('# ACP note')
    expect(parse(content)).toContainEqual({
      id: 'acp',
      config: { provider: projection().route, model: 'claude-sonnet', sessionListPageSize: 20 }
    })
    expect(parse(content)).toContainEqual({ id: 'hmr', disabled: true })
    expect(parse(content)).toContainEqual(
      expect.objectContaining({
        id: 'llm-pi-ai',
        config: expect.objectContaining({
          providers: expect.objectContaining({
            [projection().route]: expect.objectContaining({
              apiKeyEnv: projection().credentialRef,
              baseURL: 'https://api.anthropic.com'
            })
          })
        })
      })
    )
    expect(await rollbackDeepSeekHarnessConfig(receipt)).toBe(true)
    expect(await readFile(profile, 'utf8')).toContain('model: old')
  })

  it('keeps every selected model shared across profiles after DSH consumes legacy settings', async () => {
    const first = projection()
    await writeDeepSeekHarnessConfig(dir, first)
    await unlink(path.join(dir, 'settings.yaml'))
    const second = { ...first, modelId: 'second-model', model: model({ apiModelId: 'second-model' }) }
    await writeDeepSeekHarnessConfig(dir, second)
    await unlink(path.join(dir, 'settings.yaml'))
    await writeDeepSeekHarnessConfig(dir, {
      ...second,
      ...createDeepSeekHarnessDirectIdentity('another-provider', 'anthropic-messages')
    })

    const shared = parse(await readFile(path.join(dir, 'cordis.patch.yml'), 'utf8'))
    const providers = shared.find((entry: { id: string }) => entry.id === 'llm-pi-ai').config.providers
    expect(providers[first.route].models.map((entry: { id: string }) => entry.id)).toEqual([
      'claude-sonnet',
      'second-model'
    ])
    expect(providers[first.route]).toMatchObject({ apiKeyEnv: first.credentialRef, baseURL: first.baseUrl })
  })

  it('recovers an already migrated ACP model catalog into the shared profile without copying foreign routes', async () => {
    const { route, credentialRef } = projection()
    const acp = path.join(dir, 'profiles', 'acp', 'cordis.patch.yml')
    await mkdir(path.dirname(acp), { recursive: true })
    await writeFile(
      acp,
      `- id: llm-pi-ai\n  config:\n    providers:\n      ${route}:\n        apiKeyEnv: ${credentialRef}\n        models:\n          - id: previous-model\n      user-route:\n        apiKeyEnv: USER_KEY\n`
    )
    await writeDeepSeekHarnessConfig(dir, projection())
    const shared = parse(await readFile(path.join(dir, 'cordis.patch.yml'), 'utf8'))
    const providers = shared.find((entry: { id: string }) => entry.id === 'llm-pi-ai').config.providers
    expect(providers[route].models.map((entry: { id: string }) => entry.id)).toEqual([
      'previous-model',
      'claude-sonnet'
    ])
    expect(providers['user-route']).toBeUndefined()
    expect(
      parse(await readFile(acp, 'utf8')).find((entry: { id: string }) => entry.id === 'llm-pi-ai').config.providers[
        'user-route'
      ]
    ).toEqual({ apiKeyEnv: 'USER_KEY' })
  })

  it('restores every file when the final ACP profile write fails', async () => {
    mocks.failAcpWrite = true
    await expect(writeDeepSeekHarnessConfig(dir, projection())).rejects.toThrow('injected ACP write failure')
    for (const name of [
      'settings.yaml',
      '.credentials.yaml',
      'cordis.patch.yml',
      'profiles/headless/cordis.patch.yml',
      'profiles/acp/cordis.patch.yml'
    ])
      await expect(readFile(path.join(dir, name), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('restores all three files if the final profile write fails', async () => {
    const originals = {
      'settings.yaml': 'unrelated: original\n',
      '.credentials.yaml': 'ORIGINAL: secret\n',
      'cordis.patch.yml': '- id: custom\n  disabled: true\n'
    }
    for (const [name, content] of Object.entries(originals)) await writeFile(path.join(dir, name), content)
    mocks.failProfileWrite = true
    await expect(writeDeepSeekHarnessConfig(dir, projection())).rejects.toThrow('injected profile write failure')
    for (const [name, content] of Object.entries(originals))
      expect(await readFile(path.join(dir, name), 'utf8')).toBe(content)
  })

  it('refuses to overwrite malformed profile patches or undo a subsequent user profile edit', async () => {
    const profilePath = path.join(dir, 'cordis.patch.yml')
    await writeFile(profilePath, 'not: a sequence\n')
    await expect(writeDeepSeekHarnessConfig(dir, projection())).rejects.toThrow('must contain a YAML sequence')
    await expect(readFile(path.join(dir, 'settings.yaml'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    await unlink(profilePath)
    const receipt = await writeDeepSeekHarnessConfig(dir, projection())
    await writeFile(profilePath, receipt.profile.written + '# user edit\n')
    expect(await rollbackDeepSeekHarnessConfig(receipt)).toBe(false)
    expect(await readFile(profilePath, 'utf8')).toContain('# user edit')
  })

  it('rolls back a completed write only while all files still match its bytes', async () => {
    const settingsPath = path.join(dir, 'settings.yaml')
    const receipt = await writeDeepSeekHarnessConfig(dir, projection())
    expect(await rollbackDeepSeekHarnessConfig(receipt)).toBe(true)
    await expect(readFile(settingsPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readFile(path.join(dir, 'cordis.patch.yml'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })

    const concurrentReceipt = await writeDeepSeekHarnessConfig(dir, projection())
    await writeFile(settingsPath, `${concurrentReceipt.settings.written}# user edit\n`, { mode: 0o600 })
    expect(await rollbackDeepSeekHarnessConfig(concurrentReceipt)).toBe(false)
    expect(await readFile(settingsPath, 'utf8')).toContain('# user edit')
  })

  it('serializes raw edits with model synchronization and retains unrelated native settings', async () => {
    let release!: () => void
    let entered!: () => void
    const ready = new Promise<void>((resolve) => {
      entered = resolve
    })
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const edit = withDeepSeekHarnessConfigLock(dir, async () => {
      entered()
      await held
      await writeFile(path.join(dir, 'settings.yaml'), 'custom: preserved\n', { mode: 0o600 })
    })
    await ready
    const sync = writeDeepSeekHarnessConfig(dir, projection())
    try {
      await new Promise((resolve) => setTimeout(resolve, 40))
      await expect(readFile(path.join(dir, '.credentials.yaml'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      release()
      await Promise.all([edit, sync])
    }
    expect(parse(await readFile(path.join(dir, 'settings.yaml'), 'utf8')).custom).toBe('preserved')
    await expect(readFile(path.join(dir, 'settings.yaml.lock'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it.each(['.credentials.yaml.lock', 'profiles/headless/package.json.lock'])(
    'waits for the native writer lock %s without deleting it',
    async (lockFile) => {
      const lockPath = path.join(dir, lockFile)
      await mkdir(path.dirname(lockPath), { recursive: true })
      await writeFile(lockPath, 'external owner', { mode: 0o600 })
      const pendingWrite = writeDeepSeekHarnessConfig(dir, projection())
      await new Promise((resolve) => setTimeout(resolve, 60))
      expect(await readFile(lockPath, 'utf8')).toBe('external owner')
      await unlink(lockPath)
      await expect(pendingWrite).resolves.toBeDefined()
    }
  )

  it('heals credentials without waiting for an unrelated profile lock', async () => {
    const lockPath = path.join(dir, 'profiles/headless/package.json.lock')
    await mkdir(path.dirname(lockPath), { recursive: true })
    await writeFile(lockPath, 'external owner', { mode: 0o600 })
    await writeFile(
      path.join(dir, '.credentials.yaml'),
      'version: 1\nrefs: {}\nCHERRY_STUDIO_CODEMATE_GATEWAY_API_KEY: sk-stale\n',
      { mode: 0o600 }
    )

    await expect(healDeepSeekHarnessCredentials(dir)).resolves.toBe(true)

    expect(parse(await readFile(path.join(dir, '.credentials.yaml'), 'utf8'))).toEqual({ version: 1, refs: {} })
    expect(await readFile(lockPath, 'utf8')).toBe('external owner')
  })

  it('waits past the generic lock timeout for a credentials lock held by a live DSH writer', async () => {
    // DSH record mutations can hold the shared credentials lock across a
    // provider round trip; its own writers wait 30s for this lock.
    const lockPath = path.join(dir, '.credentials.yaml.lock')
    await writeFile(lockPath, 'external owner', { mode: 0o600 })
    await writeFile(
      path.join(dir, '.credentials.yaml'),
      'version: 1\nrefs: {}\nCHERRY_STUDIO_CODEMATE_GATEWAY_API_KEY: sk-stale\n',
      { mode: 0o600 }
    )

    const outcome = healDeepSeekHarnessCredentials(dir).then(
      () => 'resolved',
      () => 'rejected'
    )
    await new Promise((resolve) => setTimeout(resolve, 2100))
    await unlink(lockPath)

    await expect(outcome).resolves.toBe('resolved')
    expect(parse(await readFile(path.join(dir, '.credentials.yaml'), 'utf8'))).toEqual({ version: 1, refs: {} })
  })

  it('reclaims a managed lock after its owner process has exited', async () => {
    const lockPath = path.join(dir, '.credentials.yaml.lock')
    await writeFile(lockPath, JSON.stringify({ version: 1, pid: 424242, token: 'orphaned-owner' }), { mode: 0o600 })
    vi.spyOn(process, 'kill').mockImplementation((pid: number, signal?: string | number) => {
      if (pid === 424242 && signal === 0) {
        throw Object.assign(new Error('process not found'), { code: 'ESRCH' })
      }
      return true
    })

    await expect(writeDeepSeekHarnessConfig(dir, projection())).resolves.toBeDefined()
    await expect(readFile(lockPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it.each([
    {
      protocol: 'openai-completions' as const,
      supportsDeveloperRole: false,
      expectedCompat: { supportsDeveloperRole: false }
    },
    {
      protocol: 'openai-responses' as const,
      supportsDeveloperRole: true,
      expectedCompat: { supportsDeveloperRole: true }
    },
    { protocol: 'anthropic-messages' as const, supportsDeveloperRole: false, expectedCompat: undefined }
  ])(
    'writes compat.supportsDeveloperRole for $protocol ($supportsDeveloperRole)',
    async ({ protocol, supportsDeveloperRole, expectedCompat }) => {
      const target = {
        ...projection(),
        ...createDeepSeekHarnessDirectIdentity('custom-relay', protocol),
        protocol,
        baseUrl: protocol === 'anthropic-messages' ? 'https://relay.example' : 'https://relay.example/v1',
        supportsDeveloperRole
      }
      await writeDeepSeekHarnessConfig(dir, target)

      const settings = parse(await readFile(path.join(dir, 'settings.yaml'), 'utf8'))
      const configuredModel = settings['llm-pi-ai'].providers[target.route].models[0]
      expect(configuredModel.compat).toEqual(expectedCompat)

      const profile = parse(await readFile(path.join(dir, 'cordis.patch.yml'), 'utf8'))
      const profileProviders = profile.find((entry: { id: string }) => entry.id === 'llm-pi-ai').config.providers
      expect(profileProviders[target.route].models[0].compat).toEqual(expectedCompat)
    }
  )
})
