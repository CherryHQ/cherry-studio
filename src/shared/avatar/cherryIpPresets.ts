import * as z from 'zod'

import { CHERRY_IP_COLOR_IDS, CHERRY_IP_OUTFIT_IDS } from '@cherrystudio/cherry-avatar'

export {
  CHERRY_IP_AVATAR_PREFIX,
  CHERRY_IP_COLOR_IDS,
  CHERRY_IP_OUTFIT_IDS,
  type CherryIpAvatarSpec,
  type CherryIpColorId,
  type CherryIpOutfitId,
  DEFAULT_CHERRY_IP_COLOR,
  DEFAULT_CHERRY_IP_OUTFIT,
  isCherryIpAvatar,
  isCherryIpColorId,
  isCherryIpOutfitId,
  parseCherryIpAvatar,
  parseCherryIpAvatarColor,
  parseCherryIpAvatarSpec,
  tagCherryIpAvatar
} from '@cherrystudio/cherry-avatar'

export const CherryIpOutfitIdSchema = z.enum(CHERRY_IP_OUTFIT_IDS)
export const CherryIpColorIdSchema = z.enum(CHERRY_IP_COLOR_IDS)
