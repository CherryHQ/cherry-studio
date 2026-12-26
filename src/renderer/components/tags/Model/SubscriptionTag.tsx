import { Lock } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import type { CustomTagProps } from '../CustomTag'
import CustomTag from '../CustomTag'

/** Amber from the approved subscription prototype; the lock and the label share it. */
const SUBSCRIPTION_TAG_COLOR = '#d48806'

type Props = {
  size?: number
  /** Replaces the default "Subscription" text, e.g. the partner whose sign-up unlocks the model. */
  label?: string
  /** Shows the lock; turn it off to mark a model the account's plan already includes. */
  locked?: boolean
} & Omit<CustomTagProps, 'size' | 'tooltip' | 'icon' | 'color' | 'children'>

/** Marks a plan model: locked until the account subscribes, then labelled with the plan that includes it. */
export const SubscriptionTag = ({ size = 12, label, locked = true, ...restProps }: Props) => {
  const { t } = useTranslation()

  return (
    <CustomTag
      size={size}
      color={SUBSCRIPTION_TAG_COLOR}
      icon={locked ? <Lock size={size} color="currentColor" className="text-current" aria-hidden="true" /> : undefined}
      {...restProps}>
      {label ?? t('models.type.subscription')}
    </CustomTag>
  )
}
