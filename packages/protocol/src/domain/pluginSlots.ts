/** Stable inside one owner and slot. The host orders contributions before exposing them. */
export interface SlotContributionBase {
  readonly id: string
  readonly order?: number
}

export interface LabeledSlot extends SlotContributionBase {
  readonly labelKey?: string
  readonly defaultVisible?: boolean
}

export interface WorkspaceSourceSlot extends SlotContributionBase {
  readonly labelKey: string
  readonly descriptionKey?: string
}

export interface LaunchpadSlot extends SlotContributionBase {
  readonly titleKey: string
}

export interface PanelSlot extends SlotContributionBase {
  readonly titleKey?: string
  /** Overview placement is an independent opt-in. */
  readonly overview?: { readonly order?: number; readonly defaultVisible?: boolean }
}

export interface SettingsLabels {
  readonly titleKey: string
  readonly descriptionKey?: string
}
