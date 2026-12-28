PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TEMP TABLE `__retired_pi_ctx` AS
WITH RECURSIVE `pi_ctx`(`id`) AS (
	SELECT `id` FROM `agent_session_context` WHERE `runtime_kind` = 'pi'
	UNION ALL
	SELECT c.`id` FROM `agent_session_context` c INNER JOIN `pi_ctx` p ON c.`parent_context_id` = p.`id`
)
SELECT `id` FROM `pi_ctx`;--> statement-breakpoint
UPDATE `agent_session_message` SET `context_id` = NULL WHERE `context_id` IN (SELECT `id` FROM `__retired_pi_ctx`);--> statement-breakpoint
UPDATE `agent_session_message` SET `input_context_id` = NULL WHERE `input_context_id` IN (SELECT `id` FROM `__retired_pi_ctx`);--> statement-breakpoint
DELETE FROM `agent_session_context_checkpoint` WHERE `context_id` IN (SELECT `id` FROM `__retired_pi_ctx`);--> statement-breakpoint
DELETE FROM `agent_session_context` WHERE `id` IN (SELECT `id` FROM `__retired_pi_ctx`);--> statement-breakpoint
DROP TABLE `__retired_pi_ctx`;--> statement-breakpoint
CREATE TABLE `__new_agent_session_context` (
	`id` text PRIMARY KEY NOT NULL,
	`parent_context_id` text,
	`spawn_tool_call_id` text,
	`session_id` text NOT NULL,
	`runtime_kind` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`native_thread_id` text,
	`durable_store_id` text,
	`local_provider_id` text,
	`runtime_meta` text,
	`handoff_cutoff_message_id` text,
	`handoff_status` text DEFAULT 'none' NOT NULL,
	`projection_state` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`parent_context_id`) REFERENCES `agent_session_context`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`session_id`) REFERENCES `agent_session`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`durable_store_id`) REFERENCES `agent_durable_store`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`local_provider_id`) REFERENCES `agent_provider`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "agent_session_context_runtime_kind_check" CHECK("__new_agent_session_context"."runtime_kind" IN ('pi-durable', 'claude-code', 'local')),
	CONSTRAINT "agent_session_context_status_check" CHECK("__new_agent_session_context"."status" IN ('pending', 'active', 'reclaimable')),
	CONSTRAINT "agent_session_context_active_identity_check" CHECK("__new_agent_session_context"."status" != 'active' OR "__new_agent_session_context"."native_thread_id" IS NOT NULL),
	CONSTRAINT "agent_session_context_handoff_status_check" CHECK("__new_agent_session_context"."handoff_status" IN ('none', 'pending', 'delivered')),
	CONSTRAINT "agent_session_context_handoff_cutoff_check" CHECK("__new_agent_session_context"."handoff_status" != 'pending' OR "__new_agent_session_context"."handoff_cutoff_message_id" IS NOT NULL),
	CONSTRAINT "agent_session_context_durable_store_check" CHECK(("__new_agent_session_context"."runtime_kind" = 'pi-durable') = ("__new_agent_session_context"."durable_store_id" IS NOT NULL)),
	CONSTRAINT "agent_session_context_local_provider_check" CHECK(("__new_agent_session_context"."runtime_kind" = 'local') = ("__new_agent_session_context"."local_provider_id" IS NOT NULL))
);
--> statement-breakpoint
INSERT INTO `__new_agent_session_context`("id", "parent_context_id", "spawn_tool_call_id", "session_id", "runtime_kind", "status", "native_thread_id", "durable_store_id", "local_provider_id", "runtime_meta", "handoff_cutoff_message_id", "handoff_status", "projection_state", "created_at", "updated_at") SELECT "id", "parent_context_id", "spawn_tool_call_id", "session_id", "runtime_kind", "status", "native_thread_id", "durable_store_id", "local_provider_id", "runtime_meta", "handoff_cutoff_message_id", "handoff_status", "projection_state", "created_at", "updated_at" FROM `agent_session_context`;--> statement-breakpoint
DROP TABLE `agent_session_context`;--> statement-breakpoint
ALTER TABLE `__new_agent_session_context` RENAME TO `agent_session_context`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `agent_session_context_durable_store_status_idx` ON `agent_session_context` (`durable_store_id`,`status`);--> statement-breakpoint
CREATE INDEX `agent_session_context_session_status_idx` ON `agent_session_context` (`session_id`,`status`);--> statement-breakpoint
CREATE INDEX `agent_session_context_local_provider_idx` ON `agent_session_context` (`local_provider_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `agent_session_context_child_uniq` ON `agent_session_context` (`parent_context_id`,`native_thread_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `agent_session_context_durable_native_uniq` ON `agent_session_context` (`session_id`,`durable_store_id`,`native_thread_id`) WHERE "agent_session_context"."durable_store_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `agent_session_context_local_native_uniq` ON `agent_session_context` (`session_id`,`local_provider_id`,`native_thread_id`) WHERE "agent_session_context"."local_provider_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `agent_session_context_kind_native_uniq` ON `agent_session_context` (`session_id`,`runtime_kind`,`native_thread_id`) WHERE "agent_session_context"."durable_store_id" IS NULL AND "agent_session_context"."local_provider_id" IS NULL;