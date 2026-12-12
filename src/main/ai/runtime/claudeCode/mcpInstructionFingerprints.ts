export function haveMcpInstructionsChanged(
  previous: Readonly<Record<string, string>> = {},
  current: Readonly<Record<string, string>> = {}
): boolean {
  return Object.entries(previous).some(([id, fingerprint]) => Object.hasOwn(current, id) && current[id] !== fingerprint)
}
