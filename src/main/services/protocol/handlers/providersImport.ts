import { loggerService } from '@logger'
import { openSettingsInMainWindow } from '@main/services/mainWindowNavigation'

const logger = loggerService.withContext('ProtocolService:providersImport')
const utf8Decoder = new TextDecoder('utf-8', { fatal: true })

function decodeBase64JsonObject(base64: string): string | null {
  try {
    const decoded = utf8Decoder.decode(Buffer.from(base64, 'base64'))
    let result: unknown

    try {
      result = JSON.parse(decoded)
    } catch {
      result = JSON.parse(decoded.replaceAll("'", '"').replaceAll('(', '').replaceAll(')', ''))
    }

    if (!result || typeof result !== 'object' || Array.isArray(result)) {
      return null
    }

    return JSON.stringify(result)
  } catch {
    return null
  }
}

export function parseProvidersImportData(data: string): string | null {
  if (!data) {
    return null
  }

  const parsed = decodeBase64JsonObject(data)
  if (!parsed) {
    logger.error('parseProvidersImportData error: invalid provider import payload')
  }
  return parsed
}

function decodeProviderQueryData(rawData: string): string | null {
  if (!rawData) {
    return null
  }

  if (rawData.includes('+') || rawData.includes('/')) {
    return parseProvidersImportData(rawData)
  }

  const hasUrlSafeChars = rawData.includes('-') || rawData.includes('_')
  if (!hasUrlSafeChars) {
    return parseProvidersImportData(rawData)
  }

  // Legacy links swapped +/_ and /-, usually keeping standard '=' padding;
  // RFC 4648 base64url maps + -> - and / -> _ without '=' padding.
  const rfcBase64 = rawData.replaceAll('-', '+').replaceAll('_', '/')
  const legacyBase64 = rawData.replaceAll('_', '+').replaceAll('-', '/')
  const candidates = rawData.endsWith('=') ? [legacyBase64, rfcBase64] : [rfcBase64, legacyBase64]

  for (const candidate of candidates) {
    const parsed = decodeBase64JsonObject(candidate)
    if (parsed) {
      return parsed
    }
  }

  logger.error('parseProvidersImportData error: invalid provider import payload')
  return null
}

export async function handleProvidersProtocolUrl(url: URL) {
  switch (url.pathname) {
    case '/api-keys': {
      // jsonConfig example:
      // {
      //   "id": "custom-openai",
      //   "baseUrl": "https://api.example.com/v1",
      //   "apiKey": "sk-xxxx",
      //   "name": "Custom OpenAI", // optional
      //   "type": "openai" // optional
      // }
      // cherrystudio://providers/api-keys?v=1&data={base64Encode(JSON.stringify(jsonConfig))}

      // Preserve literal '+' characters in standard base64 payloads before URLSearchParams turns them into spaces.
      const params = new URLSearchParams(url.search.replaceAll('+', '%2B'))
      const data = decodeProviderQueryData(params.get('data') || '')

      if (!data) {
        logger.error('handleProvidersProtocolUrl data is null or invalid')
        return
      }

      const version = params.get('v')
      if (version === '1') {
        // TODO: handle different version
        logger.debug('handleProvidersProtocolUrl', { version })
      }

      openSettingsInMainWindow(`/settings/provider?addProviderData=${encodeURIComponent(data)}`)
      break
    }
    default:
      logger.error('Unknown providers protocol URL', { pathname: url.pathname })
      break
  }
}
