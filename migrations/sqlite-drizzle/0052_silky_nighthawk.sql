ALTER TABLE `agent_session` ADD `group_id` text REFERENCES `group`(id) ON DELETE SET NULL;--> statement-breakpoint
CREATE INDEX `agent_session_group_id_idx` ON `agent_session` (`group_id`);--> statement-breakpoint
ALTER TABLE `topic` ADD `group_id` text REFERENCES `group`(id) ON DELETE SET NULL;--> statement-breakpoint
CREATE INDEX `topic_group_id_idx` ON `topic` (`group_id`);