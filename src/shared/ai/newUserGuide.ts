import type { LocalSkill } from '@shared/types/skill'

export const NEW_USER_GUIDE_TASKS = ['tidy', 'invoices', 'rename'] as const
export type NewUserGuideTask = (typeof NEW_USER_GUIDE_TASKS)[number]

/** Choices that Main answers with a preset line, or that end the guide. */
export const NEW_USER_GUIDE_STEPS = [
  ...NEW_USER_GUIDE_TASKS,
  'look_around',
  'something_else',
  'leave',
  'dismiss'
] as const
export type NewUserGuideStepChoice = (typeof NEW_USER_GUIDE_STEPS)[number]

/** `choose_*` open a picker, `go_ahead` sends its label and `change` focuses the composer, all in the renderer. */
export type NewUserGuideChoice =
  | Exclude<NewUserGuideStepChoice, 'dismiss'>
  | 'choose_invoices'
  | 'choose_folder'
  | 'go_ahead'
  | 'change'

export interface NewUserGuideView {
  phase: 'pending' | 'talking' | 'working' | 'ended'
  /** Sent back with a choice, so one made on a step that has already passed is ignored. */
  step: number
  /** Empty when there is nothing to choose. */
  choices: { id: NewUserGuideChoice; label: string }[]
  /** Composer text of each task that can be picked, without the skill chip. */
  drafts: Partial<Record<NewUserGuideTask, string>>
  skill: LocalSkill
  /** A guide task was sent in this conversation. */
  isTaskSent: boolean
}
