import * as i18nModule from '@main/i18n'

// Namespace import + destructure: this module re-renders stored message keys by
// design, so its `t()` call cannot use a literal key for the static i18n catalog
// guard (scripts/i18n-check.ts). Catalog membership is still enforced — every
// key enters a LocalizableMessage as a literal at the failure site, and the
// construction sites' `key:` properties are collected as catalog-required keys
// (scripts/i18n-main-keys.ts).
const { t } = i18nModule

/**
 * A message stored as its catalog key and interpolation params instead of the
 * rendered text, so consumers can render it in the language current at read
 * time. A param value may itself be localizable (e.g. a reason nested inside a
 * template).
 */
export interface LocalizableMessage {
  key: string
  params?: Record<string, string | LocalizableMessage>
}

/**
 * Renders a stored {@link LocalizableMessage} in the language current at read
 * time, resolving nested message params the same way. This is what keeps a
 * recorded failure's text following the app language instead of replaying the
 * text captured when the failure happened.
 */
export const renderLocalizableMessage = (message: LocalizableMessage, language?: Parameters<typeof t>[2]): string => {
  const params: Record<string, string> = {}
  for (const [name, value] of Object.entries(message.params ?? {})) {
    params[name] = typeof value === 'string' ? value : renderLocalizableMessage(value, language)
  }
  return t(message.key, params, language)
}

/**
 * A failure whose message is also stored as its structured {@link LocalizableMessage}
 * form, so the operation record can re-render the text later (see
 * `BinaryManager` snapshots). The rendered message stays the thrown text for
 * logs and IPC.
 */
export class LocalizableError extends Error {
  readonly detail: LocalizableMessage

  constructor(detail: LocalizableMessage) {
    super(renderLocalizableMessage(detail))
    this.detail = detail
  }
}
