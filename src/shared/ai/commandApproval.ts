/** Joins matched command-rule labels into the policy reason, so the approval card can recognize it. */
export function joinCommandRuleLabels(labels: readonly string[]): string {
  return labels.join('; ')
}
