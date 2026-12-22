import type { ISeeder } from '../types'
import { AgentSessionMessageTreeSeeder } from './seeders/AgentSessionMessageTreeSeeder'
import { BrowserCapabilityUpgradeSeeder } from './seeders/browserCapabilityUpgradeSeeder'
import { BuiltinMcpServerSeeder } from './seeders/builtinMcpServerSeeder'
import { CherryAiDefaultModelSeeder } from './seeders/cherryaiDefaultModelSeeder'
import { CherryAssistantInstructionsUpgradeSeeder } from './seeders/CherryAssistantInstructionsUpgradeSeeder'
import { CherryAssistantSeeder } from './seeders/cherryAssistantSeeder'
import { CherryDoctorRuntimeUpgradeSeeder } from './seeders/CherryDoctorRuntimeUpgradeSeeder'
import { CherrySupportSeeder } from './seeders/cherrySupportSeeder'
import { ConversationListSortSeeder } from './seeders/conversationListSortSeeder'
import { DefaultAssistantSeeder } from './seeders/defaultAssistantSeeder'
import { DefaultAvatarUpgradeSeeder } from './seeders/DefaultAvatarUpgradeSeeder'
import { ExtensionsShortcutSeeder } from './seeders/extensionsShortcutSeeder'
import { KnowledgeBaseOrderSeeder } from './seeders/knowledgeBaseOrderSeeder'
import { LegacyFileCleanupPolicySeeder } from './seeders/legacyFileCleanupPolicySeeder'
import { LocalModelSeeder } from './seeders/LocalModelSeeder'
import { LongTextPastePreferenceUpgradeSeeder } from './seeders/longTextPastePreferenceUpgradeSeeder'
import { MessageNavigationUpgradeSeeder } from './seeders/MessageNavigationUpgradeSeeder'
import { MiniAppSeeder } from './seeders/miniAppSeeder'
import { PhoneRemoteShortcutSeeder } from './seeders/phoneRemoteShortcutSeeder'
import { PoeChatEndpointUpgradeSeeder } from './seeders/PoeChatEndpointUpgradeSeeder'
import { PreferenceSeeder } from './seeders/preferenceSeeder'
import { PresetProviderSeeder } from './seeders/presetProviderSeeder'
import { QwenTokenPlanPresetUpgradeSeeder } from './seeders/QwenTokenPlanPresetUpgradeSeeder'
import { RetiredAgentRuntimeSeeder } from './seeders/RetiredAgentRuntimeSeeder'
import { ScheduledTasksShortcutSeeder } from './seeders/scheduledTasksShortcutSeeder'
import { SelectionActionItemsUpgradeSeeder } from './seeders/selectionActionItemsUpgradeSeeder'
import { SidebarShortcutMigrationSeeder } from './seeders/sidebarShortcutMigrationSeeder'
import { TranslateLanguageSeeder } from './seeders/translateLanguageSeeder'
import { WebSearchPreferenceUpgradeSeeder } from './seeders/WebSearchPreferenceUpgradeSeeder'

/**
 * All seeders in execution order.
 *
 * Keep CherryAiDefaultModelSeeder before DefaultAssistantSeeder because the
 * seeded assistant references the CherryAI default model (FK to user_model).
 *
 * To add a new seeder: create an ISeeder class, add it to this array.
 * No changes to DbService needed.
 */
export const seeders: ISeeder[] = [
  new RetiredAgentRuntimeSeeder(),
  new AgentSessionMessageTreeSeeder(),
  new KnowledgeBaseOrderSeeder(),
  new BrowserCapabilityUpgradeSeeder(),
  new LegacyFileCleanupPolicySeeder(),
  new PresetProviderSeeder(),
  new QwenTokenPlanPresetUpgradeSeeder(),
  new PoeChatEndpointUpgradeSeeder(),
  new CherryAiDefaultModelSeeder(),
  new CherryAssistantSeeder(),
  new CherryAssistantInstructionsUpgradeSeeder(),
  new CherryDoctorRuntimeUpgradeSeeder(),
  new CherrySupportSeeder(),
  new DefaultAssistantSeeder(),
  new DefaultAvatarUpgradeSeeder(),
  new LongTextPastePreferenceUpgradeSeeder(),
  new WebSearchPreferenceUpgradeSeeder(),
  new SidebarShortcutMigrationSeeder(),
  new ScheduledTasksShortcutSeeder(),
  new ExtensionsShortcutSeeder(),
  new PhoneRemoteShortcutSeeder(),
  new SelectionActionItemsUpgradeSeeder(),
  new MessageNavigationUpgradeSeeder(),
  new ConversationListSortSeeder(),
  new PreferenceSeeder(),
  new TranslateLanguageSeeder(),
  new LocalModelSeeder(),
  new MiniAppSeeder(),
  new BuiltinMcpServerSeeder()
]
