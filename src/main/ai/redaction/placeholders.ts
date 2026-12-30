import type { RedactionCategory } from '@shared/data/types/redaction'

/** Prefix that anchors streaming placeholder restoration; ordinary text without it streams immediately. */
export const REDACTION_PLACEHOLDER_PREFIX = '[CS_'

/** Give each scan its own cursor when matching JSON-safe session placeholders. */
export function redactionPlaceholderPattern(): RegExp {
  return /\[CS_[A-Z_]+_\d+\]/g
}

/** Maximum buffered length when probing a trailing potential placeholder prefix. */
export const REDACTION_MAX_PLACEHOLDER_LENGTH = 48

const PLACEHOLDER_LABEL_BY_CATEGORY: Record<RedactionCategory, string> = {
  api_key: 'API_KEY',
  private_key: 'PRIVATE_KEY',
  token: 'TOKEN',
  connection_string: 'CONN_STR',
  password: 'PASSWORD',
  email: 'EMAIL',
  phone: 'PHONE',
  id_card: 'ID_CARD',
  bank_card: 'BANK_CARD',
  ip_address: 'IP',
  person: 'PERSON',
  address: 'ADDRESS',
  account: 'ACCOUNT',
  url: 'URL',
  date: 'DATE',
  custom: 'CUSTOM'
}

export function formatRedactionPlaceholder(category: RedactionCategory, index: number): string {
  return `${REDACTION_PLACEHOLDER_PREFIX}${PLACEHOLDER_LABEL_BY_CATEGORY[category]}_${index}]`
}
