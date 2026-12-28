import { ArrowLeftRight, RotateCcw } from 'lucide-react'
import type { FC } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, PageSidePanelSection, Separator } from '@cherrystudio/ui'
import { ErrorDetailAction } from '@renderer/components/ErrorDetailAction'
import { ErrorNotice } from '@renderer/components/ErrorNotice'

import MiniAppListColumn from './MiniAppListColumn'
import type { MiniAppVisibility } from './useMiniAppVisibility'

type Props = Pick<
  MiniAppVisibility,
  | 'visible'
  | 'hidden'
  | 'hide'
  | 'show'
  | 'reorderVisible'
  | 'reorderHidden'
  | 'swap'
  | 'reset'
  | 'failure'
  | 'dismissFailure'
>

/**
 * "Display management" group: visible and hidden lists side by side, sharing a
 * single compact height band. Swap / Reset are demoted to section-level
 * actions. State is supplied by the caller (via `useMiniAppVisibility`) so this
 * stays a pure view.
 */
const MiniAppListPair: FC<Props> = ({
  visible,
  hidden,
  hide,
  show,
  reorderVisible,
  reorderHidden,
  swap,
  reset,
  failure,
  dismissFailure
}) => {
  const { t } = useTranslation()
  return (
    <PageSidePanelSection
      title={t('settings.miniApps.group.display')}
      actions={
        <>
          <Button variant="secondary" size="sm" onClick={swap}>
            <ArrowLeftRight />
            {t('common.swap')}
          </Button>
          <Button variant="secondary" size="sm" onClick={reset}>
            <RotateCcw />
            {t('common.reset')}
          </Button>
        </>
      }>
      {/* Subtle gray well that bounds the list region. Grid with two
          minmax(0,1fr) tracks → the columns are always exactly equal width. */}
      <div className="grid h-64 grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] gap-2 overflow-hidden rounded-lg bg-muted/40 p-2">
        <MiniAppListColumn
          title={t('settings.miniApps.visible')}
          count={visible.length}
          apps={visible}
          onToggle={hide}
          onReorder={reorderVisible}
          toggleAction="hide"
        />
        <Separator orientation="vertical" />
        <MiniAppListColumn
          title={t('settings.miniApps.disabled')}
          count={hidden.length}
          apps={hidden}
          onToggle={show}
          onReorder={reorderHidden}
          toggleAction="show"
          emptyText={t('settings.miniApps.empty')}
        />
      </div>
      {failure ? (
        <ErrorNotice
          className="mt-2"
          title={failure.title}
          info={failure.info}
          onDismiss={dismissFailure}
          detail={
            failure.error ? (
              <ErrorDetailAction
                error={failure.error}
                message={failure.title}
                operation={failure.operation}
                source="miniapp"
              />
            ) : undefined
          }
        />
      ) : null}
    </PageSidePanelSection>
  )
}

export default MiniAppListPair
