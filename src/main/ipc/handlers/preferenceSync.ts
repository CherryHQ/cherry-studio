import { application } from '@application'
import { listSyncProfiles, switchSyncProfile } from '@main/services/userDataRelocation'
import type { preferenceSyncRequestSchemas } from '@shared/ipc/schemas/preferenceSync'
import type { IpcHandlersFor } from '@shared/ipc/types'

export const preferenceSyncHandlers: IpcHandlersFor<typeof preferenceSyncRequestSchemas> = {
  'preference_sync.sidebar_shortcuts.compare_and_set': ({ expected, next, normalization }) =>
    application.get('PreferenceService').compareAndSetSidebarShortcuts(expected, next, !normalization),
  'preference_sync.status.get': async () => application.get('PreferenceSyncService').getStatus(),
  'preference_sync.backup_restore.show_copy': async () => application.get('PreferenceSyncService').showPreRestoreCopy(),
  'preference_sync.backup_restore.export_recovery': () =>
    application.get('PreferenceSyncService').exportPreRestoreRecovery(),
  'preference_sync.profiles.list': () => listSyncProfiles(),
  'preference_sync.profiles.switch': (selection) => switchSyncProfile(selection),
  'preference_sync.preference_conflict.resolve': (input) =>
    application.get('PreferenceSyncService').resolvePreferenceConflict(input),
  'preference_sync.prompt_conflict.get': async ({ id }) =>
    application.get('PreferenceSyncService').getPromptConflict(id),
  'preference_sync.prompt_conflict.resolve': (input) =>
    application.get('PreferenceSyncService').resolvePromptConflict(input),
  'preference_sync.definition_conflict.keep_both': (input) =>
    application.get('PreferenceSyncService').keepBothDefinitions(input),
  'preference_sync.prompt_order_conflict.get': async ({ key }) =>
    application.get('PreferenceSyncService').getPromptOrderConflict(key),
  'preference_sync.prompt_order_conflict.resolve': (input) =>
    application.get('PreferenceSyncService').resolvePromptOrderConflict(input),
  'preference_sync.official.connect': ({ enrollment }) =>
    application.get('PreferenceSyncService').connectOfficial(enrollment),
  'preference_sync.official.space.initialize': () => application.get('PreferenceSyncService').initializeOfficialSpace(),
  'preference_sync.official.pairing.begin': () => application.get('PreferenceSyncService').beginOfficialPairing(),
  'preference_sync.official.pairing.approve': ({ request, fingerprint }) =>
    application.get('PreferenceSyncService').approveOfficialPairing(request, fingerprint),
  'preference_sync.official.pairing.finish': ({ response, fingerprint }) =>
    application.get('PreferenceSyncService').finishOfficialPairing(response, fingerprint),
  'preference_sync.official.set_enabled': ({ enabled }) =>
    application.get('PreferenceSyncService').setOfficialEnabled(enabled),
  'preference_sync.official.recovery.export': () => application.get('PreferenceSyncService').exportOfficialRecovery(),
  'preference_sync.recovery.preview': () => application.get('PreferenceSyncService').previewRecovery(),
  'preference_sync.recovery.conflict': async ({ confirmationId, conflictId }) =>
    application.get('PreferenceSyncService').getRecoveryConflict(confirmationId, conflictId),
  'preference_sync.recovery.queue': ({ confirmationId, conflictIds }) =>
    application.get('PreferenceSyncService').queueRecovery(confirmationId, conflictIds ?? []),
  'preference_sync.official.import_configuration': ({ target }) =>
    application.get('PreferenceSyncService').importLocalConfiguration(target),
  'preference_sync.self_hosted.connect': ({ enrollment }) =>
    application.get('PreferenceSyncService').connectSelfHosted(enrollment),
  'preference_sync.self_hosted.import_configuration': ({ target }) =>
    application.get('PreferenceSyncService').importLocalConfiguration(target),
  'preference_sync.self_hosted.pause': () => application.get('PreferenceSyncService').pauseSelfHosted(),
  'preference_sync.self_hosted.resume': () => application.get('PreferenceSyncService').resumeSelfHosted()
}
