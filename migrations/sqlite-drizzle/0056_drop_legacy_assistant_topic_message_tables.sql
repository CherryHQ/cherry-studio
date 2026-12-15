PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_agent_session_message_file_ref` (
	`id` text PRIMARY KEY NOT NULL,
	`file_entry_id` text NOT NULL,
	`source_id` text NOT NULL,
	`role` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`file_entry_id`) REFERENCES `file_entry`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`source_id`) REFERENCES `agent_session_message`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "asmfr_role_check" CHECK("__new_agent_session_message_file_ref"."role" IN ('attachment', 'author_avatar', 'tool_output'))
);--> statement-breakpoint
INSERT INTO `__new_agent_session_message_file_ref`("id", "file_entry_id", "source_id", "role", "created_at", "updated_at")
SELECT "id", "file_entry_id", "source_id", "role", "created_at", "updated_at"
FROM `agent_session_message_file_ref`;--> statement-breakpoint
INSERT OR IGNORE INTO `__new_agent_session_message_file_ref`("id", "file_entry_id", "source_id", "role", "created_at", "updated_at")
SELECT cmfr.`id`, cmfr.`file_entry_id`, cmfr.`source_id`, cmfr.`role`, cmfr.`created_at`, cmfr.`updated_at`
FROM `chat_message_file_ref` AS cmfr
WHERE cmfr.`role` = 'tool_output'
  AND EXISTS (SELECT 1 FROM `agent_session_message` AS m WHERE m.`id` = cmfr.`source_id`)
  AND EXISTS (SELECT 1 FROM `file_entry` AS f WHERE f.`id` = cmfr.`file_entry_id`);--> statement-breakpoint
DROP TABLE `agent_session_message_file_ref`;--> statement-breakpoint
ALTER TABLE `__new_agent_session_message_file_ref` RENAME TO `agent_session_message_file_ref`;--> statement-breakpoint
CREATE INDEX `asmfr_entry_id_idx` ON `agent_session_message_file_ref` (`file_entry_id`);--> statement-breakpoint
CREATE INDEX `asmfr_source_id_idx` ON `agent_session_message_file_ref` (`source_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `asmfr_unique_idx` ON `agent_session_message_file_ref` (`file_entry_id`,`source_id`,`role`);--> statement-breakpoint
CREATE TABLE `__new_artifact` (
	`id` text PRIMARY KEY NOT NULL,
	`agent_id` text NOT NULL,
	`session_id` text NOT NULL,
	`path` text,
	`file_entry_id` text,
	`title` text NOT NULL,
	`size` integer,
	`reported_at` integer NOT NULL,
	FOREIGN KEY (`agent_id`) REFERENCES `agent`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`session_id`) REFERENCES `agent_session`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "artifact_owner_check" CHECK(("__new_artifact"."path" IS NOT NULL AND "__new_artifact"."file_entry_id" IS NULL) OR ("__new_artifact"."path" IS NULL AND "__new_artifact"."file_entry_id" IS NOT NULL))
);--> statement-breakpoint
INSERT INTO `__new_artifact`("id", "agent_id", "session_id", "path", "file_entry_id", "title", "size", "reported_at")
SELECT a.`id`, a.`agent_id`, a.`session_id`, a.`path`, a.`file_entry_id`, a.`title`, a.`size`, a.`reported_at`
FROM `artifact` AS a
WHERE a.`agent_id` IS NOT NULL
  AND a.`session_id` IS NOT NULL
  AND a.`path` IS NOT NULL
  AND a.`file_entry_id` IS NULL
  AND EXISTS (SELECT 1 FROM `agent` AS ag WHERE ag.`id` = a.`agent_id`)
  AND EXISTS (SELECT 1 FROM `agent_session` AS s WHERE s.`id` = a.`session_id`);--> statement-breakpoint
INSERT OR IGNORE INTO `__new_artifact`("id", "agent_id", "session_id", "path", "file_entry_id", "title", "size", "reported_at")
SELECT a.`id`, s.`agent_id`, s.`id`, NULL, a.`file_entry_id`, a.`title`, a.`size`, a.`reported_at`
FROM `artifact` AS a
INNER JOIN `agent_session` AS s ON s.`id` = a.`topic_id`
WHERE a.`topic_id` IS NOT NULL
  AND a.`file_entry_id` IS NOT NULL
  AND a.`path` IS NULL
  AND s.`agent_id` IS NOT NULL
  AND EXISTS (SELECT 1 FROM `agent` AS ag WHERE ag.`id` = s.`agent_id`);--> statement-breakpoint
DROP TABLE `artifact`;--> statement-breakpoint
ALTER TABLE `__new_artifact` RENAME TO `artifact`;--> statement-breakpoint
CREATE UNIQUE INDEX `artifact_session_path_uq` ON `artifact` (`session_id`,`path`);--> statement-breakpoint
CREATE INDEX `artifact_agent_reported_idx` ON `artifact` (`agent_id`,`reported_at`);--> statement-breakpoint
CREATE INDEX `artifact_file_entry_idx` ON `artifact` (`file_entry_id`);--> statement-breakpoint
UPDATE `ai_usage_record`
SET `source_type` = 'agent'
WHERE `source_type` = 'assistant'
  AND EXISTS (SELECT 1 FROM `agent` WHERE `agent`.`id` = `ai_usage_record`.`source_id`);--> statement-breakpoint
UPDATE `ai_usage_record`
SET `message_kind` = 'agent-session'
WHERE `message_kind` = 'chat'
  AND EXISTS (SELECT 1 FROM `agent_session_message` WHERE `agent_session_message`.`id` = `ai_usage_record`.`message_id`);--> statement-breakpoint
DROP TRIGGER IF EXISTS `message_ai`;--> statement-breakpoint
DROP TRIGGER IF EXISTS `message_ad`;--> statement-breakpoint
DROP TRIGGER IF EXISTS `message_au`;--> statement-breakpoint
DROP TABLE IF EXISTS `message_fts`;--> statement-breakpoint
DROP TABLE IF EXISTS `chat_message_file_ref`;--> statement-breakpoint
DROP TABLE IF EXISTS `assistant_avatar_file_ref`;--> statement-breakpoint
DROP TABLE IF EXISTS `assistant_mcp_server`;--> statement-breakpoint
DROP TABLE IF EXISTS `assistant_knowledge_base`;--> statement-breakpoint
DROP TABLE IF EXISTS `message`;--> statement-breakpoint
DROP TABLE IF EXISTS `topic`;--> statement-breakpoint
DROP TABLE IF EXISTS `assistant`;--> statement-breakpoint
DELETE FROM `pin` WHERE `entity_type` IN ('assistant', 'topic');--> statement-breakpoint
DELETE FROM `entity_tag` WHERE `entity_type` IN ('assistant', 'topic');--> statement-breakpoint
DELETE FROM `group` WHERE `entity_type` IN ('assistant', 'topic');--> statement-breakpoint
PRAGMA foreign_keys=ON;
