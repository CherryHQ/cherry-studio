import { bootConfigValid, hardwareAcceleration } from './checks/config'
import { modelEndpoint, modelList, modelConversation } from './checks/connectivity'
import {
  installArchitectureMatch,
  installNativeModules,
  installUpdateAvailable,
  installVersionChannel,
  providerRegistryReadable
} from './checks/install'
import { recentLogFindings } from './checks/logs'
import { mcpLaunchCommands, mcpServersConnected } from './checks/mcp'
import {
  dnsResolution,
  endpointCloud,
  endpointDiagnostics,
  endpointRegistry,
  endpointUpdate,
  online,
  providerEndpoint,
  proxyApplied,
  tlsHandshake
} from './checks/network'
import { accessibilityPermission, screenCapturePermission } from './checks/permission'
import { cherryAccount, cherryProvidersEnabled, providerApiKey, providerModel } from './checks/provider'
import { claudeLogin, managedTools } from './checks/runtime'
import { diagnosticDataSize, diskSpace, userDataLocation } from './checks/storage'
import type { DoctorCheckRegistry } from './types'

/** One entry per catalog id; the type makes a missing or extra entry a compile error. */
export const doctorCheckRegistry: DoctorCheckRegistry = {
  'network-model-endpoint': modelEndpoint,
  'provider-model-list': modelList,
  'provider-model-conversation': modelConversation,
  'install-architecture-match': installArchitectureMatch,
  'install-version-channel': installVersionChannel,
  'install-update-available': installUpdateAvailable,
  'install-native-modules': installNativeModules,
  'install-provider-registry-readable': providerRegistryReadable,
  'permission-screen-capture': screenCapturePermission,
  'permission-accessibility': accessibilityPermission,
  'storage-userdata-location': userDataLocation,
  'storage-disk-space': diskSpace,
  'storage-diagnostic-data-size': diagnosticDataSize,
  'config-boot-config-valid': bootConfigValid,
  'config-hardware-acceleration': hardwareAcceleration,
  'provider-model': providerModel,
  'provider-api-key-present': providerApiKey,
  'provider-cherry-account': cherryAccount,
  'provider-cherry-enabled': cherryProvidersEnabled,
  'network-online': online,
  'network-dns-resolution': dnsResolution,
  'network-tls-handshake': tlsHandshake,
  'network-proxy-applied': proxyApplied,
  'network-endpoint-update': endpointUpdate,
  'network-endpoint-registry': endpointRegistry,
  'network-endpoint-cloud': endpointCloud,
  'network-endpoint-diagnostics': endpointDiagnostics,
  'network-provider-endpoint': providerEndpoint,
  'mcp-servers-connected': mcpServersConnected,
  'mcp-launch-commands': mcpLaunchCommands,
  'runtime-managed-tools': managedTools,
  'runtime-claude-login': claudeLogin,
  'logs-recent-findings': recentLogFindings
}
