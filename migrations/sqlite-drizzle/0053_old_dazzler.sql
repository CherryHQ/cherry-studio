ALTER TABLE `agent` ADD `group_id` text REFERENCES `group`(`id`) ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE `agent` ADD `emoji` text;--> statement-breakpoint
CREATE INDEX `agent_group_id_idx` ON `agent` (`group_id`);--> statement-breakpoint
ALTER TABLE `agent_session_message` ADD `siblings_group_id` integer DEFAULT 0 NOT NULL;