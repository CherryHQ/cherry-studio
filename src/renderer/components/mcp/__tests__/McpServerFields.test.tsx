import { zodResolver } from '@hookform/resolvers/zod'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18n from 'i18next'
import { useForm } from 'react-hook-form'
import { describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'
import { Form } from '@cherrystudio/ui'
import type { McpServer } from '@shared/data/types/mcpServer'

import {
  buildMcpSchema,
  type McpFormValues,
  McpTransportFields,
  resolveMcpConfigInstallSource,
  resolveMcpConfigTransportType,
  showsEnvEditor,
  toMcpFormDefaultValues,
  toMcpServerFields,
  useMcpRegistryState
} from '../McpServerFields'

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal<typeof CherryStudioUi>())

const stdioFormValues = (overrides: Partial<McpFormValues> = {}): McpFormValues => ({
  name: 'Test server',
  description: '',
  serverType: 'stdio',
  baseUrl: '',
  command: 'npx',
  registryUrl: '',
  args: '',
  env: '',
  isActive: false,
  headers: '',
  longRunning: false,
  timeout: undefined,
  provider: '',
  providerUrl: '',
  logoUrl: '',
  tags: [],
  ...overrides
})

describe('toMcpServerFields', () => {
  it('clears environment variables when the stdio env input is empty', () => {
    expect(toMcpServerFields(stdioFormValues()).env).toEqual({})
  })

  it('keeps the API key of a hosted built-in server that connects over HTTP', () => {
    // QVeris authenticates with env.QVERIS_API_KEY whatever transport it uses; dropping env
    // on save would leave a migrated or freshly installed server permanently unconfigurable.
    const values = stdioFormValues({
      serverType: 'streamableHttp',
      baseUrl: 'https://mcp.qveris.ai/mcp',
      command: '',
      env: 'QVERIS_API_KEY=secret'
    })

    expect(toMcpServerFields(values).env).toEqual({ QVERIS_API_KEY: 'secret' })
  })

  it('clears headers when the remote server headers input is empty', () => {
    const values = stdioFormValues({
      serverType: 'streamableHttp',
      baseUrl: 'https://example.com/mcp',
      command: ''
    })

    expect(toMcpServerFields(values).headers).toEqual({})
    expect(toMcpServerFields(values).oauth).toEqual({})
  })

  it('round-trips oauth form fields and clears empty values to an empty oauth object', () => {
    const defaults = toMcpFormDefaultValues({
      id: '8a1c65fc-a999-4106-9ed2-4b64c6d5ed73',
      name: 'OAuth server',
      type: 'streamableHttp',
      baseUrl: 'https://mcp.example.com/mcp',
      oauth: {
        clientId: 'cid-1',
        clientSecret: '••••••••',
        callbackPort: 8080,
        scopes: 'read write',
        authServerMetadataUrl: 'https://auth.example.com/.well-known/openid-configuration'
      },
      isActive: false
    })

    const values = stdioFormValues({
      serverType: 'streamableHttp',
      baseUrl: 'https://mcp.example.com/mcp',
      command: '',
      oauthClientId: defaults.oauthClientId,
      oauthClientSecret: defaults.oauthClientSecret
    })
    expect(toMcpServerFields({ ...values, oauthClientSecret: '' }).oauth).toEqual({ clientId: 'cid-1' })
    expect(toMcpServerFields({ ...values, oauthClientSecret: 'replacement' }).oauth?.clientSecret).toBe('replacement')
    expect(defaults).toMatchObject({
      oauthClientId: 'cid-1',
      oauthClientSecret: '••••••••',
      oauthCallbackPort: 8080,
      oauthScopes: 'read write',
      oauthAuthServerMetadataUrl: 'https://auth.example.com/.well-known/openid-configuration'
    })

    expect(
      toMcpServerFields({
        ...values,
        oauthClientId: ' cid-1 ',
        oauthCallbackPort: 8080,
        oauthScopes: ' read write ',
        oauthAuthServerMetadataUrl: ' https://auth.example.com/.well-known/openid-configuration '
      }).oauth
    ).toEqual({
      clientId: 'cid-1',
      clientSecret: '••••••••',
      callbackPort: 8080,
      scopes: 'read write',
      authServerMetadataUrl: 'https://auth.example.com/.well-known/openid-configuration'
    })
  })
})

describe('toMcpFormDefaultValues', () => {
  it('maps persisted server values into the initial form state', () => {
    const server = {
      id: '6559f6b3-0f0e-4dc7-aab8-8f0906a9eaa3',
      name: 'Remote server',
      type: 'streamableHttp',
      baseUrl: 'https://example.com/mcp',
      isActive: false
    } satisfies McpServer

    expect(toMcpFormDefaultValues(server)).toMatchObject({
      name: 'Remote server',
      serverType: 'streamableHttp',
      baseUrl: 'https://example.com/mcp'
    })
  })

  it('leaves a missing server type unset instead of guessing from the URL', () => {
    const server = {
      id: '756b5a35-63f0-43d5-ab5f-163619d8798b',
      name: 'Legacy remote server',
      baseUrl: 'https://example.com/sse',
      isActive: false
    } satisfies McpServer

    expect(toMcpFormDefaultValues(server).serverType).toBeUndefined()
  })

  it('normalizes the legacy online-package built-in transport without guessing other missing types', () => {
    const server = {
      id: '7676dffa-53d7-4c35-abbb-e30cd9b27169',
      name: '@cherry/mcp-auto-install',
      type: 'inMemory',
      command: 'npx',
      isActive: false
    } satisfies McpServer

    expect(toMcpFormDefaultValues(server).serverType).toBe('stdio')
  })
})

describe('resolveMcpConfigTransportType', () => {
  it('exposes stdio configuration for the online-package built-in server', () => {
    expect(resolveMcpConfigTransportType('inMemory', '@cherry/mcp-auto-install')).toBe('stdio')
  })

  it('keeps other built-in servers on the in-memory configuration', () => {
    expect(resolveMcpConfigTransportType('inMemory', '@cherry/memory')).toBe('inMemory')
  })
})

describe('resolveMcpConfigInstallSource', () => {
  it('preserves the built-in identity of a legacy auto-install server', () => {
    expect(
      resolveMcpConfigInstallSource({
        name: '@cherry/mcp-auto-install',
        type: 'inMemory'
      })
    ).toBe('builtin')
  })

  it('does not classify other legacy servers as built-in', () => {
    expect(
      resolveMcpConfigInstallSource({
        name: 'Legacy server',
        type: 'inMemory'
      })
    ).toBeUndefined()
  })
})

describe('buildMcpSchema', () => {
  it('requires the command used by the online-package built-in server', () => {
    const result = buildMcpSchema((key) => key).safeParse(
      stdioFormValues({
        name: '@cherry/mcp-auto-install',
        serverType: 'inMemory',
        command: ''
      })
    )

    expect(result.success).toBe(false)
    expect(result.error?.issues).toContainEqual(
      expect.objectContaining({ path: ['command'], message: 'settings.mcp.command' })
    )
  })

  it('rejects non-HTTPS oauthAuthServerMetadataUrl and accepts empty optional oauthCallbackPort', () => {
    const schema = buildMcpSchema((key) => key)
    const invalidUrl = schema.safeParse(
      stdioFormValues({
        serverType: 'streamableHttp',
        baseUrl: 'https://mcp.example.com/mcp',
        command: '',
        oauthAuthServerMetadataUrl: 'http://insecure.example.com/meta'
      })
    )
    expect(invalidUrl.success).toBe(false)
    expect(invalidUrl.error?.issues).toContainEqual(
      expect.objectContaining({
        path: ['oauthAuthServerMetadataUrl'],
        message: 'settings.mcp.oauth.authServerMetadataUrlInvalid'
      })
    )

    const emptyPort = schema.safeParse(
      stdioFormValues({
        serverType: 'streamableHttp',
        baseUrl: 'https://mcp.example.com/mcp',
        command: '',
        oauthCallbackPort: '' as unknown as undefined
      })
    )
    expect(emptyPort.success).toBe(true)
    if (emptyPort.success) expect(emptyPort.data.oauthCallbackPort).toBeUndefined()
  })
})

describe('showsEnvEditor', () => {
  it('offers env wherever the runtime reads it', () => {
    expect(showsEnvEditor('stdio')).toBe(true)
    expect(showsEnvEditor('inMemory')).toBe(true)
  })

  it('offers env to a hosted built-in that authenticates with one, such as QVeris', () => {
    expect(showsEnvEditor('streamableHttp', true)).toBe(true)
  })

  it('hides env from remote servers that never read it', () => {
    // flomo and Nowledge Mem are built-in HTTP servers with no env consumer.
    expect(showsEnvEditor('streamableHttp')).toBe(false)
    expect(showsEnvEditor('sse')).toBe(false)
  })
})

it('requires re-entry after moving a masked argument', () => {
  const schema = buildMcpSchema((k) => k)
  expect(schema.safeParse(stdioFormValues({ args: '--password\n••••••••[3]' })).success).toBe(false)
  expect(schema.safeParse(stdioFormValues({ args: '--password\nreplacement' })).success).toBe(true)
})

describe('built-in Dify server', () => {
  const save = vi.fn()

  function DifyForm() {
    const form = useForm<McpFormValues>({
      resolver: zodResolver(buildMcpSchema((key) => key)) as any,
      defaultValues: stdioFormValues({
        name: '@cherry/dify-knowledge',
        serverType: 'inMemory',
        command: '',
        env: 'DIFY_KEY=secret'
      })
    })
    const registryState = useMcpRegistryState(form)
    return (
      <Form {...form}>
        <form onSubmit={form.handleSubmit((values) => save(toMcpServerFields(values)))}>
          <McpTransportFields
            form={form}
            serverType="inMemory"
            onServerTypeChange={() => {}}
            registryState={registryState}
          />
          <button type="submit">Save</button>
        </form>
      </Form>
    )
  }

  it('asks for the API host and saves it as the argument the server starts with', async () => {
    const user = userEvent.setup()
    render(<DifyForm />)

    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(save).not.toHaveBeenCalled()

    await user.type(
      screen.getByRole('textbox', { name: i18n.t('settings.provider.api_host') }),
      'https://dify.example.com/v1'
    )
    await user.click(screen.getByRole('button', { name: 'Save' }))

    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({ args: ['https://dify.example.com/v1'], env: { DIFY_KEY: 'secret' } })
    )
  })
})
