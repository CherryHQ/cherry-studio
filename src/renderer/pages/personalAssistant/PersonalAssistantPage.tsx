import { getRouteApi, useNavigate } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'
import useSWR from 'swr'

import { Alert, Button } from '@cherrystudio/ui'
import { BindingRecovery, isBindingConflict } from '@renderer/components/personalAssistant/BindingRecovery'
import { dataApiService } from '@renderer/data/DataApiService'

import { CoordinatorConversation, Loading, LoadError } from './CoordinatorConversation'
import { readWorkContinuation } from './projectRouteSearch'
import { useWorkContinuation } from './useProjectWork'

const route = getRouteApi('/app/personal-assistant')

export default function PersonalAssistantPage() {
  const { t } = useTranslation()
  const search = route.useSearch()
  const navigate = useNavigate()
  const continuation = readWorkContinuation({ ...search })
  const { selected, waiting, ready, unavailable } = useWorkContinuation(continuation)
  const invalidWorkReference = search.invalidWorkReference || unavailable
  const { data, error, mutate } = useSWR(
    ready && !invalidWorkReference ? 'pa-global-binding' : null,
    () => dataApiService.post('/pa/scopes/ensure', {}),
    { shouldRetryOnError: false, revalidateOnFocus: false }
  )
  const clearContinuation = () => void navigate({ to: '/app/personal-assistant', search: {}, replace: true })
  const preview = (ref?: string) =>
    void navigate({ to: '/app/personal-assistant', search: ref ? { workRef: ref } : {}, replace: true })
  return (
    <section
      className="flex h-full min-h-0 min-w-0 flex-col bg-background text-foreground"
      data-ui="personal-assistant.view">
      {invalidWorkReference ? (
        <div className="m-4">
          <Alert
            type="error"
            message={t('personal_assistant.work.unavailable')}
            action={
              <Button size="sm" variant="outline" onClick={clearContinuation}>
                {t('personal_assistant.work.remove')}
              </Button>
            }
          />
        </div>
      ) : error ? (
        isBindingConflict(error) ? (
          <div className="m-4">
            <BindingRecovery onReady={(binding) => void mutate(binding, { revalidate: false })} />
          </div>
        ) : (
          <LoadError retry={() => void mutate()} />
        )
      ) : data && ready ? (
        <CoordinatorConversation
          key={data.mainSessionId}
          binding={data}
          workRef={search.workRef}
          continuation={selected}
          continuationPending={waiting}
          onClearContinuation={continuation ? clearContinuation : undefined}
          onPreviewWork={preview}
        />
      ) : (
        <Loading />
      )}
    </section>
  )
}
