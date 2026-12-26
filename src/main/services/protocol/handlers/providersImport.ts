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

function decodeProviderQueryData(rawData: string, encoding: string | null): string | null {
  if (!rawData) {
    return null
  }

  if (encoding === 'base64') {
    return /[-_]/.test(rawData) ? null : parseProvidersImportData(rawData)
  }

  const rfcBase64 = rawData.replaceAll('-', '+').replaceAll('_', '/')
  const legacyBase64 = rawData.replaceAll('_', '+').replaceAll('-', '/')
  if (encoding === 'base64url' || encoding === 'legacy') {
    if (/[+/]/.test(rawData)) return null
    return parseProvidersImportData(encoding === 'base64url' ? rfcBase64 : legacyBase64)
  }

  if (encoding !== null) return null

  if (/[+/]/.test(rawData) || !/[-_]/.test(rawData)) {
    return /[+/]/.test(rawData) && /[-_]/.test(rawData) ? null : parseProvidersImportData(rawData)
  }

  // Unmarked links may use either alphabet, with or without padding. Only accept
  // a unique decoded object; guessing could silently change an endpoint or key.
  const rfc = decodeBase64JsonObject(rfcBase64)
  const legacy = decodeBase64JsonObject(legacyBase64)
  if (rfc && legacy && rfc !== legacy) {
    logger.error('Ambiguous provider import encoding; specify encoding=base64url or encoding=legacy')
    return null
  }
  const parsed = rfc ?? legacy
  if (!parsed) logger.error('parseProvidersImportData error: invalid provider import payload')
  return parsed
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
      // New links: cherrystudio://providers/api-keys?v=1&encoding=base64url&data={base64urlEncode(JSON.stringify(jsonConfig))}

      // Preserve literal '+' characters in standard base64 payloads before URLSearchParams turns them into spaces.
      const params = new URLSearchParams(url.search.replaceAll('+', '%2B'))
      const data = decodeProviderQueryData(params.get('data') || '', params.get('encoding'))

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
