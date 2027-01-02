export function formatMarkdownDestination(destination: string, title?: string): string {
  // Angle brackets keep spaces and unmatched parentheses inside the destination.
  const target = /[\s()<>]/.test(destination) ? `<${destination.replace(/[<>\\]/g, '\\$&')}>` : destination
  return title ? `${target} "${title.replace(/["\\]/g, '\\$&')}"` : target
}
