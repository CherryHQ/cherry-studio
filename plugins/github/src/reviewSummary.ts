/** Presentation only. Accounts, routing targets and the GitHub client stay on the server. */
export type ReviewSummaryProps = {
  items: { id: string; openRef: string; label: string; failed: boolean }[]
  showAll: string
  showFailed: string
  resetFilter: string
  showLess: string
  empty: string
}
