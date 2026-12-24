import { agentChannelService } from '@data/services/AgentChannelService'
// Side-effect import: loading AgentService self-registers it in
// `dataServiceRegistry`, which `AgentChannelService` resolves at call time
// to write the marker. Seeding can run before any DataApi handler loads it.
import '@data/services/AgentService'

import type { DbType, ISeeder } from '../../types'

/**
 * One-time backfill of the durable `ever_channel_linked` configuration
 * marker (#25615) for Agents whose channel conversations predate
 * activation-time marking. Channel-session activation has written the
 * marker since that change, but sessions activated before it carry no
 * marker — deleting their channel (which cascades the session rows and
 * any binding) would otherwise erase the only record that external
 * participants may have written the Agent's `USER.md` during onboarding,
 * laundering it back into a trusted shared-profile inheritance source.
 */
export class ChannelLinkedProvenanceSeeder implements ISeeder {
  readonly name = 'agentChannelLinkedProvenance'
  readonly description = 'Mark Agents with pre-existing channel conversations as ever channel-linked'
  // v2 additionally marks Agents whose pre-upgrade channel was deleted
  // (associations cascaded away) using their surviving `Channel session`
  // session rows as evidence.
  readonly version = '2'

  run(db: DbType): void {
    db.transaction((tx) => {
      agentChannelService.backfillEverChannelLinkedMarkersTx(tx)
    })
  }
}
