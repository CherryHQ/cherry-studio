-- Disposable startup preview: install the schema without backfilling the copied history.
CREATE TABLE `agent_session_message_part` (
	`id` text PRIMARY KEY NOT NULL,
	`message_id` text NOT NULL,
	`session_id` text NOT NULL,
	`seq` integer NOT NULL,
	`type` text NOT NULL,
	`payload` text NOT NULL,
	`pos` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`message_id`) REFERENCES `agent_session_message`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`session_id`) REFERENCES `agent_session`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `agent_session_message_part_message_seq_uniq` ON `agent_session_message_part` (`message_id`,`seq`);--> statement-breakpoint
CREATE INDEX `agent_session_message_part_session_idx` ON `agent_session_message_part` (`session_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `agent_session_message_part_pos_uniq` ON `agent_session_message_part` (`session_id`,`pos`);--> statement-breakpoint
CREATE TABLE `agent_session_tool_output` (
	`message_id` text NOT NULL,
	`tool_call_id` text NOT NULL,
	`session_id` text NOT NULL,
	`output` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`message_id`, `tool_call_id`),
	FOREIGN KEY (`message_id`) REFERENCES `agent_session_message`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`session_id`) REFERENCES `agent_session`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `agent_session_tool_output_session_idx` ON `agent_session_tool_output` (`session_id`);--> statement-breakpoint
CREATE TABLE `artifact` (
	`id` text PRIMARY KEY NOT NULL,
	`agent_id` text,
	`session_id` text,
	`topic_id` text,
	`path` text,
	`file_entry_id` text,
	`title` text NOT NULL,
	`size` integer,
	`reported_at` integer NOT NULL,
	FOREIGN KEY (`agent_id`) REFERENCES `agent`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`session_id`) REFERENCES `agent_session`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`topic_id`) REFERENCES `topic`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "artifact_owner_check" CHECK(("artifact"."agent_id" IS NOT NULL AND "artifact"."session_id" IS NOT NULL AND "artifact"."topic_id" IS NULL AND "artifact"."path" IS NOT NULL AND "artifact"."file_entry_id" IS NULL) OR ("artifact"."agent_id" IS NULL AND "artifact"."session_id" IS NULL AND "artifact"."topic_id" IS NOT NULL AND "artifact"."path" IS NULL AND "artifact"."file_entry_id" IS NOT NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `artifact_session_path_uq` ON `artifact` (`session_id`,`path`);--> statement-breakpoint
CREATE INDEX `artifact_agent_reported_idx` ON `artifact` (`agent_id`,`reported_at`);--> statement-breakpoint
CREATE INDEX `artifact_topic_idx` ON `artifact` (`topic_id`);--> statement-breakpoint
CREATE INDEX `artifact_file_entry_idx` ON `artifact` (`file_entry_id`);--> statement-breakpoint
ALTER TABLE `agent_runtime_backend` ADD `needs_recovery_check` integer DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX `agent_runtime_backend_recovery_idx` ON `agent_runtime_backend` (`id`) WHERE "agent_runtime_backend"."needs_recovery_check" = 1;--> statement-breakpoint
ALTER TABLE `agent_session` ADD `last_pos` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `agent_session_message` ADD `pos` integer;--> statement-breakpoint
CREATE INDEX `agent_session_message_reply_idx` ON `agent_session_message` (`session_id`,`reply_id`) WHERE "agent_session_message"."reply_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `agent_session_message_pending_reply_idx` ON `agent_session_message` (`session_id`) WHERE "agent_session_message"."role" = 'assistant' AND "agent_session_message"."status" = 'pending';--> statement-breakpoint
ALTER TABLE `mcp_server` ADD `skill_permissions` text;
