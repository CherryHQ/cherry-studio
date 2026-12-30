import { sanitizeUrl as strictSanitizeUrl } from 'strict-url-sanitise'

export function sanitizeUrl(value: string): string {
  const url = new URL(strictSanitizeUrl(value))
  // The sanitizer encodes URL's already escaped path and fragment again. Query parameters
  // go through URLSearchParams and must keep their own escaping.
  const doubleEncodedEscape = /%25(?=[0-9a-f]{2})/gi
  url.pathname = url.pathname.replace(doubleEncodedEscape, '%')
  if (url.hash) url.hash = url.hash.replace(doubleEncodedEscape, '%')
  return url.href
}

export { isHttpUrl } from './httpUrl'
