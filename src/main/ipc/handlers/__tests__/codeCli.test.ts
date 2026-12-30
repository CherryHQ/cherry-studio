import '@data/services/ProviderRegistryService'
import { setupTestDatabase } from '@test-helpers/db'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { VaultLockedError } from '@data/vault/VaultService'
import { CodeCliService } from '@main/services/cliHost/CodeCliService'
import { codeCliRequestSchemas } from '@shared/ipc/schemas/codeCli'
import { CLI_API_GATEWAY_PROVIDER_ID } from '@shared/types/codeCli'
import { CodeCli } from '@shared/types/codeCli'

import { codeCliHandlers } from '../codeCli'

const codeCliService = Object.assign(application.get('CodeCliService'), {
  run: vi.fn(),
  writeConfigFiles: vi.fn(),
  readConfigFiles: vi.fn(),
  readConfig: CodeCliService.prototype.readConfig,
  getAvailableTerminalsForPlatform: vi.fn()
})

beforeEach(() => {
  vi.clearAllMocks()
})

const ctx = { senderId: 'w1' }

describe('codeCliHandlers', () => {
  describe('code_cli.read_config', () => {
    const database = setupTestDatabase()
    it('keeps the local model name when it equals the credential', async () => {
      codeCliService.readConfigFiles.mockResolvedValueOnce([
        {
          target: 'claude-settings',
          path: 'settings.json',
          content: JSON.stringify({
            model: 'ollama',
            env: { ANTHROPIC_AUTH_TOKEN: 'ollama', ANTHROPIC_BASE_URL: 'http://ollama.test' }
          })
        }
      ])
      database.db.insert(userProviderTable).values({ providerId: 'ollama', name: 'Ollama', orderKey: 'a0' }).run()
      const result = await codeCliHandlers['code_cli.read_config'](
        {
          targets: ['claude-settings'],
          preview: { cliTool: CodeCli.CLAUDE_CODE, providerId: 'ollama' }
        },
        ctx
      )
      expect(result.preview?.credentialMatchesProvider).toBe(true)
      expect(JSON.parse(result.files[0].content!)).toEqual({
        model: 'ollama',
        env: { ANTHROPIC_AUTH_TOKEN: '••••••••', ANTHROPIC_BASE_URL: 'http://ollama.test' }
      })
    })
    it('shows a masked preview with a locked vault', async () => {
      codeCliService.readConfigFiles.mockResolvedValueOnce([
        { target: 'codex-auth', path: 'auth.json', content: '{"OPENAI_API_KEY":"fixture-key","other":true}' }
      ])
      vi.spyOn(application.get('PreferenceService'), 'get').mockImplementationOnce(() => {
        throw new VaultLockedError()
      })
      const { files, preview } = await codeCliHandlers['code_cli.read_config'](
        {
          targets: ['codex-auth'],
          preview: { cliTool: CodeCli.OPENAI_CODEX, providerId: CLI_API_GATEWAY_PROVIDER_ID }
        },
        ctx
      )
      expect(preview?.credentialMatchesProvider).toBe(false)
      expect(files[0].content).toBe('{"OPENAI_API_KEY":"••••••••","other":true}')
    })

    it('propagates non-ENOENT read errors to the router error model instead of swallowing them', async () => {
      codeCliService.readConfigFiles.mockRejectedValue(Object.assign(new Error('EACCES'), { code: 'EACCES' }))

      await expect(codeCliHandlers['code_cli.read_config']({ targets: ['codex-auth'] }, ctx)).rejects.toThrow('EACCES')
    })
  })

  describe('code_cli.read_config schema', () => {
    it('rejects a target outside the enum allow-list', () => {
      const parsed = codeCliRequestSchemas['code_cli.read_config'].input.safeParse({
        targets: ['claude-settings', '/etc/passwd']
      })
      expect(parsed.success).toBe(false)
    })

    it('deduplicates repeated targets, keeping the first occurrence order', () => {
      const parsed = codeCliRequestSchemas['code_cli.read_config'].input.safeParse({
        targets: ['claude-settings', 'codex-config', 'claude-settings']
      })
      expect(parsed.success).toBe(true)
      if (parsed.success) expect(parsed.data.targets).toEqual(['claude-settings', 'codex-config'])
    })
  })

  describe('code_cli.write_config', () => {
    it('turns a thrown write error into a failed OperationResult instead of rejecting', async () => {
      codeCliService.writeConfigFiles.mockRejectedValue(new Error('disk full'))
      const input = {
        cliTool: CodeCli.OPENAI_CODEX as const,
        files: [{ target: 'codex-auth' as const, content: '{}\n' }]
      }

      await expect(codeCliHandlers['code_cli.write_config'](input, ctx)).resolves.toEqual({
        success: false,
        message: 'disk full'
      })
    })
  })

  describe('code_cli.get_available_terminals', () => {
    it('projects to { id, name }, keeping the internal bundleId off the wire', async () => {
      // The service's TerminalConfig carries a macOS bundleId for internal LaunchServices resolution; the
      // renderer never consumes it, so the handler must strip it (the router does not re-parse output).
      codeCliService.getAvailableTerminalsForPlatform.mockResolvedValue([
        { id: 'terminal', name: 'Terminal', bundleId: 'com.apple.Terminal' }
      ])
      const result = await codeCliHandlers['code_cli.get_available_terminals'](undefined, ctx)
      expect(result).toEqual([{ id: 'terminal', name: 'Terminal' }])
    })
  })
})
