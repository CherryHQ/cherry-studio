/** Whether the per-call breakdown section should render. Defaults to visible. */
export function shouldShowCallDetails(preference: boolean | undefined): boolean {
  return preference ?? true
}
