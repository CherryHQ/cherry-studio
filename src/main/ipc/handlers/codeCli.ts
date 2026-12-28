import { application } from '@application'
import { providerService } from '@data/services/ProviderService'
import { VaultLockedError } from '@data/vault/VaultService'
import { cliFallbackToken, createCliConfigDraftFiles, getAdapter } from '@shared/cliConfig'
import type { codeCliRequestSchemas } from '@shared/ipc/schemas/codeCli'
import type { IpcHandlersFor } from '@shared/ipc/types'
import { isApiGatewayProviderId } from '@shared/types/codeCli'
import { MASKED_VAULT_SECRET } from '@shared/utils/vault'

/** Thin adapters: delegate to CodeCliService. */
export const codeCliHandlers: IpcHandlersFor<typeof codeCliRequestSchemas> = {
  'code_cli.run': async (input) => {
    // Provider/model validation (incl. login-flow and providerless-CLI exemptions) is owned by
    // CodeCliService.run() as the single source of truth; the handler just delegates.
    return application.get('CodeCliService').run(input)
  },
  'code_cli.read_config': async (input) => {
    // Non-ENOENT read errors propagate to the router's error model by design.
    const files = await application.get('CodeCliService').readConfigFiles(input.targets)
    if (!input.preview) return { files }
    const { cliTool, providerId } = input.preview
    const token = getAdapter(cliTool)?.extractConnection(createCliConfigDraftFiles(files))?.apiKey
    if (!token) return { files }
    let matches = false
    try {
      const keys = isApiGatewayProviderId(providerId)
        ? [application.get('PreferenceService').get('feature.api_gateway.api_key')]
        : providerService.getApiKeysForRuntime(providerId, { enabled: true }).map((entry) => entry.key)
      if (!keys.length && token === cliFallbackToken(providerService.getByProviderId(providerId), cliTool))
        return { files }
      matches = keys.includes(token)
    } catch (error) {
      if (!(error instanceof VaultLockedError)) throw error
    }
    const replacement = matches ? MASKED_VAULT_SECRET : MASKED_VAULT_SECRET + '[external]'
    return {
      files: files.map((file) => {
        if (!file.content) return file
        const content = file.content.replaceAll(JSON.stringify(token), JSON.stringify(replacement))
        return { ...file, content: content === file.content ? content.replaceAll(token, replacement) : content }
      })
    }
  },
  'code_cli.write_config': async (input) => {
    try {
      await application.get('CodeCliService').writeConfigFiles(input)
      return { success: true as const }
    } catch (error) {
      return { success: false as const, message: error instanceof Error ? error.message : 'Unknown error' }
    }
  },
  'code_cli.get_available_terminals': async () => {
    // Project to the contract's { id, name }. The service's TerminalConfig also carries a macOS
    // bundleId used internally for LaunchServices resolution; the renderer never consumes it, so keep it
    // off the wire (the router does not re-parse handler output, so extra fields would leak).
    const terminals = await application.get('CodeCliService').getAvailableTerminalsForPlatform()
    return terminals.map(({ id, name }) => ({ id, name }))
  }
}
